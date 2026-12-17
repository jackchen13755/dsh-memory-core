/**
 * 记忆质量评审状态机（P1）：review_state 表读写、dirty 标记、候选选择、keep streak、
 * gate skip 与失败重试。
 *
 * 设计要点（PLAN §1.3 / §3.2）：
 *   - 只依赖 store.db / store.getMeta / store.setMeta，不 import 任何业务模块（无环）；
 *   - 所有 SQL 参数化；
 *   - 失败**绝不**写 reviewed_hash / reviewed_at（下轮仍可重试）；
 *   - gate skip 不改 streak、不写 reviewed_hash，只把 next_due_at 推后（不早于 now+staleDays，
 *     原本更晚则保留更晚）；
 *   - keep streak：首次 keep → streak=1、间隔 min(staleDays×2, 120d)；第二次及以后 →
 *     interval min(staleDays×4, 120d)；非 keep 归零并 next_due=now+staleDays；
 *   - 候选：① dirty/未审最老优先（最多 batchSize）；② 时钟到期（clean 且 next_due<=now）抽样
 *     ≤ floor(batchSize/5)，且只在剩余槽位取（batchSize<5 不抽样、不挤占 dirty）。
 */

const DAY_MS = 86400000
const MAX_STREAK_BACKOFF_DAYS = 120

function normalizeIds(ids) {
  const raw = Array.isArray(ids) ? ids : [ids]
  const out = []
  for (const id of raw) {
    if (typeof id !== 'string') continue
    const text = id.trim()
    if (text) out.push(text)
  }
  return [...new Set(out)]
}

function normNow(now) {
  const n = Number(now)
  return Number.isFinite(n) ? Math.trunc(n) : Date.now()
}

/** 读一条评审状态；不存在或表缺失返回 null（不抛）。 */
export function getReviewState(store, unitId) {
  const id = typeof unitId === 'string' ? unitId.trim() : ''
  if (!store?.db || !id) return null
  try {
    return store.db.prepare('SELECT * FROM review_state WHERE unit_id = ?').get(id) ?? null
  } catch {
    return null
  }
}

/**
 * 标记事件驱动 dirty。只对 active 且存在的单元 upsert；无状态行时插一行
 * （reviewed_hash 保持 NULL = 未审）。返回被标记的单元数；内部 catch，永不抛。
 */
export function markReviewDirty(store, ids, reason, now = Date.now()) {
  const list = normalizeIds(ids)
  if (!store?.db || list.length === 0) return 0
  const at = normNow(now)
  const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 64) : 'edit'
  let marked = 0
  try {
    const exists = store.db.prepare("SELECT id FROM units WHERE id = ? AND status = 'active'")
    const upsert = store.db.prepare(
      `INSERT INTO review_state (unit_id, dirty_at, dirty_reason, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(unit_id) DO UPDATE SET
         dirty_at = excluded.dirty_at,
         dirty_reason = excluded.dirty_reason,
         updated_at = excluded.updated_at`,
    )
    for (const id of list) {
      if (!exists.get(id)) continue
      upsert.run(id, at, why, at)
      marked += 1
    }
  } catch {
    return marked
  }
  return marked
}

/**
 * 收集「有 pending memory-review / memory-abstract 建议」的单元 id。
 * 返回 Map<unitId, suggestionId>。
 */
function collectPendingReviewUnits(store) {
  const blocked = new Map()
  try {
    const rows = store.db
      .prepare("SELECT id, kind, payload FROM suggestions WHERE status = 'pending' AND kind IN ('memory-review', 'memory-abstract')")
      .all()
    for (const row of rows) {
      let payload = {}
      try {
        const parsed = JSON.parse(row.payload ?? '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed
      } catch {
        payload = {}
      }
      if (row.kind === 'memory-review') {
        const unitId = payload.unitId ?? payload.sourceId ?? payload.source?.id
        if (typeof unitId === 'string' && unitId && !blocked.has(unitId)) blocked.set(unitId, row.id)
      } else {
        const ids = Array.isArray(payload.sourceIds)
          ? payload.sourceIds
          : Array.isArray(payload.sources)
            ? payload.sources.map((s) => (typeof s === 'string' ? s : s?.id))
            : []
        for (const unitId of ids) {
          if (typeof unitId === 'string' && unitId && !blocked.has(unitId)) blocked.set(unitId, row.id)
        }
      }
    }
  } catch {
    /* suggestions 表缺失 / 坏数据：不阻塞候选 */
  }
  return blocked
}

/** 从 joined 行里剥掉 r_* 别名，返回干净的 unit 行。 */
function cleanUnitRow(row) {
  const unit = {}
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('r_')) continue
    unit[key] = value
  }
  return unit
}

