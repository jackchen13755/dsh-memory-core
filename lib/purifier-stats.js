/**
 * 提纯仪表（P2）：为 `mem_status` / 诊断提供只读聚合指标。
 *
 * 口径（PLAN §3.5）：
 *   - dormant：status='active' AND access_count=0，且窗口内无自动注入（`inject:count:<id>` 不存在
 *     或其 at < now-windowDays*86400000）；按 created_at ASC 取前 5，count 是全量。
 *   - debt：pending suggestions 总数/byKind（固定五类）/最久天数；pendingReview 来自 countReviewDebt。
 *   - funnel：分母 = 窗口内（at >= since）有注入记录的去重 id；分子 = 这些 id 中
 *     `read:count:<id>.at >= inject:count:<id>.at` 的数量（注入后按 id 读才算转化）；
 *     readTotal = 窗口内 read:count.at >= since 的去重 id 数。
 *   - superseded：status='superseded' 计数；conflicts：edges contradicts 按无序对去重（两端都存在）；
 *     conflictUnits：涉及到的 active unit 去重数。
 *
 * 所有聚合各自 try/catch 降级，任何子查询失败都绝不抛错；旧库无 read:count 时为 0。
 */
import { countReviewDebt } from './review-state.js'

export const PURIFIER_WINDOW_DAYS = 30
const DAY_MS = 86400000
const MAX_DORMANT_IDS = 5
const BY_KIND = ['memory', 'memory-review', 'memory-abstract', 'todo', 'skill']

function normNow(now) {
  const n = Number(now)
  return Number.isFinite(n) ? Math.trunc(n) : Date.now()
}

/** 读一类 meta 计数键：返回 Map<id, {n, at}>；坏值跳过。 */
function readCountMap(store, prefix) {
  const map = new Map()
  try {
    const rows = store.db.prepare('SELECT key, value FROM meta WHERE key LIKE ?').all(`${prefix}%`)
    for (const row of rows) {
      const id = String(row.key ?? '').slice(prefix.length)
      if (!id) continue
      let n = 0
      let at = null
      const raw = row.value
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          n = Number(parsed.n)
          at = parsed.at === null || parsed.at === undefined ? null : Number(parsed.at)
        } else {
          n = Number(parsed)
        }
      } catch {
        n = Number(raw)
      }
      if (!Number.isFinite(n)) n = 0
      if (at !== null && !Number.isFinite(at)) at = null
      map.set(id, { n, at })
    }
  } catch {
    /* 表缺失/只读：当空 */
  }
  return map
}

/**
 * 记录一次「按 id 读取」（只由 mem_get 在找到条目时调用）。
 * 写 meta `read:count:<id>` = JSON `{n, at}`；同一 id 累加 n、刷新 at。永不抛。
 */
export function bumpReadCount(store, id, now = Date.now()) {
  const unitId = typeof id === 'string' ? id.trim() : ''
  if (!unitId) return { ok: false }
  if (!store || typeof store.getMeta !== 'function' || typeof store.setMeta !== 'function') return { ok: false }
  const at = normNow(now)
  try {
    let prev = 0
    const raw = store.getMeta(`read:count:${unitId}`, null)
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prev = Number(parsed.n) || 0
        else prev = Number(parsed) || 0
      } catch {
        prev = Number(raw) || 0
      }
    }
    const n = (Number.isFinite(prev) && prev > 0 ? Math.trunc(prev) : 0) + 1
    store.setMeta(`read:count:${unitId}`, JSON.stringify({ n, at }))
    return { ok: true, n, at }
  } catch {
    return { ok: false }
  }
}

/**
 * 提纯快照。返回固定字段形状；任何子查询失败降级为 0/空，不抛。
 */
