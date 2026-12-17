/**
 * 记忆单元生命周期（P0/P2）：归档 / 取代 / 恢复的**唯一状态迁移出口**。
 *
 * 统一负责三件事，调用方（evolution / tools / api / bin / review）不再各写一份 UPDATE：
 *   1. 更新 units 状态（含 superseded_by / meta.restoreOverride）；
 *   2. 记 `changes` 留痕（`op='status'`，供跨设备同步与自愈判据识别归档来源）；
 *   3. 过时通告 enqueue（`obsolete-notices`）——**失败隔离**：通告写不进去只回执 notice.ok=false，
 *      绝不回滚主状态、不抛错连累调用方。
 *
 * 过时通告只在「真的从别的状态转入 archived/superseded」时入队；重复入队由
 * `obsolete-notices.enqueue` 按 unitId 去重（返回 `duplicate: true`）。drain 之后若经历
 * restore → 再次 archive，属于新一轮过时事件，会重新入队。
 *
 * restore 的两种形态：
 *   - 无 version：状态恢复（status='active'、清 superseded_by，**不动正文/version**）；
 *   - 有 version：从 `unit_history(id, version)` 恢复**正文**（只恢复 content，不改当前
 *     track/scope/meta；成功后 version++、旧当前正文进 history、重算 FTS、重扫安全）。
 *   版本不存在/非正整数 → `{ok:false, message}` 且不改 status/content/version。
 *   恢复后的正文同样要过 secret 与 high 级提示注入扫描，命中即拒绝。
 *
 * 恢复被取代的旧条时不清历史 edges（edges 只增审计）；若原 `superseded_by` 指向的后继
 * 仍 active，则在 `units.meta.restoreOverride = { at, successorId }` 留标记，
 * 供 evolution.reconcile 跳过「刚被人工恢复的旧条又被自动 supersede」的 ping-pong。
 *
 * 铁律：本模块**不做任何物理删除**（不 DELETE units / unit_history / 历史 edges）。
 */
import { enqueue, readOutbox } from './obsolete-notices.js'
import { scanInjection, scanSecrets } from './writer.js'

const NOTICE_MAX = 120
const NOTICE_SUPERSEDE = '已被新版本取代'
const NOTICE_ARCHIVE_DECAY = '已归档（衰减）'
const NOTICE_ARCHIVE_REVIEW = '已归档（评审建议）'
const NOTICE_ARCHIVE_USER = '已归档（人工）'

function cleanId(value) {
  if (value === null || value === undefined) return ''
  return String(value).trim()
}

/** 读 meta JSON：坏 JSON / 非对象一律视为空对象（恢复流程不能因坏 meta 卡死）。 */
function parseMeta(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ...parsed }
    return {}
  } catch {
    return {}
  }
}

/** 当前 outbox 里是否已有该 id（只读、用于重复调用的回执形状，不触发写）。 */
function duplicateNotice(store, unitId) {
  try {
    const items = readOutbox(store)
    return { ok: true, added: false, duplicate: items.some((entry) => entry.unitId === unitId), total: items.length }
  } catch {
    return { ok: false, added: false, duplicate: false, total: 0 }
  }
}

/** 入队过时通告：异常隔离（enqueue 自身吞 setMeta 错，这里再兜一层）。 */
function queueNotice(store, unitId, reason) {
  const text = typeof reason === 'string' ? reason.trim().slice(0, NOTICE_MAX) : ''
  if (!text) return { ok: false, added: false, duplicate: false, total: 0 }
  try {
    return enqueue(store, { unitId, reason: text })
  } catch (error) {
    return { ok: false, added: false, duplicate: false, total: 0, error: error?.message ?? String(error) }
  }
}

function archiveNoticeReason(source, noticeReason) {
  if (typeof noticeReason === 'string' && noticeReason.trim()) return noticeReason.trim().slice(0, NOTICE_MAX)
  if (source === 'decay') return NOTICE_ARCHIVE_DECAY
  if (source === 'review') return NOTICE_ARCHIVE_REVIEW
  return NOTICE_ARCHIVE_USER
}

/**
 * 归档一条记忆（active/其它状态 → archived，只改状态不删除）。
 * @returns {{ ok: boolean, id?: string, status?: string, changed?: boolean, duplicate?: boolean, notice?: object, message?: string }}
 */