/**
 * 选本轮评审候选。
 * @returns {Array<{unit: object, reason: string, clockSample: boolean, dirtyReason?: string|null}>}
 */
export function selectReviewCandidates(store, { now = Date.now(), batchSize = 8, staleDays = 30 } = {}) {
  const at = normNow(now)
  const cap = Math.max(1, Math.floor(Number(batchSize) || 8))
  // staleDays 保留在签名里（由调用方传入同一配置，便于未来按 due 回落）；当前不参与筛选。
  void staleDays
  if (!store?.db) return []
  const blocked = collectPendingReviewUnits(store)
  const picked = new Set()
  const out = []

  // ① dirty / 未审 / hash 已变：最老优先，最多 cap 个
  let dirtyRows = []
  try {
    dirtyRows = store.db
      .prepare(
        `SELECT u.*, r.reviewed_hash AS r_reviewed_hash, r.gate_hash AS r_gate_hash,
                r.gate_decision AS r_gate_decision, r.gate_at AS r_gate_at, r.next_due_at AS r_next_due_at,
                r.dirty_at AS r_dirty_at, r.dirty_reason AS r_dirty_reason,
                r.keep_streak AS r_keep_streak, r.last_verdict AS r_last_verdict
           FROM units u
           LEFT JOIN review_state r ON r.unit_id = u.id
          WHERE u.status = 'active'
            AND (r.unit_id IS NULL OR r.dirty_at IS NOT NULL OR r.reviewed_hash IS NULL OR r.reviewed_hash <> u.content_hash)
          ORDER BY COALESCE(r.dirty_at, u.created_at, u.updated_at) ASC, u.id ASC`,
      )
      .all()
  } catch {
    dirtyRows = []
  }
  for (const row of dirtyRows) {
    if (out.length >= cap) break
    if (blocked.has(row.id) || picked.has(row.id)) continue
    // M3：只有「gate skip 针对当前 hash、next_due 未到、且 gate_at 不早于 dirty_at」才压制；
    // 比 gate_at 更新的 dirty 事件（corrects/contradicts/related-write 等）必须立即成为候选。
    const gateSkippedCurrent =
      row.r_gate_decision === 'skip' &&
      row.r_gate_hash === row.content_hash &&
      row.r_gate_at != null &&
      Number(row.r_gate_at) >= Number(row.r_dirty_at ?? 0) &&
      row.r_next_due_at != null &&
      Number(row.r_next_due_at) > at
    if (gateSkippedCurrent) continue
    let reason = 'unreviewed'
    if (row.r_dirty_at != null) reason = 'dirty'
    else if (row.r_reviewed_hash != null) reason = 'changed'
    const entry = { unit: cleanUnitRow(row), reason, clockSample: false }
    if (row.r_dirty_at != null) entry.dirtyReason = row.r_dirty_reason ?? null
    picked.add(row.id)
    out.push(entry)
  }

  // ② 时钟兜底抽样：只在剩余槽位取，且 batchSize<5 不抽样
  const dirtyCount = out.length
  const remaining = cap - dirtyCount
  const maxClock = cap < 5 ? 0 : Math.max(0, Math.floor(cap / 5))
  const take = Math.min(maxClock, remaining)
  if (take > 0) {
    let clockRows = []
    try {
      clockRows = store.db
        .prepare(
          `SELECT u.*, r.next_due_at AS r_next_due_at, r.reviewed_hash AS r_reviewed_hash,
                  r.gate_hash AS r_gate_hash, r.gate_decision AS r_gate_decision
             FROM units u
             JOIN review_state r ON r.unit_id = u.id
            WHERE u.status = 'active'
              AND r.dirty_at IS NULL
              AND r.reviewed_hash IS NOT NULL AND r.reviewed_hash = u.content_hash
              AND r.next_due_at IS NOT NULL AND r.next_due_at <= ?
            ORDER BY r.next_due_at ASC, u.id ASC`,
        )
        .all(at)
    } catch {
      clockRows = []
    }
    let taken = 0
    for (const row of clockRows) {
      if (taken >= take) break
      if (blocked.has(row.id) || picked.has(row.id)) continue
      const gateSkippedCurrent = row.r_gate_decision === 'skip' && row.r_gate_hash === row.content_hash
      // 时钟候选本身已到期（next_due<=now），即便历史上是 gate skip，到期后也允许再评
      void gateSkippedCurrent
      picked.add(row.id)
      out.push({ unit: cleanUnitRow(row), reason: 'clock', clockSample: true })
      taken += 1
    }
  }
  return out
}

