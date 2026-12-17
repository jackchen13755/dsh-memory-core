/**
 * 过时播报（obsolete notices）：一次性 outbox（T2）。
 *
 * 补的缺口（实证）：soft-delete 判定旧条过时后只改状态、**从不通告读侧** ——
 * `lib/evolution.js:431` 执行 `UPDATE units SET status = 'superseded' ...`，而那条旧记忆
 * 早已在上下文里，模型继续据此作答。本模块只补"把这件事说出来"的一跳：
 *
 *   supersede 判定 → enqueue({unitId, reason}) → 注入侧下一轮 drain → 渲染一行通告 → 清除
 *
 * 为什么用 meta KV、不新增表：这是一次性、有界（≤50 条）、本机状态，量级 = 每次 supersede
 * 一条，与 `inject:seen:<session>` / `inject:count:<id>` 同一类；建表要付迁移 + 同步 + 备份
 * 口径，收益为零。
 *
 * 跨会话行为（明确定义）：队列**不分会话**，设备级共享；谁先 drain 谁消费，消费即清除。
 * 不按会话各通告一次 —— 那等于把 N 会话 × N 条通告摊进每次注入，token 成本随会话数线性涨。
 * `sessionId` 只写进 `obsolete:last_drain` 留痕（可观测），不参与过滤。
 *
 * 去重口径：同一 unitId 在**未 drain 前**重复 enqueue 只留一条（返回 `duplicate: true`）。
 * drain 之后再 enqueue 视为新事件（会再通告一次）—— "这条又过时了一次"本身是新信息。
 *
 * 生产端已接线（P0/P2）：归档/取代统一经 `lib/unit-lifecycle.js`（archiveUnit / supersedeUnit）
 * 在状态成功迁移后调用 `enqueue`（异常隔离，失败不影响主流程）；`abstract` 建议批准退役源条
 * 同样经 supersedeUnit 入队。消费端（inject drain/renderNotice）保持不变。
 */

export const OBSOLETE_OUTBOX_KEY = 'obsolete:outbox'
export const OBSOLETE_LAST_DRAIN_KEY = 'obsolete:last_drain'
/** 队列上限：超出丢最旧的那条（宁可漏一条旧通告，也不让 meta 值无限长）。 */
export const OBSOLETE_OUTBOX_CAP = 50
/** 通告里最多点名的 unitId 数，其余折成「等 N 条」（通告必须短）。 */
export const OBSOLETE_NOTICE_MAX_IDS = 5

/** 只信任本模块自己写进去的形状：坏 JSON / 非数组 / 无 unitId 的条目一律丢。 */
export function readOutbox(store) {
  if (!store || typeof store.getMeta !== 'function') return []
  try {
    const raw = store.getMeta(OBSOLETE_OUTBOX_KEY, '[]')
    const arr = JSON.parse(raw ?? '[]')
    if (!Array.isArray(arr)) return []
    return arr.filter((entry) => entry && typeof entry.unitId === 'string' && entry.unitId)
  } catch {
    return [] // 坏 JSON 只丢通告，绝不连累注入
  }
}

/**
 * 入队一条「某条记忆已过时」。
 * @returns {{ ok: boolean, added: boolean, duplicate: boolean, total: number }}
 */
export function enqueue(store, { unitId, reason = null } = {}) {
  const id = String(unitId ?? '').trim()
  if (!id) return { ok: false, added: false, duplicate: false, total: 0 }
  if (!store || typeof store.getMeta !== 'function' || typeof store.setMeta !== 'function') {
    return { ok: false, added: false, duplicate: false, total: 0 }
  }
  const items = readOutbox(store)
  if (items.some((entry) => entry.unitId === id)) {
    return { ok: true, added: false, duplicate: true, total: items.length }
  }
  const text = typeof reason === 'string' ? reason.trim().slice(0, 120) : ''
  const next = [...items, { unitId: id, reason: text || null, at: Date.now() }].slice(-OBSOLETE_OUTBOX_CAP)
  try {
    store.setMeta(OBSOLETE_OUTBOX_KEY, JSON.stringify(next))
  } catch {
    return { ok: false, added: false, duplicate: false, total: items.length }
  }
  return { ok: true, added: true, duplicate: false, total: next.length }
}

/**
 * 取走全部待播通告并清空队列（**只读 + 清空**，一次消费）。
 *
 * 清除失败时返回空结果：宁可这一轮不播（下轮还能取到），也不能"播了却清不掉"每轮重复轰炸。
 * @returns {{ items: Array<{unitId: string, reason: string|null, at: number}>, count: number }}
 */
export function drain(store, sessionId = null) {
  const items = readOutbox(store)
  if (items.length === 0) return { items: [], count: 0 }
  if (!store || typeof store.setMeta !== 'function') return { items: [], count: 0 }
  try {
    store.setMeta(OBSOLETE_OUTBOX_KEY, '[]')
    store.setMeta(
      OBSOLETE_LAST_DRAIN_KEY,
      JSON.stringify({
        at: Date.now(),
        sessionId: sessionId ?? null,
        count: items.length,
        unitIds: items.map((entry) => entry.unitId).slice(0, 20),
      }),
    )
  } catch {
    return { items: [], count: 0 }
  }
  return { items, count: items.length }
}

/**
 * 渲染成一行通告（纯函数，零 IO）：没有条目时返回空串，调用方据此不加行。
 * 通告里只出现 unitId，不出现正文 —— 正文不该再被复制一份进提示词。
 */
export function renderNotice(items, { maxIds = OBSOLETE_NOTICE_MAX_IDS } = {}) {
  const ids = (Array.isArray(items) ? items : [])
    .map((entry) => (typeof entry === 'string' ? entry : entry?.unitId))
    .filter((id) => typeof id === 'string' && id)
  if (ids.length === 0) return ''
  const cap = Number.isFinite(Number(maxIds)) && Number(maxIds) > 0 ? Math.floor(Number(maxIds)) : OBSOLETE_NOTICE_MAX_IDS
  const shown = ids.slice(0, cap).join('、')
  const more = ids.length > cap ? ` 等 ${ids.length} 条` : ''
  return `以下记忆已过时（已被更新版本取代，勿再据此作答）：${shown}${more}`
}
