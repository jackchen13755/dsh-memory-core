/**
 * token 成本账本（T3 · 最小版）。
 *
 * 命名澄清：`lib/tokens.js` 是 FTS **分词器**（中文 bigram），与记账无关，别拿它当账本。
 *
 * 记录什么：一次 LLM 调用一行
 *   `{ at, provider, model, layer, input_chars, output_tokens, reasoning_tokens }`
 * 取不到的字段写 **null**（不写 0）：`0` 与「没拿到」是两件事，`summary` 里分开计数（`unknown`），
 * 否则"这个月 0 token"分不清是省了钱还是根本没记上。
 *
 * 为什么用 meta KV：账本是本机、有界、只追加的旁路数据（上限 `COST_LEDGER_CAP` 行，超出丢最旧），
 * 与 `inject:count:<id>` 同类；建表要付迁移 + 同步 + 备份口径，而账本不该跟着记忆同步。
 *
 * 已知能力边界（写清，不装懂）：宿主 `llm.stream()` 的 usage 记录形状没有仓库内契约，
 * 所以 `output_tokens` / `reasoning_tokens` 只能**尽力取**（见 `lib/extract.js` 的 `pickUsage`），
 * 取不到就是 null。`input_chars` 是本插件自己能算的（发出请求的字符数），恒有值。
 */

export const COST_LEDGER_KEY = 'cost:ledger'
/** 上限即保留窗口：超出丢最旧的行（账本会无限长就没法整段读写）。 */
export const COST_LEDGER_CAP = 500

/**
 * 非负整数或 null。
 * **必须先挡掉 null/undefined/空串**：`Number(null) === 0`、`Number('') === 0`，
 * 直接用 Number 会把"没拿到"静默变成 0 —— 正好是账本最不该犯的错（0 与"没值"分不清）。
 */
function numOrNull(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && value.trim() === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.trunc(n)
}

/** 非空字符串（trim 后）或 null。 */
function strOrNull(value) {
  const s = typeof value === 'string' ? value.trim() : ''
  return s ? s.slice(0, 120) : null
}

/** 读账本（坏 JSON / 非数组 → 空数组，绝不抛错）。 */
export function readLedger(store) {
  if (!store || typeof store.getMeta !== 'function') return []
  try {
    const raw = store.getMeta(COST_LEDGER_KEY, '[]')
    const arr = JSON.parse(raw ?? '[]')
    return Array.isArray(arr) ? arr.filter((row) => row && typeof row === 'object' && Number.isFinite(Number(row.at))) : []
  } catch {
    return []
  }
}

/**
 * 记一笔。**永不抛错**：记账失败绝不能连累抽取本身。
 * @returns {{ ok: boolean, recorded: object|null, runs: number }}
 */
export function recordCost(store, entry = {}) {
  const row = {
    at: numOrNull(entry.at) ?? Date.now(),
    provider: strOrNull(entry.provider),
    model: strOrNull(entry.model),
    layer: strOrNull(entry.layer) ?? 'unknown',
    input_chars: numOrNull(entry.input_chars),
    output_tokens: numOrNull(entry.output_tokens),
    reasoning_tokens: numOrNull(entry.reasoning_tokens),
  }
  if (!store || typeof store.getMeta !== 'function' || typeof store.setMeta !== 'function') {
    return { ok: false, recorded: null, runs: 0 }
  }
  try {
    const rows = [...readLedger(store), row].slice(-COST_LEDGER_CAP)
    store.setMeta(COST_LEDGER_KEY, JSON.stringify(rows))
    return { ok: true, recorded: row, runs: rows.length }
  } catch {
    return { ok: false, recorded: null, runs: 0 }
  }
}

/** `since` 归一化：epoch ms / Date / 可解析字符串；不可解析 → null（= 不限时间）。 */
export function normalizeSince(since) {
  if (since === null || since === undefined || since === '') return null
  if (since instanceof Date) {
    const t = since.getTime()
    return Number.isFinite(t) ? t : null
  }
  if (typeof since === 'number') return Number.isFinite(since) ? Math.trunc(since) : null
  if (typeof since === 'string') {
    const text = since.trim()
    if (!text) return null
    if (/^\d+$/.test(text)) return Number(text)
    const t = Date.parse(text)
    return Number.isFinite(t) ? t : null
  }
  return null
}

/**
 * 汇总（供工具层读；本任务不改工具层，只导出函数 + 测）。
 *
 * @returns {{ since: number|null, runs: number, input_chars: number, output_tokens: number,
 *             reasoning_tokens: number, byLayer: object, unknown: object, first_at: number|null, last_at: number|null }}
 *   `unknown` 是**字段缺失**的行数（取不到 ≠ 0）：
 *   `{ output_tokens: n, reasoning_tokens: n, input_chars: n }`。
 */
export function summary(store, { since = null, layer = null } = {}) {
  const from = normalizeSince(since)
  const wantLayer = strOrNull(layer)
  const all = readLedger(store)
  const rows = all.filter((row) => (from == null || Number(row.at) >= from) && (!wantLayer || row.layer === wantLayer))
  const empty = {
    since: from,
    runs: 0,
    input_chars: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    byLayer: {},
    unknown: { output_tokens: 0, reasoning_tokens: 0, input_chars: 0 },
    first_at: null,
    last_at: null,
  }
  if (rows.length === 0) return empty
  // 浅拷贝空形态后按层累加；`unknown` 用新对象，别把共享引用改到 empty 上
  const out = { ...empty, runs: rows.length, byLayer: {}, unknown: { ...empty.unknown } }
  for (const row of rows) {
    const name = row.layer ?? 'unknown'
    const bucket = out.byLayer[name] ?? { runs: 0, input_chars: 0, output_tokens: 0, reasoning_tokens: 0 }
    bucket.runs += 1
    for (const key of ['input_chars', 'output_tokens', 'reasoning_tokens']) {
      const v = numOrNull(row[key])
      if (v === null) {
        out.unknown[key] += 1
        bucket[key] += 0
      } else {
        out[key] += v
        bucket[key] += v
      }
    }
    out.byLayer[name] = bucket
    out.first_at = out.first_at === null ? Number(row.at) : Math.min(out.first_at, Number(row.at))
    out.last_at = out.last_at === null ? Number(row.at) : Math.max(out.last_at, Number(row.at))
  }
  return out
}