export function archiveUnit({ store, id, reason = null, source = 'user', noticeReason = null, now = null } = {}) {
  const unitId = cleanId(id)
  if (!unitId) return { ok: false, message: '缺少条目 id' }
  const row = store.getUnit(unitId)
  if (!row) return { ok: false, message: `未找到条目 ${unitId}` }
  if (row.status === 'archived') {
    return { ok: true, id: unitId, status: 'archived', changed: false, duplicate: true, notice: duplicateNotice(store, unitId) }
  }
  const ts = now ?? Date.now()
  const lamport = typeof store.tick === 'function' ? store.tick() : store.lamport
  store.db
    .prepare('UPDATE units SET status = ?, updated_at = ?, lamport = ? WHERE id = ?')
    .run('archived', ts, lamport ?? 0, unitId)
  store.logChange('unit', unitId, 'status', { status: 'archived', reason: reason ?? null, source: source ?? 'user' })
  // 过时通告在状态落库之后入队；失败只体现在回执里，不影响主流程
  const notice = queueNotice(store, unitId, archiveNoticeReason(source, noticeReason))
  return { ok: true, id: unitId, status: 'archived', changed: true, duplicate: false, notice }
}

/**
 * 取代一条记忆（旧条 → superseded + superseded_by=by，并物化 supersedes 边）。
 * 边方向与既有 reconcile 一致：from=新条 by，to=旧条 id，kind='supersedes'。
 * @returns {{ ok: boolean, id?: string, status?: string, supersededBy?: string, changed?: boolean, duplicate?: boolean, notice?: object, message?: string }}
 */
export function supersedeUnit({ store, id, by, reason = 'reconcile', noticeReason = null, now = null } = {}) {
  const unitId = cleanId(id)
  const byId = cleanId(by)
  if (!unitId) return { ok: false, message: '缺少条目 id' }
  if (!byId) return { ok: false, message: '缺少取代目标 id' }
  if (unitId === byId) return { ok: false, message: '不能以自身取代' }
  const row = store.getUnit(unitId)
  if (!row) return { ok: false, message: `未找到条目 ${unitId}` }
  if (row.status === 'superseded' && cleanId(row.superseded_by) === byId) {
    return {
      ok: true,
      id: unitId,
      status: 'superseded',
      supersededBy: byId,
      changed: false,
      duplicate: true,
      notice: duplicateNotice(store, unitId),
    }
  }
  const ts = now ?? Date.now()
  const lamport = typeof store.tick === 'function' ? store.tick() : store.lamport
  store.db
    .prepare("UPDATE units SET status = 'superseded', superseded_by = ?, updated_at = ?, lamport = ? WHERE id = ?")
    .run(byId, ts, lamport ?? 0, unitId)
  store.db
    .prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'supersedes', 1)")
    .run(byId, unitId)
  store.logChange('unit', unitId, 'status', { status: 'superseded', superseded_by: byId, reason: reason ?? 'reconcile' })
  const phrase =
    typeof noticeReason === 'string' && noticeReason.trim() ? noticeReason.trim().slice(0, NOTICE_MAX) : NOTICE_SUPERSEDE
  const notice = queueNotice(store, unitId, phrase)
  return { ok: true, id: unitId, status: 'superseded', supersededBy: byId, changed: true, duplicate: false, notice }
}

/** 解析 restore 的 version 参数：空 → 状态恢复；非正整数 → invalid；合法正整数 → 值。 */
function normalizeRestoreVersion(version) {
  if (version === null || version === undefined) return { kind: 'none' }
  if (typeof version === 'string') {
    const s = version.trim()
    if (!s) return { kind: 'none' }
    if (!/^\d+$/.test(s)) return { kind: 'invalid' }
    const n = Number(s)
    return Number.isSafeInteger(n) && n > 0 ? { kind: 'version', value: n } : { kind: 'invalid' }
  }
  if (typeof version === 'number' && Number.isSafeInteger(version) && version > 0) return { kind: 'version', value: version }
  return { kind: 'invalid' }
}

/** 恢复被取代旧条时，若原后继仍 active，写 meta.restoreOverride 防 reconcile 再次自动取代。 */
function withRestoreOverride(store, row, metaObj, ts) {
  const oldSuccessor = cleanId(row.superseded_by)
  if (!oldSuccessor) return null
  const successor = store.getUnit(oldSuccessor)
  if (!successor || successor.status !== 'active') return null
  const override = { at: ts, successorId: oldSuccessor }
  metaObj.restoreOverride = override
  return override
}

