/**
 * 记忆质量评审（P1）+ 抽象建议制（P2）。
 *
 * 两段式：gate（便宜分诊，skip/review）→ full（闭集判词）。
 * 硬边界：
 *   - **任何模式都不改 units**：dryRun=true/false 都只写 review_state 与 pending suggestions
 *     （`mode:'suggest-only'`）；人工批准 `approveReviewSuggestion` / `approveAbstractSuggestion`
 *     才应用；
 *   - 所有非 keep 判词创建 `kind='memory-review'` pending suggestion，id 由
 *     `deriveEntryId('review', unitId, hash, verdict)` 确定，`INSERT OR IGNORE` 不累加 support；
 *   - 失败/非法判词只记 `recordReviewFailure`（不写 reviewed_hash，下一轮重试）；
 *   - dailyBudget 计的是当天真实 LLM stream 尝试次数（含档位回退），每次发请求前先 reserve；
 *   - 每次尝试都按 cost-ledger 原口径记 `layer='review:gate'|'review:full'`（usage 取不到写 null）。
 */
import { recordCost } from './cost-ledger.js'
import { enqueue } from './obsolete-notices.js'
import { deriveEntryId, sha1 } from './paths.js'
import { buildGateRequest, buildReviewRequest, parseGateResponse, parseReviewResponse, REVIEW_VERDICTS } from './review-prompts.js'
import {
  finishReview,
  markReviewDirty,
  recordGateSkip,
  recordReviewFailure,
  selectReviewCandidates,
} from './review-state.js'
import { archiveUnit, supersedeUnit } from './unit-lifecycle.js'
import { checkPortability, scanInjection, scanSecrets, validateNotWhen } from './writer.js'

/** 默认配置（lead 决定：enabled 默认 true；dryRun 只是安全声明，不提供自动 apply）。 */
export const REVIEW_DEFAULTS = {
  enabled: true,
  dryRun: true,
  dailyBudget: 20,
  batchSize: 8,
  staleDays: 30,
  autoArchiveDays: 14,
  allowModelDecide: false,
}

const DAY_MS = 86400000
const REVIEW_BUDGET_KEY = 'review:day'
const ITEM_KINDS = new Set(['rule', 'preference', 'fact', 'decision', 'pitfall', 'env', 'progress'])