export function purifierSnapshot(store, { now = Date.now(), windowDays = PURIFIER_WINDOW_DAYS } = {}) {
  const at = normNow(now)
  const days = Number.isFinite(Number(windowDays)) && Number(windowDays) > 0 ? Number(windowDays) : PURIFIER_WINDOW_DAYS
  const since = at - days * DAY_MS
  const snapshot = {
    windowDays: days,
    dormant: { count: 0, ids: [], truncated: false },
    debt: {
      pendingSuggestions: 0,
      byKind: Object.fromEntries(BY_KIND.map((k) => [k, 0])),
      pendingReview: 0,
      oldestPendingDays: 0,
    },
    funnel: { injected: 0, readAfterInject: 0, readRate: 0, readTotal: 0 },
    superseded: 0,
    conflicts: 0,
    conflictUnits: 0,
  }
  try {
    if (!store?.db) return snapshot

    let injectMap = new Map()
    let readMap = new Map()
    try {
      injectMap = readCountMap(store, 'inject:count:')
    } catch {
      injectMap = new Map()
    }
    try {
      readMap = readCountMap(store, 'read:count:')
    } catch {
      readMap = new Map()
    }

    // --- dormant ---
    try {
      const recentlyInjected = new Set()
      for (const [id, entry] of injectMap) {
        if (entry.n > 0 && entry.at !== null && entry.at >= since) recentlyInjected.add(id)
      }
      const rows = store.db
        .prepare("SELECT id FROM units WHERE status = 'active' AND access_count = 0 ORDER BY created_at ASC, id ASC")
        .all()
      const dormantIds = []
      for (const row of rows) {
        if (recentlyInjected.has(row.id)) continue
        dormantIds.push(row.id)
      }
      snapshot.dormant = {
        count: dormantIds.length,
        ids: dormantIds.slice(0, MAX_DORMANT_IDS),
        truncated: dormantIds.length > MAX_DORMANT_IDS,
      }
    } catch {
      /* 保留默认 0 */
    }

    // --- debt ---
    try {
      const byKind = Object.fromEntries(BY_KIND.map((k) => [k, 0]))
      let total = 0
      let oldest = null
      const rows = store.db
        .prepare("SELECT kind, COUNT(*) AS n, MIN(created_at) AS oldest FROM suggestions WHERE status = 'pending' GROUP BY kind")
        .all()
      for (const row of rows) {
        const n = Number(row.n) || 0
        total += n
        if (Object.prototype.hasOwnProperty.call(byKind, row.kind)) byKind[row.kind] = n
        const o = Number(row.oldest)
        if (Number.isFinite(o) && (oldest === null || o < oldest)) oldest = o
      }
      let pendingReview = 0
      try {
        pendingReview = Number(countReviewDebt(store, { now: at })?.pendingReview) || 0
      } catch {
        pendingReview = 0
      }
      snapshot.debt = {
        pendingSuggestions: total,
        byKind,
        pendingReview,
        oldestPendingDays: oldest === null ? 0 : Math.max(0, Math.floor((at - oldest) / DAY_MS)),
      }
    } catch {
      /* 保留默认 0 */
    }

    // --- funnel ---
    try {
      const injected = new Map()
      for (const [id, entry] of injectMap) {
        if (entry.at !== null && entry.at >= since) injected.set(id, entry.at)
      }
      let readAfterInject = 0
      for (const [id, injectAt] of injected) {
        const read = readMap.get(id)
        if (read && read.at !== null && read.at >= injectAt) readAfterInject += 1
      }
      let readTotal = 0
      for (const entry of readMap.values()) {
        if (entry.at !== null && entry.at >= since) readTotal += 1
      }
      const injectedCount = injected.size
      const readRate = injectedCount > 0 ? Math.round((readAfterInject / injectedCount) * 10000) / 10000 : 0
      snapshot.funnel = { injected: injectedCount, readAfterInject, readRate, readTotal }
    } catch {
      /* 保留默认 0 */
    }

    // --- superseded ---
    try {
      const row = store.db.prepare("SELECT COUNT(*) AS n FROM units WHERE status = 'superseded'").get()
      snapshot.superseded = Number(row?.n) || 0
    } catch {
      /* 保留默认 0 */
    }

    // --- conflicts / conflictUnits ---
    try {
      const rows = store.db
        .prepare(
          `SELECT e.from_id AS a, e.to_id AS b, ua.status AS sa, ub.status AS sb
             FROM edges e
             JOIN units ua ON ua.id = e.from_id
             JOIN units ub ON ub.id = e.to_id
            WHERE e.kind = 'contradicts'`,
        )
        .all()
      const pairs = new Set()
      const activeUnits = new Set()
      for (const row of rows) {
        const a = String(row.a)
        const b = String(row.b)
        const key = a <= b ? `${a}\u0000${b}` : `${b}\u0000${a}`
        if (pairs.has(key)) continue
        pairs.add(key)
        if (row.sa === 'active') activeUnits.add(a)
        if (row.sb === 'active') activeUnits.add(b)
      }
      snapshot.conflicts = pairs.size
      snapshot.conflictUnits = activeUnits.size
    } catch {
      /* 保留默认 0 */
    }

    return snapshot
  } catch {
    return { error: 'probe-failed' }
  }
}