/**
 * 恢复一条记忆。
 *   - 无 version：状态恢复为 active、清 superseded_by，不 bump 正文 version；
 *   - 有 version：从 history 恢复正文（校验正整数/存在/安全扫描），version++ 且旧当前正文进 history。
 * @returns {{ ok: boolean, id?: string, status?: string, version?: number, changed?: boolean, restoredVersion?: number, restoreOverride?: object|null, message?: string }}
 */
export function restoreUnit({ store, id, version = null, reason = null, editedBy = 'user', now = null } = {}) {
  const unitId = cleanId(id)
  if (!unitId) return { ok: false, message: '缺少条目 id' }
  const row = store.getUnit(unitId)
  if (!row) return { ok: false, message: `未找到条目 ${unitId}` }
  const requested = normalizeRestoreVersion(version)
  const ts = now ?? Date.now()

  if (requested.kind === 'invalid') {
    return { ok: false, message: '版本号必须是正整数' }
  }

  if (requested.kind === 'version') {
    const target = requested.value
    const hist = store.db.prepare('SELECT * FROM unit_history WHERE id = ? AND version = ?').get(unitId, target)
    if (!hist) {
      const available = store.db
        .prepare('SELECT version FROM unit_history WHERE id = ? ORDER BY version ASC')
        .all(unitId)
        .map((r) => r.version)
      return { ok: false, message: `历史版本不存在（可用版本：${available.length ? available.join('、') : '无'}）` }
    }
    const restoredText = String(hist.content ?? '')
    // 安全扫描：恢复旧正文同样不能绕过密钥 / high 注入拦截（失败不改任何状态）
    const secrets = scanSecrets(restoredText)
    if (!secrets.clean) {
      return { ok: false, message: `恢复内容含敏感信息（${secrets.hits.map((h) => h.name).join('、')}），已拒绝` }
    }
    const high = scanInjection(restoredText).hits.filter((h) => h.severity === 'high')
    if (high.length > 0) {
      return { ok: false, message: `恢复内容命中高风险提示注入（${high.map((h) => h.name).join('、')}），已拒绝` }
    }
    const metaObj = parseMeta(row.meta)
    // 版本恢复属于新的正文变更：先清掉旧 restoreOverride（无论本次是否新算出 override），
    // 避免早先状态恢复留下的保护标记在正文回退后继续压制 reconcile。
    const hadRestoreOverride = Object.prototype.hasOwnProperty.call(metaObj, 'restoreOverride')
    if (hadRestoreOverride) delete metaObj.restoreOverride
    const override = withRestoreOverride(store, row, metaObj, ts)
    const res = store.updateUnit(unitId, {
      content: restoredText,
      status: 'active',
      supersededBy: null,
      ...(hadRestoreOverride || override ? { meta: metaObj } : {}),
      reason: reason ?? 'restore:version',
      editedBy,
      force: true,
    })
    if (!res.ok) return res
    store.logChange('unit', unitId, 'status', {
      status: 'active',
      reason: reason ?? 'restore:version',
      restored_version: target,
      version: res.version,
    })
    return {
      ok: true,
      id: unitId,
      status: 'active',
      version: res.version,
      restoredVersion: target,
      contentChanged: true,
      changed: true,
      restoreOverride: override,
    }
  }

  // 状态-only 恢复：只改 status / superseded_by / meta（restoreOverride），不动 content 与 version
  const metaObj = parseMeta(row.meta)
  const override = withRestoreOverride(store, row, metaObj, ts)
  const metaJson = override ? JSON.stringify(metaObj) : row.meta
  const changed = row.status !== 'active' || cleanId(row.superseded_by) !== '' || Boolean(override)
  if (changed) {
    const lamport = typeof store.tick === 'function' ? store.tick() : store.lamport
    store.db
      .prepare("UPDATE units SET status = 'active', superseded_by = NULL, meta = ?, updated_at = ?, lamport = ? WHERE id = ?")
      .run(metaJson, ts, lamport ?? 0, unitId)
    store.logChange('unit', unitId, 'status', {
      status: 'active',
      reason: reason ?? null,
      previous_status: row.status,
      restored: 'status',
    })
  }
  return {
    ok: true,
    id: unitId,
    status: 'active',
    version: row.version,
    changed,
    duplicate: !changed,
    restoreOverride: override,
  }
}