/**
 * gate 判 skip：只写 gate_* 与 next_due_at（不早于 now+staleDays，原本更晚则保留更晚），
 * 不动 reviewed_hash / reviewed_at / keep_streak。
 */
export function recordGateSkip(store, unitId, hash, now = Date.now(), staleDays = 30) {
  const id = typeof unitId === 'string' ? unitId.trim() : ''
  if (!store?.db || !id) return null
  const at = normNow(now)
  const days = Math.max(1, Number(staleDays) || 30)
  const due = at + days * DAY_MS
  store.db
    .prepare(
      `INSERT INTO review_state (unit_id, gate_hash, gate_at, gate_decision, next_due_at, updated_at)
       VALUES (?, ?, ?, 'skip', ?, ?)
       ON CONFLICT(unit_id) DO UPDATE SET
         gate_hash = excluded.gate_hash,
         gate_at = excluded.gate_at,
         gate_decision = 'skip',
         next_due_at = CASE
           WHEN review_state.next_due_at IS NOT NULL AND review_state.next_due_at > excluded.next_due_at
             THEN review_state.next_due_at
           ELSE excluded.next_due_at
         END,
         updated_at = excluded.updated_at`,
    )
    .run(id, hash ?? null, at, due, at)
  return getReviewState(store, id)
}

/**
 * 记录一次评审失败（gate/full/非法判词/异常）：failed_attempts+1、last_error（≤500 字），
 * **不写** reviewed_hash / reviewed_at，下轮可重试。
 */