// --- 小工具 -----------------------------------------------------------------

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw ?? '')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseMeta(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  const parsed = parseJsonObject(raw)
  return parsed ?? {}
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normNow(now) {
  const n = Number(now)
  return Number.isFinite(n) ? Math.trunc(n) : Date.now()
}

/** 本地日期键（YYYY-MM-DD，按机器本地时区）。 */
export function localDayKey(now = Date.now()) {
  const d = new Date(normNow(now))
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 从流式记录里尽力取 usage（口径与 lib/extract.js 的 pickUsage 一致；取不到写 null，不猜 0）。 */
function pickUsage(record) {
  if (!record || typeof record !== 'object') return null
  const src = record.usage && typeof record.usage === 'object' ? record.usage : record.type === 'usage' ? record : null
  if (!src) return null
  const pick = (...names) => {
    for (const name of names) {
      const raw = src[name]
      if (raw === null || raw === undefined) continue
      if (typeof raw === 'boolean') continue
      if (typeof raw === 'string' && raw.trim() === '') continue
      if (typeof raw !== 'number' && typeof raw !== 'string') continue
      const value = Number(raw)
      if (Number.isFinite(value) && value >= 0) return Math.trunc(value)
    }
    return null
  }
  const usage = {
    input: pick('inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens'),
    output: pick('outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens'),
    reasoning: pick('reasoningTokens', 'reasoning_tokens'),
  }
  return usage.input === null && usage.output === null && usage.reasoning === null ? null : usage
}

function requestChars(request) {
  let total = String(request?.system ?? '').length
  for (const message of request?.messages ?? []) {
    if (typeof message?.content === 'string') total += message.content.length
    else for (const part of message?.content ?? []) if (part?.type === 'text' && typeof part.text === 'string') total += part.text.length
  }
  return total
}

// --- 每日预算（meta `review:day`，本地日期键） -------------------------------

function freshBudget(day) {
  return { day, calls: 0, gate: 0, full: 0, input_chars: 0, output_tokens: null }
}

function readDayBudget(store, day) {
  try {
    const raw = store.getMeta(REVIEW_BUDGET_KEY, null)
    if (!raw) return freshBudget(day)
    const parsed = JSON.parse(raw)
    if (!isPlainObject(parsed) || parsed.day !== day) return freshBudget(day)
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
    const outRaw = parsed.output_tokens
    return {
      day,
      calls: num(parsed.calls),
      gate: num(parsed.gate),
      full: num(parsed.full),
      input_chars: num(parsed.input_chars),
      output_tokens: outRaw === null || outRaw === undefined ? null : num(outRaw),
    }
  } catch {
    return freshBudget(day)
  }
}

function writeDayBudget(store, budget) {
  try {
    store.setMeta(REVIEW_BUDGET_KEY, JSON.stringify(budget))
    return true
  } catch {
    /* 预算 meta 写失败不应打断评审本身 */
    return false
  }
}

function rollbackQuietly(db, began) {
  if (!began) return
  try {
    db.exec('ROLLBACK')
  } catch {
    /* 已回滚 / 事务未开启 */
  }
}

/**
 * 发请求前 reserve 一次调用；到上限返回 {ok:false}。
 * m2：读改写用 BEGIN IMMEDIATE 串行化（跨进程并发不会同时通过上限检查）；
 * 任何失败先 ROLLBACK 再保守返回 {ok:false, budgetExhausted:true}（宁可本轮停评也不超预算）。
 */
function reserveDayBudget(store, day, tier, inputChars, limit) {
  const db = store.db
  let began = false
  try {
    db.exec('BEGIN IMMEDIATE')
    began = true
    const budget = readDayBudget(store, day)
    if (budget.calls >= limit) {
      rollbackQuietly(db, began)
      return { ok: false, budgetExhausted: true }
    }
    budget.calls += 1
    budget[tier] += 1
    budget.input_chars += inputChars
    if (!writeDayBudget(store, budget)) throw new Error('budget-meta-write-failed')
    db.exec('COMMIT')
    return { ok: true }
  } catch {
    rollbackQuietly(db, began)
    return { ok: false, budgetExhausted: true }
  }
}

/**
 * 累计输出 token 到**调用当时的本地日**（m2）：跨午夜后若另一实例已写入新一天记录，
 * 这里按当前本地日读改写，绝不把旧日的 freshBudget 写回覆盖新一天记录。
 * nowMs 缺省 Date.now()；runReview 传入逻辑时钟（at + 真实经过时间）以便测试可控。
 */
function addDayTokens(store, day, usage, nowMs = Date.now()) {
  const out = usage?.output
  if (out === null || out === undefined || !Number.isFinite(Number(out))) return
  const currentDay = localDayKey(nowMs)
  const targetDay = currentDay || day
  const db = store.db
  let began = false
  try {
    db.exec('BEGIN IMMEDIATE')
    began = true
    let parsed = null
    try {
      const raw = store.getMeta(REVIEW_BUDGET_KEY, null)
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    if (isPlainObject(parsed) && typeof parsed.day === 'string' && parsed.day > targetDay) {
      // 存储里的日期比当前本地日更新（时钟回拨等）：不覆盖更新的记录
      rollbackQuietly(db, began)
      return
    }
    let budget
    if (isPlainObject(parsed) && parsed.day === targetDay) {
      budget = readDayBudget(store, targetDay)
    } else {
      // 跨天（或没有当天记录）：为新一天建立记录，不回写旧日
      budget = freshBudget(targetDay)
    }
    budget.output_tokens = (budget.output_tokens ?? 0) + Number(out)
    if (!writeDayBudget(store, budget)) throw new Error('budget-meta-write-failed')
    db.exec('COMMIT')
  } catch {
    rollbackQuietly(db, began)
  }
}

// --- LLM 调用（带预算、档位回退、成本记账） ----------------------------------

/**
 * 发一次评审 LLM 调用（tier: 'gate'|'full'）。
 * 每次 `llm.stream()` 尝试：先 reserve 预算 → 发请求 → 记成本账/预算 token。
 * 首次带 reasoningEffort；报错或空正文时退回不带档位重试一次（同样受预算约束）。
 */
async function callReviewLlm({ store, llm, route, request, tier, dailyBudget, nowFn = Date.now, log = () => {} }) {
  let attempts = 0
  const inputChars = requestChars(request)
  const attempt = async (withEffort) => {
    // 每次真实 LLM 调用按「调用当时」的本地日计预算（跨午夜不落回旧日）
    const callDay = localDayKey(nowFn())
    if (!reserveDayBudget(store, callDay, tier, inputChars, dailyBudget).ok) return { budgetExhausted: true }
    attempts += 1
    const startedAt = Date.now()
    const options = {
      provider: route.provider,
      model: route.model,
      system: request.system,
      temperature: 0,
      messages: request.messages,
      maxTokens: request.maxTokens,
      ...(withEffort && request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
    }
    let text = ''
    let usage = null
    try {
      const stream = llm.stream(options)
      for await (const record of stream) {
        if (record?.type === 'text-delta' && typeof record.text === 'string') text += record.text
        const seen = pickUsage(record)
        if (seen) {
          usage = usage ?? { input: null, output: null, reasoning: null }
          for (const [key, value] of Object.entries(seen)) if (value !== null) usage[key] = value
        }
      }
    } catch (error) {
      recordCost(store, {
        at: startedAt,
        provider: route.provider,
        model: route.model,
        layer: `review:${tier}`,
        input_chars: inputChars,
        output_tokens: usage?.output ?? null,
        reasoning_tokens: usage?.reasoning ?? null,
      })
      addDayTokens(store, callDay, usage, nowFn())
      return { error: String(error?.message ?? error) }
    }
    recordCost(store, {
      at: startedAt,
      provider: route.provider,
      model: route.model,
      layer: `review:${tier}`,
      input_chars: inputChars,
      output_tokens: usage?.output ?? null,
      reasoning_tokens: usage?.reasoning ?? null,
    })
    addDayTokens(store, callDay, usage, nowFn())
    if (!text.trim()) return { error: '模型返回空正文' }
    return { ok: true, text }
  }
  const first = await attempt(true)
  if (first.ok) return { ok: true, text: first.text, attempts, degraded: false }
  if (first.budgetExhausted) return { ok: false, error: '预算已用尽', attempts, budgetExhausted: true }
  log(`评审 ${tier} 调用需退回默认档位（${first.error}）`)
  const retry = await attempt(false)
  if (retry.ok) return { ok: true, text: retry.text, attempts, degraded: true }
  if (retry.budgetExhausted) return { ok: false, error: first.error ?? '预算已用尽', attempts, budgetExhausted: true }
  return { ok: false, error: retry.error ?? first.error ?? '模型调用失败', attempts }
}

// --- 建议构造 ---------------------------------------------------------------

function insertReviewSuggestion({ store, id, unit, parsed, now, warnings = [] }) {
  const { verdict, reason, proposed } = parsed
  const meta = parseMeta(unit.meta)
  let flatContent = unit.content
  let flatTrack = unit.track
  let flatScope = unit.scope
  let flatKind = unit.kind ?? 'fact'
  let flatNotWhen = unit.not_when ?? null
  if (verdict === 'rewrite') {
    flatContent = proposed.content
    if (proposed.notWhen !== undefined) flatNotWhen = proposed.notWhen
  } else if (verdict === 'split') {
    flatContent = proposed.items.map((item) => item.content).join('\n')
    flatKind = proposed.items[0]?.kind ?? flatKind
  } else if (verdict === 'export-suggestion') {
    flatContent = proposed.content
  } else if (verdict === 'promote-suggest') {
    flatTrack = proposed.track
    flatScope = 'global'
  }
  const payload = {
    unitId: unit.id,
    sourceId: unit.id,
    verdict,
    reason,
    proposed: proposed ?? null,
    // 扁平字段：沿用现有待确认列表/采纳按钮的展示口径
    content: flatContent,
    track: flatTrack,
    scope: flatScope,
    kind: flatKind === 'abstract' ? 'fact' : flatKind,
    notWhen: flatNotWhen,
    baseVersion: Number(unit.version),
    baseHash: unit.content_hash,
    source: {
      id: unit.id,
      track: unit.track,
      scope: unit.scope,
      kind: unit.kind,
      version: Number(unit.version),
      contentHash: unit.content_hash,
      content: unit.content,
      notWhen: unit.not_when ?? null,
      summary: meta.summary ?? null,
      title: meta.title ?? null,
    },
    origin: 'review',
    // m4：medium/low 注入命中随建议带给复核者（不阻断，只提示）
    warnings: Array.isArray(warnings) ? warnings : [],
  }
  const payloadText = JSON.stringify(payload)
  const existing = store.db.prepare('SELECT id, status FROM suggestions WHERE id = ?').get(id)
  if (!existing) {
    store.db
      .prepare(
        `INSERT INTO suggestions (id, kind, target, payload, session_id, created_at, status, support, last_seen_at)
         VALUES (?, 'memory-review', ?, ?, NULL, ?, 'pending', 1, ?)`,
      )
      .run(id, unit.track, payloadText, now, now)
    return { created: true, revived: false, existing: false }
  }
  if (existing.status === 'pending' || existing.status === 'approved') {
    // 同 id 仍 pending/approved：不重复插、不累加 support，视为已有建议可继续 finishReview
    return { created: false, revived: false, existing: true }
  }
  // rejected / archived：原地复活为 pending（payload 更新、决定字段清空、时间戳刷新、support 不累加）
  store.db
    .prepare(
      `UPDATE suggestions
          SET status = 'pending', target = ?, payload = ?, session_id = NULL,
              created_at = ?, decided_at = NULL, decided_by = NULL, last_seen_at = ?
        WHERE id = ?`,
    )
    .run(unit.track, payloadText, now, now, id)
  return { created: true, revived: true, existing: true }
}

/** 抽取 medium/low 级注入命中（不阻断；high 会在批准时直接拒绝）。 */
function collectInjectionWarnings(text) {
  if (typeof text !== 'string' || !text) return []
  try {
    return scanInjection(text)
      .hits.filter((h) => h.severity !== 'high')
      .map((h) => ({ name: h.name, severity: h.severity }))
  } catch {
    return []
  }
}

function mergeWarnings(...groups) {
  const seen = new Set()
  const out = []
  for (const group of groups) {
    for (const w of Array.isArray(group) ? group : []) {
      if (!w || typeof w !== 'object') continue
      const key = `${w.severity ?? ''}:${w.name ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ name: w.name, severity: w.severity })
    }
  }
  return out
}

/** 评审判词产生的新正文里，medium/low 注入命中的告警清单（写入建议 payload.warnings）。 */
function warningsForParsed(parsed) {
  const proposed = isPlainObject(parsed?.proposed) ? parsed.proposed : {}
  const parts = []
  if (parsed?.verdict === 'rewrite' || parsed?.verdict === 'export-suggestion') {
    if (typeof proposed.content === 'string') parts.push(proposed.content)
    if (typeof proposed.notWhen === 'string') parts.push(proposed.notWhen)
  } else if (parsed?.verdict === 'split' && Array.isArray(proposed.items)) {
    for (const item of proposed.items) if (typeof item?.content === 'string') parts.push(item.content)
  }
  return mergeWarnings(...parts.map((part) => collectInjectionWarnings(part)))
}

// --- runReview --------------------------------------------------------------

/**
 * 两段式评审巡演（proposal-only，不改 units）。
 * @returns {{ ok:boolean, step:'review', mode?:'suggest-only', scanned?:number, gateCalls?:number, fullCalls?:number,
 *             suggested?:number, kept?:number, skipped?:number, budgetExhausted?:boolean, failed?:number,
 *             reason?:string, skipped?:string }}
 */
export async function runReview({ store, llm = null, route = null, config = {}, now = Date.now(), log = () => {} } = {}) {
  const cfg = { ...REVIEW_DEFAULTS, ...(config ?? {}) }
  if (cfg.enabled === false) return { ok: true, step: 'review', skipped: 'disabled' }
  if (!llm || !route) return { ok: false, step: 'review', reason: '没有可用的模型路由' }
  if (!store?.db) return { ok: false, step: 'review', reason: '存储不可用' }
  const at = normNow(now)
  const numCfg = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback)
  const dailyBudget = Math.max(0, Math.floor(numCfg(cfg.dailyBudget, REVIEW_DEFAULTS.dailyBudget)))
  const batchSize = Math.max(1, Math.floor(numCfg(cfg.batchSize, REVIEW_DEFAULTS.batchSize)))
  const staleDays = Math.max(1, numCfg(cfg.staleDays, REVIEW_DEFAULTS.staleDays))
  // 逻辑时钟：以调用方传入的 now 为基准 + 真实经过时间（测试注入固定 now 仍按该日计；
  // 运行时 now≈Date.now()，跨午夜后自动落到新本地日）
  const runWallStart = Date.now()
  const clockNow = () => at + Math.max(0, Date.now() - runWallStart)
  const result = {
    ok: true,
    step: 'review',
    mode: 'suggest-only',
    scanned: 0,
    gateCalls: 0,
    fullCalls: 0,
    suggested: 0,
    kept: 0,
    skipped: 0,
    budgetExhausted: false,
    failed: 0,
  }
  let candidates = []
  try {
    candidates = selectReviewCandidates(store, { now: at, batchSize, staleDays })
  } catch (error) {
    log(`评审候选选择失败：${error?.message ?? error}`)
    candidates = []
  }
  result.scanned = candidates.length

  for (const candidate of candidates) {
    const unit = candidate?.unit
    if (!unit?.id) continue
    const hash = unit.content_hash
    if (dailyBudget <= 0 || readDayBudget(store, localDayKey(clockNow())).calls >= dailyBudget) {
      result.budgetExhausted = true
      break
    }
    try {
      // ---- gate ----
      const gateRequest = buildGateRequest(unit)
      const gateCall = await callReviewLlm({ store, llm, route, request: gateRequest, tier: 'gate', dailyBudget, nowFn: clockNow, log })
      result.gateCalls += gateCall.attempts ?? 0
      if (!gateCall.ok) {
        if ((gateCall.attempts ?? 0) > 0) {
          recordReviewFailure(store, unit.id, gateCall.error ?? 'gate-failed', at)
          result.failed += 1
        }
        if (gateCall.budgetExhausted) {
          result.budgetExhausted = true
          break
        }
        continue
      }
      const gateParsed = parseGateResponse(gateCall.text)
      if (!gateParsed.ok) {
        recordReviewFailure(store, unit.id, gateParsed.reason ?? 'invalid-gate', at)
        result.failed += 1
        continue
      }
      if (gateParsed.decision === 'skip') {
        recordGateSkip(store, unit.id, hash, at, staleDays)
        result.skipped += 1
        continue
      }

      // ---- full ----
      let related = []
      try {
        related = store.db
          .prepare(
            `SELECT id, track, scope, kind, content FROM units
              WHERE status = 'active' AND track = ? AND scope = ? AND id <> ?
              ORDER BY importance DESC, updated_at DESC LIMIT 6`,
          )
          .all(unit.track, unit.scope, unit.id)
      } catch {
        related = []
      }
      const reviewRequest = buildReviewRequest(unit, related)
      const fullCall = await callReviewLlm({ store, llm, route, request: reviewRequest, tier: 'full', dailyBudget, nowFn: clockNow, log })
      result.fullCalls += fullCall.attempts ?? 0
      if (!fullCall.ok) {
        if ((fullCall.attempts ?? 0) > 0) {
          recordReviewFailure(store, unit.id, fullCall.error ?? 'review-failed', at)
          result.failed += 1
        }
        if (fullCall.budgetExhausted) {
          result.budgetExhausted = true
          break
        }
        continue
      }
      const parsed = parseReviewResponse(fullCall.text, { selfId: unit.id })
      if (!parsed.ok) {
        recordReviewFailure(store, unit.id, parsed.reason ?? 'invalid-verdict', at)
        result.failed += 1
        continue
      }
      if (parsed.verdict === 'merge-into') {
        const targetId = parsed.proposed?.targetId
        const target = targetId ? store.getUnit(targetId) : null
        if (!target) {
          recordReviewFailure(store, unit.id, 'invalid-verdict/merge-target-not-found', at)
          result.failed += 1
          continue
        }
        if (target.status !== 'active') {
          recordReviewFailure(store, unit.id, 'invalid-verdict/merge-target-inactive', at)
          result.failed += 1
          continue
        }
        if (target.track !== unit.track || target.scope !== unit.scope) {
          recordReviewFailure(store, unit.id, 'invalid-verdict/merge-target-cross-scope', at)
          result.failed += 1
          continue
        }
      }
      if (parsed.verdict === 'keep') {
        finishReview(store, unit.id, { hash, verdict: 'keep', suggestionId: null, now: at, staleDays })
        result.kept += 1
        continue
      }
      const suggestionId = deriveEntryId('review', unit.id, hash, parsed.verdict)
      const warnings = warningsForParsed(parsed)
      // M1：先落建议、再 finishReview，且两者同一事务——建议插入抛错时不得写
      // reviewed_hash / dirty_at / next_due_at（回滚后由外层 catch 只 recordReviewFailure）
      let inserted = false
      store.db.exec('BEGIN')
      try {
        const outcome = insertReviewSuggestion({ store, id: suggestionId, unit, parsed, now: at, warnings })
        inserted = Boolean(outcome?.created)
        finishReview(store, unit.id, { hash, verdict: parsed.verdict, suggestionId, now: at, staleDays })
        store.db.exec('COMMIT')
      } catch (error) {
        try {
          store.db.exec('ROLLBACK')
        } catch {
          /* 已回滚 */
        }
        throw error
      }
      if (inserted) result.suggested += 1
    } catch (error) {
      try {
        recordReviewFailure(store, unit.id, error?.message ?? String(error), at)
      } catch {
        /* 个别记录失败不阻断整轮 */
      }
      result.failed += 1
    }
  }
  return result
}

// --- 批准：校验与安全扫描 ----------------------------------------------------

function scanNewText({ content, notWhen = null }) {
  const text = notWhen ? `${content}\n${notWhen}` : content
  const secrets = scanSecrets(text)
  if (!secrets.clean) return { ok: false, message: `命中敏感信息（${secrets.hits.map((h) => h.name).join(', ')}），已拒绝` }
  const injection = scanInjection(text)
  const high = injection.hits.filter((h) => h.severity === 'high')
  if (high.length > 0) return { ok: false, message: `命中提示注入模式（${high.map((h) => h.name).join(', ')}），已拒绝写入` }
  // m4：medium/low 级命中不阻断，但作为 warnings 回带给复核者
  const warnings = injection.hits
    .filter((h) => h.severity !== 'high')
    .map((h) => ({ name: h.name, severity: h.severity }))
  return { ok: true, warnings }
}

function markSuggestionApproved(store, id, at, decidedBy) {
  store.db.prepare("UPDATE suggestions SET status = 'approved', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").run(at, decidedBy, id)
}

const VALID_TRACKS = new Set(['user', 'memory', 'key', 'project', 'daily'])
function validTrack(track) {
  return typeof track === 'string' && VALID_TRACKS.has(track)
}
function validScope(scope) {
  if (typeof scope !== 'string' || !scope) return false
  if (scope === 'global') return true
  return /^project:[A-Za-z0-9_.@-]{1,160}$/.test(scope)
}

/**
 * m7：把 units 变更与 suggestion 状态置 approved 包进同一事务。
 * store.updateUnit 自带 BEGIN/COMMIT（单条更新），不能嵌套 BEGIN；这里外层开 BEGIN IMMEDIATE，
 * 并把内层 updateUnit 的 BEGIN/COMMIT/ROLLBACK 翻译成 SAVEPOINT/RELEASE/ROLLBACK TO，
 * 使任一步失败都整体回滚、建议保持 pending。
 */
function runAtomically(store, fn) {
  const db = store.db
  let began = false
  try {
    db.exec('BEGIN IMMEDIATE')
    began = true
  } catch {
    began = false
  }
  let depth = 0
  let txStore = store
  if (began) {
    const shim = new Proxy(db, {
      get(target, prop) {
        if (prop === 'exec') {
          return (sql) => {
            const head = String(sql ?? '').trim().split(/\s+/)[0]?.toUpperCase()
            if (head === 'BEGIN') {
              depth += 1
              target.exec(`SAVEPOINT rv_inner_${depth}`)
              return
            }
            if (head === 'COMMIT' && depth > 0) {
              const name = `rv_inner_${depth}`
              depth -= 1
              target.exec(`RELEASE ${name}`)
              return
            }
            if (head === 'ROLLBACK' && depth > 0) {
              const name = `rv_inner_${depth}`
              depth -= 1
              target.exec(`ROLLBACK TO ${name}`)
              target.exec(`RELEASE ${name}`)
              return
            }
            target.exec(sql)
          }
        }
        const value = target[prop]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    txStore = Object.create(store)
    txStore.db = shim
  }
  try {
    const result = fn(txStore)
    if (began) db.exec('COMMIT')
    return result
  } catch (error) {
    if (began) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* 已回滚 */
      }
    }
    throw error
  }
}

function payloadWarnings(payload) {
  return Array.isArray(payload?.warnings) ? payload.warnings : []
}

/** B1：源条落在 global 的 user/memory 时，改写/拆分的新文本不得含来源项目路径。 */
function checkTextPortability({ store, source, content, notWhen = null }) {
  return checkPortability({
    store,
    texts: { content, summary: null, title: null, notWhen },
    sourceScope: source?.scope ?? null,
    sourceCwd: parseMeta(source?.meta).cwd ?? null,
    targetTrack: source?.track ?? null,
    targetScope: source?.scope ?? null,
  })
}

/**
 * 批准一条 memory-review 建议并应用（按 PLAN §3.3 批准应用表）。
 * 前置：存在、kind='memory-review'、status='pending'、payload 合法、源条 version/hash 与
 * payload 一致（否则拒绝且保持 pending）；所有新正文/notWhen 过 secret/high injection/长度校验；
 * 写成功之后才把建议置 approved。任何失败都返回 `{ok:false, message}`，不抛、不改 units。
 */
export function approveReviewSuggestion({ store, id, overrides = {}, decidedBy = 'user', now = Date.now() } = {}) {
  const at = normNow(now)
  const actor = typeof decidedBy === 'string' && decidedBy.trim() ? decidedBy.trim() : 'user'
  if (!store?.db) return { ok: false, message: '存储不可用' }
  const row = store.db.prepare('SELECT * FROM suggestions WHERE id = ?').get(id)
  if (!row) return { ok: false, message: `未找到建议 ${id}` }
  if (row.kind !== 'memory-review') return { ok: false, message: `建议 ${id} 不是 memory-review 类型（实际：${row.kind}）` }
  if (row.status !== 'pending') return { ok: false, message: `建议 ${id} 状态为 ${row.status}，无需处理` }
  const payload = parseJsonObject(row.payload)
  if (!payload) return { ok: false, message: `建议 ${id} 的 payload 无法解析` }
  const verdict = payload.verdict
  if (typeof verdict !== 'string' || !REVIEW_VERDICTS.includes(verdict)) return { ok: false, message: `建议 ${id} 的判词非法` }
  const sourceId = typeof payload.unitId === 'string' ? payload.unitId : typeof payload.sourceId === 'string' ? payload.sourceId : ''
  if (!sourceId) return { ok: false, message: `建议 ${id} 缺少源条 id` }
  const source = store.getUnit(sourceId)
  if (!source) return { ok: false, message: `源条 ${sourceId} 不存在` }
  if (Number(source.version) !== Number(payload.baseVersion) || source.content_hash !== payload.baseHash) {
    return { ok: false, message: '源条已变化，请重新评审' }
  }
  const proposed = isPlainObject(payload.proposed) ? payload.proposed : {}
  const overrideObj = isPlainObject(overrides) ? overrides : {}
  const approve = (target = store) => markSuggestionApproved(target, id, at, actor)
  const baseWarnings = payloadWarnings(payload)
  const needsActive = verdict !== 'keep' && verdict !== 'export-suggestion'
  if (needsActive && source.status !== 'active') return { ok: false, message: `源条 ${sourceId} 状态为 ${source.status}，无法应用评审建议` }

  // keep / export-suggestion 不改 units
  if (verdict === 'keep') {
    approve()
    return { ok: true, id, verdict: 'keep', unitId: sourceId, applied: false, warnings: baseWarnings }
  }

  if (verdict === 'export-suggestion') {
    const raw = overrideObj.content !== undefined ? overrideObj.content : proposed.content
    const content = typeof raw === 'string' ? raw.trim() : ''
    if (content.length < 1 || content.length > 4000) return { ok: false, message: '导出正文长度不合法（1..4000 字）' }
    const safety = scanNewText({ content, notWhen: null })
    if (!safety.ok) return { ok: false, message: safety.message }
    approve()
    return { ok: true, id, verdict, unitId: sourceId, exported: true, content, warnings: safety.warnings }
  }

  if (verdict === 'rewrite') {
    const raw = overrideObj.content !== undefined ? overrideObj.content : proposed.content
    const content = typeof raw === 'string' ? raw.trim() : ''
    if (content.length < 4 || content.length > 2000) return { ok: false, message: '改写正文长度不合法（4..2000 字）' }
    let notWhen
    if (Object.prototype.hasOwnProperty.call(overrideObj, 'notWhen')) notWhen = overrideObj.notWhen
    else if (Object.prototype.hasOwnProperty.call(proposed, 'notWhen')) notWhen = proposed.notWhen
    if (notWhen !== undefined) {
      const checked = validateNotWhen(notWhen)
      if (!checked || checked.ok !== true) return { ok: false, message: checked?.message ?? '不适用条件不合法' }
      notWhen = checked.value
    }
    const safety = scanNewText({ content, notWhen: typeof notWhen === 'string' ? notWhen : null })
    if (!safety.ok) return { ok: false, message: safety.message }
    // B1：源条落在 global user/memory 时，改写后的正文/notWhen 不得含来源项目路径
    const portability = checkTextPortability({
      store,
      source,
      content,
      notWhen: typeof notWhen === 'string' ? notWhen : null,
    })
    if (portability && portability.ok === false) {
      return {
        ok: false,
        message: portability.reason ?? '含来源项目路径，不可跨项目提级',
        hits: portability.hits ?? [],
        verdict,
        warnings: safety.warnings,
      }
    }
    let updated
    try {
      updated = runAtomically(store, (tx) => {
        // M5：正文改写后清除旧的 meta.restoreOverride（与 mem_update/API/CLI 编辑一致）
        const metaObj = parseMeta(source.meta)
        let nextMeta
        if (Object.prototype.hasOwnProperty.call(metaObj, 'restoreOverride')) {
          const copy = { ...metaObj }
          delete copy.restoreOverride
          nextMeta = copy
        }
        const res = tx.updateUnit(sourceId, {
          content,
          ...(notWhen !== undefined ? { notWhen } : {}),
          ...(nextMeta !== undefined ? { meta: nextMeta } : {}),
          reason: 'review:rewrite',
          editedBy: `review:${actor}`,
        })
        if (!res || res.ok === false) throw new Error(res?.message ?? '改写落库失败')
        markReviewDirty(tx, [sourceId], 'applied', at)
        approve(tx)
        return res
      })
    } catch (error) {
      return { ok: false, message: error?.message ?? '改写落库失败', verdict, warnings: safety.warnings }
    }
    return {
      ok: true,
      id,
      verdict,
      unitId: sourceId,
      version: updated.version,
      content,
      ...(notWhen !== undefined ? { notWhen } : {}),
      warnings: safety.warnings,
    }
  }

  if (verdict === 'archive-suggest') {
    let archived
    try {
      archived = runAtomically(store, (tx) => {
        const res = archiveUnit({ store: tx, id: sourceId, reason: 'review:archive', source: 'review', noticeReason: '已归档（评审建议）' })
        if (!res || res.ok === false) throw new Error(res?.message ?? '归档失败')
        approve(tx)
        return res
      })
    } catch (error) {
      return { ok: false, message: error?.message ?? '归档失败', verdict }
    }
    return {
      ok: true,
      id,
      verdict,
      unitId: sourceId,
      status: 'archived',
      changed: archived.changed ?? true,
      warnings: baseWarnings,
    }
  }

  if (verdict === 'merge-into') {
    const targetId = typeof proposed.targetId === 'string' ? proposed.targetId.trim() : ''
    if (!targetId) return { ok: false, message: '建议缺少合并目标 targetId' }
    if (targetId === sourceId) return { ok: false, message: '合并目标不能是源条自身' }
    const target = store.getUnit(targetId)
    if (!target) return { ok: false, message: `合并目标 ${targetId} 不存在` }
    if (target.status !== 'active') return { ok: false, message: `合并目标 ${targetId} 状态为 ${target.status}，无法合并` }
    if (target.track !== source.track || target.scope !== source.scope) return { ok: false, message: '合并目标必须与源条同轨同域' }
    // m9：统一走 lifecycle 的 supersedeUnit（status='superseded' + superseded_by + supersedes 边 + 过时通告）
    let merged
    try {
      merged = runAtomically(store, (tx) => {
        const res = supersedeUnit({
          store: tx,
          id: sourceId,
          by: targetId,
          reason: 'review:merge-into',
          noticeReason: '已被新版本取代',
          now: at,
        })
        if (!res || res.ok === false) throw new Error(res?.message ?? '合并落库失败')
        approve(tx)
        return res
      })
    } catch (error) {
      return { ok: false, message: error?.message ?? '合并落库失败', verdict }
    }
    const after = store.getUnit(sourceId)
    return {
      ok: true,
      id,
      verdict,
      unitId: sourceId,
      targetId,
      status: 'superseded',
      supersededBy: merged.supersededBy ?? targetId,
      version: after?.version ?? source.version,
      warnings: baseWarnings,
    }
  }

  if (verdict === 'split') {
    const rawItems = Array.isArray(proposed.items) ? proposed.items : []
    if (rawItems.length < 2 || rawItems.length > 5) return { ok: false, message: '拆分条目数必须为 2..5' }
    const items = []
    let warnings = []
    const sourceMeta = parseMeta(source.meta)
    for (const rawItem of rawItems) {
      if (!isPlainObject(rawItem)) return { ok: false, message: '拆分条目格式不合法' }
      const content = typeof rawItem.content === 'string' ? rawItem.content.trim() : ''
      if (content.length < 4 || content.length > 2000) return { ok: false, message: '拆分条目正文长度不合法（4..2000 字）' }
      let kind = source.kind ?? 'fact'
      if (rawItem.kind !== undefined && rawItem.kind !== null) {
        if (typeof rawItem.kind !== 'string' || !ITEM_KINDS.has(rawItem.kind)) return { ok: false, message: '拆分条目 kind 不合法' }
        kind = rawItem.kind
      }
      const safety = scanNewText({ content, notWhen: null })
      if (!safety.ok) return { ok: false, message: safety.message }
      warnings = mergeWarnings(warnings, safety.warnings)
      // B1：新条目标落在 source 的 track/scope 时，每条都要过可移植性门禁
      const portability = checkPortability({
        store,
        texts: { content },
        sourceScope: source.scope,
        sourceCwd: sourceMeta.cwd ?? null,
        targetTrack: source.track,
        targetScope: source.scope,
      })
      if (portability && portability.ok === false) {
        return {
          ok: false,
          message: portability.reason ?? '含来源项目路径，不可跨项目提级',
          hits: portability.hits ?? [],
          verdict,
          warnings,
        }
      }
      items.push({ content, kind })
    }
    const newUnitIds = []
    let archived = null
    store.db.exec('BEGIN')
    try {
      for (const item of items) {
        const inserted = store.insertUnit({
          track: source.track,
          scope: source.scope,
          kind: item.kind,
          content: item.content,
          meta: { derivedFrom: [sourceId] },
          importance: source.importance ?? 0.5,
          origin: `suggestion:${id}`,
        })
        if (!inserted?.id) throw new Error('拆分条目落库失败')
        if (!newUnitIds.includes(inserted.id)) newUnitIds.push(inserted.id)
        store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'derivedFrom', 1)").run(inserted.id, sourceId)
      }
      archived = archiveUnit({ store, id: sourceId, reason: 'review:split', source: 'review', noticeReason: '已归档（评审建议）' })
      if (!archived || archived.ok === false) throw new Error(archived?.message ?? '归档源条失败')
      markSuggestionApproved(store, id, at, actor)
      store.db.exec('COMMIT')
    } catch (error) {
      try {
        store.db.exec('ROLLBACK')
      } catch {
        /* 已回滚 */
      }
      return { ok: false, message: error?.message ?? '拆分落库失败', verdict }
    }
    return { ok: true, id, verdict, unitId: sourceId, newUnitIds, status: 'archived', warnings }
  }

  if (verdict === 'promote-suggest') {
    const track = proposed.track
    if (track !== 'user' && track !== 'memory') return { ok: false, message: '提级轨道必须为 user 或 memory' }
    const scope = proposed.scope ?? 'global'
    if (scope !== 'global') return { ok: false, message: '提级目标作用域必须为 global' }
    const meta = parseMeta(source.meta)
    const portability = checkPortability({
      store,
      texts: {
        content: source.content,
        summary: meta.summary ?? null,
        title: meta.title ?? null,
        notWhen: source.not_when ?? null,
      },
      sourceScope: source.scope,
      sourceCwd: meta.cwd ?? null,
      targetTrack: track,
      targetScope: 'global',
    })
    if (portability && portability.ok === false) {
      return { ok: false, message: portability.reason ?? '含来源项目路径，不可跨项目提级', hits: portability.hits ?? [], verdict, warnings: baseWarnings }
    }
    let updated
    try {
      updated = runAtomically(store, (tx) => {
        const res = tx.updateUnit(sourceId, {
          track,
          scope: 'global',
          reason: 'review:promote',
          editedBy: `review:${actor}`,
        })
        if (!res || res.ok === false) throw new Error(res?.message ?? '提级落库失败')
        markReviewDirty(tx, [sourceId], 'applied', at)
        approve(tx)
        return res
      })
    } catch (error) {
      return { ok: false, message: error?.message ?? '提级落库失败', verdict }
    }
    return { ok: true, id, verdict, unitId: sourceId, track, scope: 'global', version: updated.version, warnings: baseWarnings }
  }

  return { ok: false, message: `未知判词：${verdict}` }
}

// --- 抽象建议（P2：建议制） --------------------------------------------------

function findExistingAbstractSuggestion(store, { groupKey, targetTrack, targetScope, sortedIds }) {
  try {
    const rows = store.db
      .prepare("SELECT id, payload FROM suggestions WHERE kind = 'memory-abstract' AND status IN ('pending', 'approved')")
      .all()
    for (const row of rows) {
      const p = parseJsonObject(row.payload)
      if (!p) continue
      if (typeof p.group === 'string' && p.group === groupKey) return row.id
      if (p.track === targetTrack && p.scope === targetScope) {
        const ids = Array.isArray(p.sourceIds)
          ? p.sourceIds.map(String).sort()
          : Array.isArray(p.sources)
            ? p.sources.map((s) => (typeof s === 'string' ? s : s?.id)).filter(Boolean).map(String).sort()
            : []
        if (ids.length === sortedIds.length && ids.every((v, i) => v === sortedIds[i])) return row.id
      }
    }
  } catch {
    /* 坏数据忽略 */
  }
  return null
}

function findExistingAbstractUnit(store, { groupKey, sortedIds }) {
  try {
    const rows = store.db.prepare("SELECT id, meta FROM units WHERE kind = 'abstract'").all()
    for (const row of rows) {
      const meta = parseMeta(row.meta)
      if (typeof meta.group === 'string' && meta.group === groupKey) return row.id
      const derived = Array.isArray(meta.derivedFrom) ? meta.derivedFrom.map(String).sort() : []
      if (derived.length === sortedIds.length && derived.every((v, i) => v === sortedIds[i])) return row.id
    }
  } catch {
    /* 坏数据忽略 */
  }
  return null
}

/**
 * 归一化抽象条目：content 4..4000；kind 闭集（非法回落 fact）；notWhen 可选（validateNotWhen）。
 * 返回 null 表示该条目不合法/应跳过。
 */
function normalizeAbstractItem(raw, fallbackKind = null) {
  if (!isPlainObject(raw)) return null
  const text = typeof raw.content === 'string' ? raw.content.trim() : ''
  if (text.length < 4 || text.length > 4000) return null
  let itemKind = raw.kind ?? fallbackKind ?? 'fact'
  if (typeof itemKind !== 'string' || !ITEM_KINDS.has(itemKind)) itemKind = 'fact'
  const item = { content: text, kind: itemKind }
  if (Object.prototype.hasOwnProperty.call(raw, 'notWhen') && raw.notWhen !== undefined) {
    const checked = validateNotWhen(raw.notWhen)
    if (!checked || checked.ok !== true) return null
    item.notWhen = checked.value
  }
  return item
}

/**
 * 创建 pending `memory-abstract` 建议（不改 units）。
 * M4：多条 items 合并成**一条**建议：payload.items=[{content,kind,notWhen?}] + payload.sources；
 * 批准时一次事务插入全部 abstract 并退役源条（兼容旧的单 content payload）。
 * 入参：
 *   - sources：unit 行或 id 字符串数组（内部回查当前 version/content_hash；缺失的跳过）
 *   - items：[{content, kind?, notWhen?}] 或 proposed.{content,items} 或 content 单个
 *   - track/scope 缺省由首个 source 推断；group 缺省为 `${track}|${scope}|${sortedSourceIds}`
 * 返回 `{ok:true, created, suggested, id, ids, suggestions}`；重复时 created=0、skipped='duplicate'。
 * M2：同 id 旧建议已被 rejected/archived → 原地复活为 pending（payload 更新、support 不累加）。
 */
export function createAbstractSuggestion({
  store,
  track = null,
  scope = null,
  group = null,
  sources = [],
  items = null,
  proposed = null,
  content = null,
  kind = null,
  now = Date.now(),
  sessionId = null,
} = {}) {
  if (!store?.db) return { ok: false, message: '存储不可用' }
  if (!Array.isArray(sources) || sources.length === 0) return { ok: false, message: '缺少来源条目' }
  const at = normNow(now)
  const resolved = []
  const seen = new Set()
  for (const raw of sources) {
    const sid = typeof raw === 'string' ? raw : isPlainObject(raw) ? (raw.id ?? raw.unitId ?? null) : null
    if (typeof sid !== 'string' || !sid || seen.has(sid)) continue
    const unit = store.getUnit(sid)
    if (!unit) continue
    seen.add(sid)
    resolved.push({ id: unit.id, version: Number(unit.version), hash: unit.content_hash, track: unit.track, scope: unit.scope })
  }
  if (resolved.length === 0) return { ok: false, message: '来源条目均不存在' }
  const targetTrack = track ?? resolved[0].track
  const targetScope = scope ?? resolved[0].scope
  let rawCandidates = []
  if (Array.isArray(items) && items.length > 0) {
    rawCandidates = items
  } else if (isPlainObject(proposed)) {
    if (Array.isArray(proposed.items) && proposed.items.length > 0) {
      rawCandidates = proposed.items
    } else {
      rawCandidates = [
        {
          content: proposed.content ?? content,
          kind: proposed.kind ?? kind ?? null,
          ...(proposed.notWhen !== undefined ? { notWhen: proposed.notWhen } : {}),
        },
      ]
    }
  } else if (typeof content === 'string') {
    rawCandidates = [{ content, kind: kind ?? null }]
  }
  if (rawCandidates.length === 0) return { ok: false, message: '缺少抽象内容' }
  const validItems = []
  for (const cand of rawCandidates) {
    const item = normalizeAbstractItem(cand, kind ?? null)
    if (item) validItems.push(item)
  }
  if (validItems.length === 0) {
    return { ok: true, created: 0, suggested: 0, id: null, ids: [], suggestions: [] }
  }
  const sortedIds = resolved.map((s) => s.id).sort()
  const groupKey = typeof group === 'string' && group.trim() ? group.trim() : `${targetTrack}|${targetScope}|${sortedIds.join(',')}`
  const existingSuggestion = findExistingAbstractSuggestion(store, { groupKey, targetTrack, targetScope, sortedIds })
  if (existingSuggestion) {
    return { ok: true, created: 0, suggested: 0, skipped: 'duplicate', id: existingSuggestion, ids: [], suggestions: [] }
  }
  const existingUnit = findExistingAbstractUnit(store, { groupKey, sortedIds })
  if (existingUnit) {
    return { ok: true, created: 0, suggested: 0, skipped: 'duplicate', id: null, ids: [], suggestions: [], abstractId: existingUnit }
  }
  const combinedText = validItems.map((i) => i.content).join('\n')
  const id = deriveEntryId('abstract', targetTrack, targetScope, sha1(combinedText))
  const warningParts = []
  for (const item of validItems) {
    warningParts.push(item.content)
    if (typeof item.notWhen === 'string') warningParts.push(item.notWhen)
  }
  const warnings = mergeWarnings(...warningParts.map((part) => collectInjectionWarnings(part)))
  const first = validItems[0]
  const payload = {
    // 兼容扁平字段：单 item 时 content 即该条正文；多 item 时为全部正文（换行连接）
    content: combinedText,
    track: targetTrack,
    scope: targetScope,
    kind: validItems.length === 1 ? first.kind : 'fact',
    verdict: 'abstract',
    proposed:
      validItems.length === 1
        ? { content: first.content, kind: first.kind, ...(first.notWhen !== undefined ? { notWhen: first.notWhen } : {}) }
        : { items: validItems.map((item) => ({ ...item })) },
    items: validItems.map((item) => ({ ...item })),
    sourceIds: resolved.map((s) => s.id),
    sources: resolved.map((s) => ({ id: s.id, version: s.version, hash: s.hash })),
    group: groupKey,
    origin: 'evolve:abstract',
    warnings,
  }
  const payloadText = JSON.stringify(payload)
  const existing = store.db.prepare('SELECT id, status FROM suggestions WHERE id = ?').get(id)
  if (existing && (existing.status === 'pending' || existing.status === 'approved')) {
    return { ok: true, created: 0, suggested: 0, skipped: 'duplicate', id: existing.id, ids: [], suggestions: [] }
  }
  if (existing) {
    // rejected / archived：原地复活为 pending（payload 更新、decided_at/by=NULL、created_at=now、
    // last_seen_at=now、support 不累加）
    store.db
      .prepare(
        `UPDATE suggestions
            SET status = 'pending', target = ?, payload = ?, session_id = ?,
                created_at = ?, decided_at = NULL, decided_by = NULL, last_seen_at = ?
          WHERE id = ?`,
      )
      .run(targetTrack, payloadText, sessionId ?? null, at, at, id)
    const revived = { id, content: combinedText, kind: payload.kind, items: validItems.map((item) => ({ ...item })), revived: true }
    return { ok: true, created: 1, suggested: 1, id, ids: [id], suggestions: [revived], revived: true }
  }
  store.db
    .prepare(
      `INSERT INTO suggestions (id, kind, target, payload, session_id, created_at, status, support, last_seen_at)
       VALUES (?, 'memory-abstract', ?, ?, ?, ?, 'pending', 1, ?)`,
    )
    .run(id, targetTrack, payloadText, sessionId ?? null, at, at)
  const created = { id, content: combinedText, kind: payload.kind, items: validItems.map((item) => ({ ...item })) }
  return { ok: true, created: 1, suggested: 1, id, ids: [id], suggestions: [created] }
}

/**
 * 批准一条 memory-abstract 建议：插入 abstract（meta.derivedFrom/sources/generatedBy）、
 * 给每个源条建 derivedFrom 边并 supersede（superseded_by=abstractId + supersedes 边 + outbox），
 * 最后置 suggestion approved。源条版本/hash/状态变化则拒绝且保持 pending；重复批准安全。
 * M4：支持 payload.items 多条目一次事务插入全部 abstract，并退役全部源条；
 * m6/B1：每个 source 必须带 version+hash；target track/scope 合法且与 sources 一致；
 * 目标落在 global user/memory 时过 checkPortability。
 */
export function approveAbstractSuggestion({ store, id, overrides = {}, decidedBy = 'user', now = Date.now() } = {}) {
  const at = normNow(now)
  const actor = typeof decidedBy === 'string' && decidedBy.trim() ? decidedBy.trim() : 'user'
  if (!store?.db) return { ok: false, message: '存储不可用' }
  const row = store.db.prepare('SELECT * FROM suggestions WHERE id = ?').get(id)
  if (!row) return { ok: false, message: `未找到建议 ${id}` }
  if (row.kind !== 'memory-abstract') return { ok: false, message: `建议 ${id} 不是 memory-abstract 类型（实际：${row.kind}）` }
  if (row.status !== 'pending') return { ok: false, message: `建议 ${id} 状态为 ${row.status}，无需处理` }
  const payload = parseJsonObject(row.payload)
  if (!payload) return { ok: false, message: `建议 ${id} 的 payload 无法解析` }
  const overrideObj = isPlainObject(overrides) ? overrides : {}
  const proposedObj = isPlainObject(payload.proposed) ? payload.proposed : {}

  // ---- sources：每个必须带 version+hash（缺失即拒绝） ----
  const rawSources = Array.isArray(payload.sources) ? payload.sources : []
  if (rawSources.length === 0) return { ok: false, message: '建议缺少来源条目' }
  const sources = []
  const dedup = new Set()
  for (const raw of rawSources) {
    if (!isPlainObject(raw)) return { ok: false, message: '来源条目缺少版本/哈希校验信息，请重新生成抽象' }
    const sid = typeof raw.id === 'string' ? raw.id : ''
    if (!sid) return { ok: false, message: '来源条目格式不合法' }
    if (raw.version === null || raw.version === undefined || !Number.isFinite(Number(raw.version)) || typeof raw.hash !== 'string' || !raw.hash) {
      return { ok: false, message: '来源条目缺少版本/哈希校验信息，请重新生成抽象' }
    }
    if (dedup.has(sid)) continue
    dedup.add(sid)
    const unit = store.getUnit(sid)
    if (!unit) return { ok: false, message: `源条 ${sid} 不存在，请重新生成抽象` }
    if (Number(unit.version) !== Number(raw.version)) return { ok: false, message: '源条已变化，请重新评审' }
    if (unit.content_hash !== raw.hash) return { ok: false, message: '源条已变化，请重新评审' }
    if (unit.status !== 'active') return { ok: false, message: `源条 ${sid} 已不是 active 状态，请重新评审` }
    sources.push(unit)
  }
  if (sources.length === 0) return { ok: false, message: '建议缺少来源条目' }
  const sourceIds = sources.map((u) => u.id)
  const sourceTrack = sources[0].track
  const sourceScope = sources[0].scope
  for (const unit of sources) {
    if (unit.track !== sourceTrack || unit.scope !== sourceScope) {
      return { ok: false, message: '来源条目必须同轨同域，请重新生成抽象' }
    }
  }
  // ---- target track/scope：合法且必须与 sources 一致 ----
  const track = typeof payload.track === 'string' && payload.track ? payload.track : sourceTrack
  const scope = typeof payload.scope === 'string' && payload.scope ? payload.scope : sourceScope
  if (!validTrack(track) || !validScope(scope)) return { ok: false, message: '抽象目标轨道/作用域不合法' }
  if (track !== sourceTrack || scope !== sourceScope) return { ok: false, message: '抽象目标轨道/作用域必须与来源条目一致' }

  // ---- items：新格式 payload.items（多条目）；兼容旧单 content payload ----
  const rawOverrideItems = Array.isArray(overrideObj.items) && overrideObj.items.length > 0 ? overrideObj.items : null
  const rawPayloadItems = Array.isArray(payload.items) && payload.items.length > 0 ? payload.items : null
  const rawItems = rawOverrideItems ?? rawPayloadItems
  const items = []
  let warnings = []
  if (rawItems) {
    if (rawItems.length > 50) return { ok: false, message: '抽象条目数过多' }
    for (const raw of rawItems) {
      if (!isPlainObject(raw)) return { ok: false, message: '抽象条目格式不合法' }
      let rawContent = raw.content
      if (rawItems.length === 1 && overrideObj.content !== undefined) rawContent = overrideObj.content
      const content = typeof rawContent === 'string' ? rawContent.trim() : ''
      if (content.length < 4 || content.length > 4000) return { ok: false, message: '抽象正文长度不合法（4..4000 字）' }
      let itemKind = raw.kind ?? payload.kind ?? 'fact'
      if (typeof itemKind !== 'string' || !ITEM_KINDS.has(itemKind)) return { ok: false, message: '抽象条目 kind 不合法' }
      let notWhen
      if (Object.prototype.hasOwnProperty.call(raw, 'notWhen')) {
        const checked = validateNotWhen(raw.notWhen)
        if (!checked || checked.ok !== true) return { ok: false, message: checked?.message ?? '不适用条件不合法' }
        notWhen = checked.value
      }
      const safety = scanNewText({ content, notWhen: typeof notWhen === 'string' ? notWhen : null })
      if (!safety.ok) return { ok: false, message: safety.message }
      warnings = mergeWarnings(warnings, safety.warnings)
      items.push({ content, kind: itemKind, ...(notWhen !== undefined ? { notWhen } : {}) })
    }
  } else {
    const content = String(overrideObj.content ?? proposedObj.content ?? payload.content ?? '').trim()
    if (content.length < 4 || content.length > 4000) return { ok: false, message: '抽象正文长度不合法（4..4000 字）' }
    let itemKind = payload.kind ?? proposedObj.kind ?? 'fact'
    if (typeof itemKind !== 'string' || !ITEM_KINDS.has(itemKind)) itemKind = 'fact'
    const safety = scanNewText({ content, notWhen: null })
    if (!safety.ok) return { ok: false, message: safety.message }
    warnings = mergeWarnings(warnings, safety.warnings)
    items.push({ content, kind: itemKind })
  }
  if (items.length === 0) return { ok: false, message: '建议缺少抽象内容' }

  // ---- B1：目标落在 global user/memory 时过可移植性门禁 ----
  const combinedContent = items.map((item) => item.content).join('\n')
  const combinedNotWhen =
    items
      .map((item) => (typeof item.notWhen === 'string' ? item.notWhen : ''))
      .filter(Boolean)
      .join('\n') || null
  const sourceMeta = parseMeta(sources[0].meta)
  const portability = checkPortability({
    store,
    texts: {
      content: combinedContent,
      summary: typeof payload.summary === 'string' ? payload.summary : typeof proposedObj.summary === 'string' ? proposedObj.summary : null,
      title: typeof payload.title === 'string' ? payload.title : typeof proposedObj.title === 'string' ? proposedObj.title : null,
      notWhen: combinedNotWhen,
    },
    sourceScope: sourceScope,
    sourceCwd: sourceMeta.cwd ?? payload.sourceCwd ?? payload.cwd ?? null,
    targetTrack: track,
    targetScope: scope,
  })
  if (portability && portability.ok === false) {
    return {
      ok: false,
      message: portability.reason ?? '含来源项目路径，不可跨项目提级',
      hits: portability.hits ?? [],
      verdict: 'abstract',
      warnings,
    }
  }

  // ---- 一次事务：插入全部 abstract + derivedFrom 边 + 退役全部源条 + 建议 approved ----
  const abstractIds = []
  store.db.exec('BEGIN')
  try {
    for (const item of items) {
      const meta = {
        derivedFrom: sourceIds,
        sources: sourceIds,
        group: payload.group ?? null,
        generatedBy: 'abstract',
        itemKind: item.kind,
      }
      const inserted = store.insertUnit({
        track,
        scope,
        kind: 'abstract',
        content: item.content,
        meta,
        notWhen: item.notWhen ?? null,
        importance: 0.5,
        origin: `suggestion:${id}`,
      })
      if (!inserted?.id) throw new Error('抽象条目落库失败')
      if (!abstractIds.includes(inserted.id)) abstractIds.push(inserted.id)
    }
    const primaryId = abstractIds[0]
    for (const abstractId of abstractIds) {
      for (const sid of sourceIds) {
        store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'derivedFrom', 1)").run(abstractId, sid)
      }
    }
    for (const sid of sourceIds) {
      const sup = supersedeUnit({ store, id: sid, by: primaryId, reason: 'abstract', noticeReason: '已被新版本取代', now: at })
      if (sup && sup.ok === false) {
        const current = store.getUnit(sid)
        if (!(current && current.status === 'superseded' && String(current.superseded_by) === primaryId)) {
          throw new Error(sup.message ?? `取代源条 ${sid} 失败`)
        }
      }
      try {
        enqueue(store, { unitId: sid, reason: '已被新版本取代' })
      } catch {
        /* 过时通告失败隔离（supersedeUnit 内部已入队，去重无害） */
      }
    }
    store.db.prepare("UPDATE suggestions SET status = 'approved', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").run(at, actor, id)
    store.db.exec('COMMIT')
  } catch (error) {
    try {
      store.db.exec('ROLLBACK')
    } catch {
      /* 已回滚 */
    }
    return { ok: false, message: error?.message ?? '抽象批准失败', verdict: 'abstract', warnings }
  }
  return {
    ok: true,
    id,
    verdict: 'abstract',
    abstractId: abstractIds[0] ?? null,
    abstractIds,
    newUnitIds: abstractIds,
    unitId: abstractIds[0] ?? null,
    items: items.length,
    content: combinedContent,
    sources: sourceIds,
    superseded: sourceIds.length,
    warnings,
  }
}
