/**
 * 会话级记忆开关（session modes）—— 隐私最小面。
 *
 * 现状问题：只有**全局** `extract.enabled` / `extract.auto`。用户在一个会话里谈完私事，
 * 想让「这个会话别记」，只能全局关掉记忆再手动开回来 —— 既容易忘，也会连带停掉别的会话。
 *
 * 设计约束（刻意都很小）：
 *   1. **两维独立**：`capture`（是否捕获/提取）与 `recall`（是否注入/召回）分开。
 *      真实需求里「别记但可以看」与「别注入但照常记」都存在，合成一个开关就答不出来。
 *   2. **三态**：`on` | `off` | `inherit`。`inherit` = 不表态 = 继承全局 = **与没有这条记录完全等价**。
 *      所以「缺省行为与改造前逐位一致」不需要额外分支，只需要保证**读不到记录时返回 inherit**。
 *   3. **不新增表**：落在既有的 `meta`（K/V）表里，键 `session-mode:<sessionId>`，值是
 *      `{"capture":"...","recall":"..."}`。meta 是 facts 表之外的运行时状态位，
 *      已经有 `evolve_*` / `artifact:*` 在同一层级，语义上正是这类东西。
 *   4. **写穿，无缓存**：`setSessionMode` 落库后，任何**新的** `getSessionMode` 立刻读到。
 *      刻意不做进程内 Map 缓存 —— 缓存就要配失效协议，而这个 API 的两个调用方
 *      （捕获侧 gate、注入侧 gate）是不同模块，跨模块失效协议是噪声源；
 *      meta 是主键查询，每次读的代价微秒级，比一个可能读到脏值的缓存便宜。
 *   5. **绝不抛**：store 缺失、库只读、meta 里是坏 JSON，一律按 `inherit`（=现状）降级。
 *      隐私开关**失效方向**必须是「保持既有行为」，而不是「静默关掉记忆」。
 *
 * 消费点（谁该调哪个函数）：
 *   - 捕获/提取侧（lib/index.js 的 `session/event` → `user/message`、压缩前提取、空闲巡演、
 *     `runtime.extractNow`）：`isCaptureDisabled(store, sessionId)`；为 true 时**不要**捕获与提取。
 *   - 注入/召回侧（lib/inject.js / lib/recall.js 的段渲染与 mem_recall）：`isRecallDisabled(store, sessionId)`；
 *     为 true 时该会话不发常驻段以外的召回内容。
 *   - 面板/状态展示：`listSessionModes(store)` + `getSessionMode(store, sessionId)`。
 */

/** 两个维度（顺序即展示顺序）。 */
export const SESSION_MODE_DIMS = ['capture', 'recall']

/** 合法档位。`inherit` 必须存在：它就是"没有偏好"的表达。 */
export const SESSION_MODE_VALUES = ['on', 'off', 'inherit']

/** meta 键前缀：`session-mode:<sessionId>`。 */
export const SESSION_MODE_META_PREFIX = 'session-mode:'

/** 全部继承（= 无记录）时的取值。**不要改这个对象本身**（避免调用方误改全局默认）。 */
export const INHERIT_MODE = Object.freeze({ capture: 'inherit', recall: 'inherit' })

/** sessionId 归一：空串 / 空白 / null / undefined / 非字符串且非有限数字 → null。 */
export function normalizeSessionId(sessionId) {
  if (typeof sessionId === 'number' && Number.isFinite(sessionId)) return String(sessionId)
  if (typeof sessionId !== 'string') return null
  const s = sessionId.trim()
  return s.length > 0 ? s : null
}

/** 档位合法性判定（唯一判定点；不要在调用处内联 `=== 'off'` 之类的判断）。 */
export function isSessionModeValue(value) {
  return typeof value === 'string' && SESSION_MODE_VALUES.includes(value)
}

/** `sessionId` → meta 键；无效 id 返回 null（调用方据此直接按 inherit 处理，不查库）。 */
export function metaKeyFor(sessionId) {
  const id = normalizeSessionId(sessionId)
  return id ? `${SESSION_MODE_META_PREFIX}${id}` : null
}