export function recordReviewFailure(store, unitId, error, now = Date.now()) {
  const id = typeof unitId === 'string' ? unitId.trim() : ''
  if (!store?.db || !id) return null
  const at = normNow(now)
  const raw = typeof error === 'string' ? error : String(error?.message ?? error ?? '')
  const text = raw.trim().slice(0, 500) || 'unknown-error'
  store.db
    .prepare(
      `INSERT INTO review_state (unit_id, failed_attempts, last_error, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(unit_id) DO UPDATE SET
         failed_attempts = review_state.failed_attempts + 1,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
    )
    .run(id, text, at)
  return getReviewState(store, id)
}

/**
 * 记录一次成功 full 判词：写 reviewed_hash / last_verdict / reviewed_at，清 dirty 与失败计数；
 * keep 按 streak 更新 next_due_at，非 keep streak 归零并 next_due=now+staleDays。
 */
export function finishReview(store, unitId, { hash, verdict, suggestionId = null, now = Date.now(), staleDays = 30 } = {}) {
  const id = typeof unitId === 'string' ? unitId.trim() : ''
  if (!store?.db || !id) return null
  const at = normNow(now)
  const days = Math.max(1, Number(staleDays) || 30)
  const prev = getReviewState(store, id)
  const isKeep = verdict === 'keep'
  let streak = 0
  let nextDue
  if (isKeep) {
    streak = Number(prev?.keep_streak ?? 0) + 1
    const factor = streak === 1 ? 2 : 4
    nextDue = at + Math.min(days * factor, MAX_STREAK_BACKOFF_DAYS) * DAY_MS
  } else {
    streak = 0
    nextDue = at + days * DAY_MS
  }
  const sid = typeof suggestionId === 'string' && suggestionId ? suggestionId : null
  store.db
    .prepare(
      `INSERT INTO review_state
         (unit_id, reviewed_hash, last_verdict, keep_streak, reviewed_at, next_due_at,
          dirty_at, dirty_reason, failed_attempts, last_error, last_suggestion_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?)
       ON CONFLICT(unit_id) DO UPDATE SET
         reviewed_hash = excluded.reviewed_hash,
         last_verdict = excluded.last_verdict,
         keep_streak = excluded.keep_streak,
         reviewed_at = excluded.reviewed_at,
         next_due_at = excluded.next_due_at,
         dirty_at = NULL,
         dirty_reason = NULL,
         failed_attempts = 0,
         last_error = NULL,
         last_suggestion_id = COALESCE(excluded.last_suggestion_id, review_state.last_suggestion_id),
         gate_hash = NULL,
         gate_at = NULL,
         gate_decision = NULL,
         updated_at = excluded.updated_at`,
    )
    .run(id, hash ?? null, verdict ?? null, streak, at, nextDue, sid, at)
  return getReviewState(store, id)
}

/**
 * 评审欠账（P2 mem_status 用）：active 单元里未完整评审（无 state / reviewed_hash 为空 /
 * hash 不同 / dirty）或时钟到期（next_due_at<=now）的数量，以及最久天数。
 * 永不抛；表缺失返回全 0。
 */
export function countReviewDebt(store, { now = Date.now() } = {}) {
  const at = normNow(now)
  const empty = { pendingReview: 0, unreviewed: 0, dirty: 0, due: 0, oldestDays: 0 }
  if (!store?.db) return empty
  try {
    const rows = store.db
      .prepare(
        `SELECT u.id, u.created_at, u.updated_at, u.content_hash,
                r.unit_id AS r_unit_id, r.reviewed_hash AS r_reviewed_hash,
                r.dirty_at AS r_dirty_at, r.next_due_at AS r_next_due_at,
                r.gate_decision AS r_gate_decision, r.gate_hash AS r_gate_hash, r.gate_at AS r_gate_at
           FROM units u
           LEFT JOIN review_state r ON r.unit_id = u.id
          WHERE u.status = 'active'`,
      )
      .all()
    let pendingReview = 0
    let unreviewed = 0
    let due = 0
    let dirty = 0
    let oldest = null
    for (const row of rows) {
      // m8：gate 判过 skip 且 next_due 未到、期间没有更新的 dirty 事件 → 不算欠账
      const gateAt = row.r_gate_at == null ? null : Number(row.r_gate_at)
      const dirtyAt = row.r_dirty_at == null ? null : Number(row.r_dirty_at)
      if (
        row.r_gate_decision === 'skip' &&
        row.r_gate_hash === row.content_hash &&
        gateAt !== null &&
        (dirtyAt === null || dirtyAt <= gateAt) &&
        row.r_next_due_at != null &&
        Number(row.r_next_due_at) > at
      ) {
        continue
      }
      const unrev =
        row.r_unit_id == null ||
        row.r_reviewed_hash == null ||
        row.r_reviewed_hash !== row.content_hash ||
        row.r_dirty_at != null
      const isDue = row.r_next_due_at != null && Number(row.r_next_due_at) <= at
      if (row.r_dirty_at != null) dirty += 1
      if (unrev) {
        unreviewed += 1
        const t = Number(row.r_dirty_at ?? row.created_at ?? row.updated_at ?? at)
        if (Number.isFinite(t) && (oldest === null || t < oldest)) oldest = t
      } else if (isDue) {
        due += 1
        const t = Number(row.r_next_due_at ?? at)
        if (Number.isFinite(t) && (oldest === null || t < oldest)) oldest = t
      }
      if (unrev || isDue) pendingReview += 1
    }
    return {
      pendingReview,
      unreviewed,
      dirty,
      due,
      oldestDays: oldest === null ? 0 : Math.max(0, Math.floor((at - oldest) / DAY_MS)),
    }
  } catch {
    return empty
  }
}
