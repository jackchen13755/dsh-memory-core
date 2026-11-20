/**
 * 证据不灭 + 读时折价（M2，time-decay）：**证据量 n 永不删除，置信度只在读时按 stale 折价**。
 *
 * ── 两种「衰减」，语义相反，不要混 ──────────────────────────────────────────────
 *
 * ① 破坏式衰减（LEGACY，仍在 `lib/evolution.js` 里）
 *    `factor = 0.5 ** (days / decayHalfLifeDays)`（evolution.js:363，默认半衰期 30 天），
 *    每轮把 `units.importance` **写回库**，跌破 `archiveBelow` 就 `status='archived'`（只归档不删除）。
 *    它是**写时**的、**持久**的状态变更：一旦算过，历史就变了，且观测不到"当时有多确信"。
 *    → 本模块**不替换它、不修改它**（见下方 `LEGACY_BREAKING_DECAY`）。
 *
 * ② 读时折价（本模块）
 *    证据量 `n`（被取回/被证实的次数）是**单调只增、永不删除**的事实；
 *    `stale`（多少轮/多少天没有被重新确认）只影响**此刻**算出来的置信度。
 *    库里一个字节都不改 —— 所以同一份数据可以有不同的折价参数（不同 decay、不同解读），
 *    也不存在"衰减把证据算丢了"这回事：折价只改变排序，不改变事实。
 *
 * ── 公式 ─────────────────────────────────────────────────────────────────────
 *
 *   confOf(n)              = 0.5 + 0.5 · tanh(n / 2)          证据量 → 置信度 ∈ [0.5, 1)
 *   evaporate(decay, stale) = (1 − decay) ** stale             折价因子 ∈ (0, 1]
 *   confNow(n, stale, decay) = 0.5 + (confOf(n) − 0.5) · evaporate(decay, stale)
 *   nextStale(prevStale, changed) = changed ? 0 : prevStale + 1
 *
 * 读法（为什么长这样）：
 *   - `confOf` 以 0.5 为**中性基座**：n=0 时"没有任何证据"，不是"置信度为 0"，而是"不知道"。
 *     所以置信度恒在 [0.5, 1) 区间，`tanh` 让前几次证据增长最快、之后饱和（第 10 次≈1.0）。
 *   - `evaporate` 让证据的**效力**随 stale 指数衰到 0，而不是让证据**本身**消失：
 *     stale → ∞ 时 `confNow → 0.5`（回到"不知道"），**永远到不了 0** ——
 *     这正是"证据不灭"的数学表述：折价的上限是"中性"，不是"否定"。
 *   - `decay = 0` ⇒ `evaporate ≡ 1` ⇒ `confNow ≡ confOf(n)`：永不蒸发（恒等，见单测）。
 *   - `stale = 0` ⇒ `evaporate = 1` ⇒ `confNow = confOf(n)`：刚被确认过的证据不打折。
 *
 * 纯函数、无副作用、无 IO、不读时钟（`now` 一律由调用方给），便于单测与回放。
 */

/**
 * 破坏式衰减（LEGACY_BREAKING_DECAY）—— **另一种语义，不要改它**。
 *
 * 这不是一个开关，而是一份**事实声明**：外层 `lib/evolution.js` 的 `decay()` 仍在做写时归档，
 * 本模块刻意不接手它。理由：
 *   1. 它已经带着自己的实测历史（`decayAccessGrace`、`reviveAccessCounted` 等止血项都围绕着它），
 *      改语义会让那些判据失去意义；
 *   2. 归档**不改证据**：`status='archived'` 的行、`access_count`、`changes` 日志都还在，
 *      所以"证据不灭"在两条路径上都成立 —— 破坏式衰减破坏的是**可见性**，不是证据；
 *   3. 想让排序不再受归档影响，正确做法是**加读时折价**（本模块 + `recall.js` 接线），
 *      而不是把归档逻辑删掉。
 *
 * 参数值照抄 `lib/evolution.js` 的 `EVOLVE_DEFAULTS`（只用于对照展示，本模块不读它）；
 * 若那边改了默认值，这里**不需要**同步 —— 它不是配置，只是给人看的现状快照。
 */
export const LEGACY_BREAKING_DECAY = Object.freeze({
  module: 'lib/evolution.js',
  fn: 'decay',
  semantics: 'destructive',
  /** 写时持久衰减：importance *= 0.5 ** (days / halfLifeDays)，跌破阈值即 status='archived'。 */
  halfLifeDays: 30,
  graceDays: 30,
  archiveBelow: 0.15,
  /** 归档 ≠ 删除：只改 status，不 DELETE 任何行（与「证据不灭」不矛盾）。 */
  deletesEvidence: false,
  note: '不要为了接线读时折价而修改它：两者语义不同（写时持久 vs 读时瞬时），并存才对。',
})