/**
 * 把库里读到的原始值（JSON 字符串 / 已解析对象 / 裸档位字符串）收敛成**两个合法档位**。
 * 未知维度、未知值、坏形状一律回落 `inherit`（不抛、不猜）。
 */
export function parseSessionMode(raw) {
  const out = { capture: INHERIT_MODE.capture, recall: INHERIT_MODE.recall }
  if (raw === null || raw === undefined || raw === '') return out
  if (typeof raw === 'string') {
    // 裸档位字符串（`{"..."}` 之外的写法，例如人工塞进 meta 的 `off`）
    if (isSessionModeValue(raw)) return { capture: raw, recall: raw }
    try {
      return parseSessionMode(JSON.parse(raw))
    } catch {
      return out
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const dim of SESSION_MODE_DIMS) {
    const value = raw[dim]
    if (isSessionModeValue(value)) out[dim] = value
  }
  return out
}

/** store 是否具备 meta 读写能力（store 缺失 / 只读桩 / 精简桩都要能安全降级）。 */
function hasMetaReader(store) {
  return !!store && typeof store.getMeta === 'function'
}

/**
 * 读某会话的档位。**永不抛**；无记录 / 坏记录 / store 不可用 → `{capture:'inherit', recall:'inherit'}`。
 * @param {any} store Store 实例（只需要 `getMeta`）
 * @param {string} sessionId
 * @returns {{ capture: 'on'|'off'|'inherit', recall: 'on'|'off'|'inherit' }}
 */
export function getSessionMode(store, sessionId) {
  const key = metaKeyFor(sessionId)
  if (!key || !hasMetaReader(store)) return { ...INHERIT_MODE }
  try {
    const raw = store.getMeta(key, null)
    return parseSessionMode(raw)
  } catch {
    return { ...INHERIT_MODE }
  }
}

/**
 * 写某会话的档位（写穿）。
 *
 * - `mode` 可以是裸档位字符串（`'off'` = 两维同时 off），也可以是对象 + 部分维度：
 *   `{ capture: 'off' }` 只改 capture，**recall 保持原值**（合并语义，避免误伤另一维）。
 * - 非法档位 / 空 sessionId → `{ ok: false, reason }`，**不写库**（宁可拒绝也不要写入噪声）。
 * - 合并后两维都是 `inherit` → **删除**这条 meta（回到"没有记录"，与改造前完全等价）。
 *
 * @returns {{ ok: boolean, mode?: object, cleared?: boolean, reason?: string }}
 */
export function setSessionMode(store, sessionId, mode) {
  const key = metaKeyFor(sessionId)
  if (!key) return { ok: false, reason: 'sessionId 为空/非法，未写入（空 id 不许落一条"所有会话"的开关）' }
  if (!hasMetaReader(store) || typeof store.setMeta !== 'function') {
    return { ok: false, reason: 'store 不可写（缺少 getMeta/setMeta），未写入' }
  }

  const requested = {}
  if (typeof mode === 'string') {
    if (!isSessionModeValue(mode)) return { ok: false, reason: `非法档位 ${JSON.stringify(mode)}（只接受 ${SESSION_MODE_VALUES.join(' | ')}）` }
    for (const dim of SESSION_MODE_DIMS) requested[dim] = mode
  } else if (mode && typeof mode === 'object' && !Array.isArray(mode)) {
    for (const dim of SESSION_MODE_DIMS) {
      if (mode[dim] === undefined) continue
      if (!isSessionModeValue(mode[dim])) return { ok: false, reason: `非法档位 ${dim}=${JSON.stringify(mode[dim])}（只接受 ${SESSION_MODE_VALUES.join(' | ')}）` }
      requested[dim] = mode[dim]
    }
    if (Object.keys(requested).length === 0) return { ok: false, reason: '未给出任何维度（capture / recall），未写入' }
  } else {
    return { ok: false, reason: `非法档位 ${JSON.stringify(mode)}（只接受字符串或 {capture, recall} 对象）` }
  }

  const current = getSessionMode(store, sessionId)
  const next = { capture: current.capture, recall: current.recall, ...requested }
  const allInherit = SESSION_MODE_DIMS.every((dim) => next[dim] === 'inherit')

  try {
    if (allInherit) {
      deleteSessionModeRow(store, key)
      return { ok: true, mode: { ...next }, cleared: true }
    }
    store.setMeta(key, JSON.stringify({ capture: next.capture, recall: next.recall }))
    return { ok: true, mode: { ...next }, cleared: false }
  } catch (error) {
    return { ok: false, reason: `写入失败：${error?.message ?? error}` }
  }
}

/** 删 meta 行（store 不暴露 delete 能力时直接走 db；两者都没有就静默失败）。 */
function deleteSessionModeRow(store, key) {
  const db = store?.db ?? store?.store?.db ?? null
  if (db && typeof db.prepare === 'function') {
    db.prepare('DELETE FROM meta WHERE key = ?').run(key)
    return true
  }
  // 兜底：把值写成 inherit（等价于"无偏好"，只是多一行）
  if (typeof store.setMeta === 'function') {
    store.setMeta(key, JSON.stringify({ capture: 'inherit', recall: 'inherit' }))
    return true
  }
  return false
}

/** 清掉某会话的开关（两维回到 inherit）。 */
export function clearSessionMode(store, sessionId) {
  const key = metaKeyFor(sessionId)
  if (!key) return { ok: false, reason: 'sessionId 为空/非法' }
  try {
    // 删除能力不存在的 store（测试桩 / 精简桩）要如实回 ok:false，
    // 否则调用方会以为"已经清掉了"，而库里那条 off 还在 —— 隐私开关最不能有的谎报。
    const deleted = deleteSessionModeRow(store, key)
    if (!deleted) return { ok: false, reason: 'store 不具备删除能力（既无 db 句柄也无 setMeta），未清除' }
    return { ok: true, cleared: true }
  } catch (error) {
    return { ok: false, reason: `清除失败：${error?.message ?? error}` }
  }
}

/**
 * 捕获/提取侧 gate：**只有明确 `off` 才拦住**。
 * `inherit`（无记录）必须返回 false —— 这样"没设置过"的会话走的还是改造前那条路。
 */
export function isCaptureDisabled(store, sessionId) {
  return getSessionMode(store, sessionId).capture === 'off'
}

/** 注入/召回侧 gate（消费点在 lib/inject.js / lib/recall.js；本模块只提供判定）。 */
export function isRecallDisabled(store, sessionId) {
  return getSessionMode(store, sessionId).recall === 'off'
}

/** 捕获是否放行（gate 调用方更愿意写正语义时用这个；与 `!isCaptureDisabled` 等价）。 */
export function isCaptureAllowed(store, sessionId) {
  return !isCaptureDisabled(store, sessionId)
}

/**
 * 列出**已设置**的会话开关（只返回至少有一维非 inherit 的行），供面板/状态展示。
 * 读不到（只读库、无 db 句柄）→ 返回 []，不抛。
 */
export function listSessionModes(store, { limit = 200 } = {}) {
  const db = store?.db ?? null
  if (!db || typeof db.prepare !== 'function') return []
  try {
    const rows = db
      .prepare('SELECT key, value FROM meta WHERE key LIKE ? ORDER BY key LIMIT ?')
      .all(`${SESSION_MODE_META_PREFIX}%`, Math.max(1, Number(limit) || 200))
    const out = []
    for (const row of rows) {
      const sessionId = String(row.key ?? '').slice(SESSION_MODE_META_PREFIX.length)
      if (!sessionId) continue
      const mode = parseSessionMode(row.value)
      if (SESSION_MODE_DIMS.every((dim) => mode[dim] === 'inherit')) continue
      out.push({ sessionId, ...mode })
    }
    return out
  } catch {
    return []
  }
}