const num = (x, fallback = 0) => (Number.isFinite(Number(x)) ? Number(x) : fallback)

/**
 * 证据量校验：`n` 必须是**有限非负数**。
 *
 * 选「抛 TypeError」而不是「返回哨兵」的理由（本模块的显式契约）：
 * 证据量是**调用方的事实输入**，非法值意味着上游算错了（NULL 穿透、字符串拼接、NaN 传播）。
 * 悄悄夹成 0 或 1 会把上游缺陷伪装成"这条记忆证据为零"，读时折价就会**静默地**给它降权 ——
 * 这类错误在真实库里极难回溯。抛错能让它在第一次出现时就暴露。
 * 热路径（`recall.js`）因此**先归一化再调用**（见 `lib/recall.js` 的 `decaySignalFor`）：
 * 库里的脏值在边界上被挡掉，纯函数本身保持严格。
 */
function assertCount(n, name = 'n') {
  // 严格：只接受**原始 number**。字符串 '5' / null / '' 一律拒绝 —— 它们经 Number() 变形后
  // 会变成合法计数（'5'→5、null→0、''→0），而"NULL 穿透成 0 证据"正是最该暴露的那类脏值。
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
    throw new TypeError(`${name} 必须是有限非负数（证据量/轮数），收到：${String(n)} (${typeof n})`)
  }
  return n
}

/** `stale`：负数当 0（时钟回拨/时区偏移造成的负天数不该变成"未来证据"），非有限数当 0。 */
function normStale(stale) {
  const v = num(stale, 0)
  return v > 0 ? v : 0
}

/**
 * `decay` 夹到 [0, 1]；非有限数视为 0（= 不折价：参数写坏时**保留证据效力**，而不是把记忆打成中性）。
 *
 * **导出**是为了让接线层（`lib/recall.js` 的 `decaySignalFor` / 命中归因）用同一条夹取规则：
 * 归因里写原始配置值（比如 `decay: 5`）而 factor 是按夹取后的 `1` 算出来的，
 * 那种"归因与实际计算不一致"的记录比没有归因更坏 —— 复核的人会按 5 复算，
 * 得到与线上完全不同的结果，然后去怀疑公式。
 */
export function clampDecay(decay) {
  const v = num(decay, 0)
  if (v <= 0) return 0
  if (v >= 1) return 1
  return v
}

/**
 * 证据量 → 置信度（不折价）：`0.5 + 0.5 · tanh(n / 2)`。
 * n=0 → 0.5（不知道）；n=2 → 0.5+0.5·tanh(1)=0.880797…；n→∞ → 1（但永不等于 1）。
 */
export function confOf(n) {
  const v = assertCount(n, 'n')
  return 0.5 + 0.5 * Math.tanh(v / 2)
}

/**
 * 折价因子：`(1 − decay) ** stale`。
 * stale=0 → 1（刚确认过，不打折）；stale→∞ → 0（效力耗尽，但只是"回中性"，见模块头）。
 * decay 被夹到 [0,1]：0 = 永不蒸发，1 = 一次 stale 就归零。
 */
export function evaporate(decay, stale) {
  const d = clampDecay(decay)
  const s = normStale(stale)
  if (d === 0) return 1
  return Math.pow(1 - d, s)
}

/**
 * 读时置信度：`0.5 + (confOf(n) − 0.5) · evaporate(decay, stale)`。
 *
 * 恒等式（单测逐条钉住）：
 *   - `confNow(n, s, 0) === confOf(n)`（decay=0 = 不过期，浮点精确）
 *   - 对所有 s：`0.5 ≤ confNow ≤ confOf(n) ≤ 1`
 *   - n 固定时 `confNow` 对 stale **单调不增**（趋近 0.5 而不到 0）
 */
export function confNow(n, stale, decay) {
  const base = confOf(n)
  return 0.5 + (base - 0.5) * evaporate(decay, stale)
}

/**
 * stale 状态机：`changed ? 0 : prevStale + 1`。
 *
 * 「轮」而不是「天」是推荐口径 —— 同一份数据在不同粒度的语料上轮次可比，
 * 而天数依赖调用频率（一天检索 100 次和一天检索 1 次不该等价）。
 * 负的 prevStale / 非法 prevStale 一律当 0 起算（时钟回拨不留负账）。
 *
 * ⚠️ **未接线**：本函数目前**没有生产调用点**（`lib/recall.js` 的 stale 还是「天数」推断口径，
 * 见 `decaySignalFor`）。保留它而不是删掉，是因为「换成轮次口径」是已写进报告的未做项，
 * 届时只需要补一个持久化落点来推进它，公式不必重写。**在接线之前，不要以为它在生效**
 * （不要在评审/文档里把它算作已实现能力）。
 */
export function nextStale(prevStale, changed) {
  if (changed) return 0
  const prev = Math.floor(normStale(prevStale))
  return prev + 1
}
