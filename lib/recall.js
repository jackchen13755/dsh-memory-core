/**
 * 召回引擎（设计 §6）：五通道并行 → RRF 融合 → 乘性加权 → 基线保底 → 证据判定 → 归因。
 *
 * 通道：
 *   C1 lexical     SQLite FTS5（bigram + 标识符），bm25 排序
 *   C2 sparse      JS BM25 + 元数据加权（实体归一化命中 / summary / 标签）
 *   C3 granularity 条目 / 当日 / 项目轨 / 抽象 四种粒度分别打分，熵路由分配权重
 *   C4 graph       M5 接入（当前显式声明 disabled，带原因）
 *   C5 temporal    查询里的时间表达 → 时间窗口，窗口内按 bm25 选 + 分桶取代表
 *
 * 三条设计硬约束（§2）：
 *   可降级 —— 任一通道异常/超时都跳过，其余照常融合；全失败返回空 + 原因
 *   不劣化 —— 最终 top-k 至少一半席位留给 C1+C2 的融合结果
 *   可归因 —— 每条命中都能说清"哪条通道、什么排名、为什么"
 *
 * 加权层（对标 hindsight Stage3，2026-10-14）只作用于**总榜排序**：
 * score' = rrf × recencyBoost × importanceBoost × usageBoost × proofBoost，
 * 每项 boost = 1 + α(signal − 0.5)。**保底席位仍按纯 RRF 的 C1+C2 排序取** ——
 * 次要信号不得盖过词面相关性（见 search() 里的 baseline / overall 两段）。
 *
 * M2 追加一个**可选**乘性因子 `decayFactor`（默认关闭，`decayConfidence: 0`）：
 * score' = rrf × boost × decayFactor，decayFactor = confNow(access_count, stale, decay)
 * = 0.5 + (confOf(n) − 0.5) × (1 − decay)**stale，公式与语义见 `lib/decay-evidence.js`。
 * 它是**读时**折价：不改 rrf、不改保底席位、不写库。
 */
import { ftsQuery, tokenize } from './tokens.js'
import { entityMatches, extractEntities, normalizeEntity } from './entities.js'
import { clampDecay, confNow } from './decay-evidence.js'

export const DEFAULT_CONFIG = {
  k: 8,
  baselineFloor: 0.5,
  budgetMs: 300,
  rrfK: 60,
  coldStartUnits: 50,
  perChannel: 50,
  maxCorpusDocs: 20000,
  entropyUniformRatio: 1.15,
  channels: {
    lexical: { enabled: true, weight: 1 },
    sparse: { enabled: true, weight: 1 },
    granularity: { enabled: true, weight: 0.8, router: 'entropy' },
    graph: { enabled: true, weight: 0.6, damping: 0.85, iterations: 12, seedCount: 8, minEdges: 20 },
    temporal: { enabled: true, weight: 1 },
  },
  /**
   * 乘性加权层（对标 hindsight Stage3）。四个信号各自出一个 boost，相乘后乘在 RRF 上：
   *
   *   boost = 1 + α × (signal − 0.5)        signal ∈ [0,1]，0.5 = 中性
   *
   * 乘性而非加性：次要信号只能**按比例**微调相关性排序，不允许盖过词面证据。
   * α 默认取 hindsight 的一组保守值（recency/importance 0.2、proof 0.1）；
   * usage（units.access_count，本机独有）与它们并列且同样可配。
   * enabled=false 或全部 α=0 时因子恒为 1 —— 与改造前逐位等价（见单测对照）。
   */
  boosts: {
    enabled: true,
    recencyAlpha: 0.2,
    importanceAlpha: 0.2,
    usageAlpha: 0.2,
    proofAlpha: 0.1,
    recencySpanDays: 365,
    usageReference: 1000, // usage 信号的饱和参考点（ln 归一化）
    /**
     * 排序策略（2026-10-30 实测修复后新增的显式契约，之前只活在注释里）：
     *   - `tieEpsilon`：rrf 相对差超过它 → 按 rrf 排（加权不参与）；只有近似平手才让加权决定先后。
     *   - `verbatim` / `verbatimMinChars`：查询串（NFKC+小写+空白折叠）逐字出现在正文里 → 置顶；
     *     查询短于 `verbatimMinChars` 不启用（防"一个字的查询把全库都算命中"）。
     */
    tieEpsilon: 0.05,
    verbatim: true,
    verbatimMinChars: 4,
    now: null, // 覆盖"当前时刻"（回放 / 单测确定性用）；null = Date.now()
  },
  /**
   * 读时折价（M2 · time-decay）：**可选，默认 0 = 关闭**。
   * 关闭时**评分与排序逐位等价**（`score` 仍是 `rrf × boost`、不进折价分支）；
   * 唯一形状差异：命中的返回对象新增 `decay` 归因字段，关闭时恒为 `null`。
   *
   * 语义（公式在 `lib/decay-evidence.js`，那里是纯函数，无 IO）：
   *   confNow(n, stale, decay) = 0.5 + (confOf(n) − 0.5) × (1 − decay) ** stale
   * 它只作用于**总榜排序的乘性因子**（`score = rrf × boost × decayFactor`），
   * **不改 rrf、不改保底席位、不写库**：证据量 n 永不删除，折价只影响"此刻排多前"。
   * 与 `lib/evolution.js` 的破坏式衰减是两种语义（写时归档 vs 读时折价），那个不动。
   *
   * 推理口径（本仓库没有"无变化轮数"字段，故为**推断值**，不是仓库事实）：
   *   n      = units.access_count
   *   stale  = floor((now − last_accessed ?? created_at) / 1 天)
   * 即"多少天没有被重新确认过"。缺点：依赖调用频率（一天检索 100 次与 1 次不等价），
   * 所以这是过渡口径；将来若有轮次计数应换掉（见报告「未做项」）。
   */
  decayConfidence: 0,
  /**
   * ── 基线已知回退清单（2026-10-14 · t21 备案，纯注释、零行为改动）──────────────
   *
   * 【口径】比较两棵树 / 两个 arm 时，「差异」必须同时报三档，否则口径自相矛盾：
   *   ① 命中标志（labels 期望的 id 是否落在 top-k）—— **只有它影响 eval 命中率**；
   *   ② 融合 top-k 的 id 集合；
   *   ③ 融合 top-k 的 id 序列（含顺序）。
   * ②③ 是排序层；「集合同、仅顺序不同」属 ③ 的差异，**不影响命中数**。
   *
   * 【实测（同一份快照字节、24 条标注查询；A=当前默认 / B=HEAD 纯树 / C=当前+boosts.enabled=false）】
   *   as-is 快照（1003 units / 188 archived）：A 4/24、B 3/24、C 3/24；
   *     A vs B：命中标志差 1（+1『抓内网的 wiki 页面该用哪个工具』）、集合不同 17、仅顺序 7；
   *     C vs B：三档全 0 —— 24/24 完全一致。
   *   archive-restored 快照（把 archived 全改 active，997 active）：A 19/24、B 20/24、C 20/24；
   *     A vs B：命中标志差 3（+1『多选标签的文案被截断还压到关闭图标上』；−2『github release
   *       的安装包下载不下来』(期望 ec841b56) 与『本地开发怎么跳过登录鉴权』）、集合不同 19、仅顺序 5；
   *     C vs B：三档全 0 —— 24/24 完全一致。
   *
   * 【差异源 = 本加权层（boosts）】两快照上 C（关掉加权）与 HEAD 逐条一致；逐通道隔离比对
   * lexical / sparse / granularity 的 id 序列、id 集合、分数**全为 0/24 差异**；granularity 的
   * 代码相对 HEAD 逐行未改，sparse 的唯一改动是实体块，而 extractEntities() 在这 24 条查询上
   * 恒为 []（0/24 非空）⇒ 该块不执行。所以 net −1（archive-restored 视图）与 net +1（as-is 视图）
   * 都记在本加权层名下，**不记在 sparse/granularity 名下**（那种归因与上述隔离实测矛盾）。
   * 行级根因（哪个 boost 把哪个 id 挤出 top-5）尚未归因，另派任务处理，此处不下结论。
   *
   * 【已知盲区：实体归一化在本标注集上不可测】extractEntities() 只认反引号/带分隔符的片段，
   * 而 24 条查询全是裸单词（s360 / H5 / antd / figma / wiki…）⇒ 抽取恒为 []（0/24），
   * 这批查询没走实体通道 —— **零敏感 ≠ 无收益**。能力级收益可在隔离用例上复核：全角折叠、
   * 反斜杠↔斜杠统一、空白折叠三处 HEAD 漏而 current 命中，且
   * normalizeEntity('@/components/FooterButton')
   *   === normalizeEntity('＠／ｃｏｍｐｏｎｅｎｔｓ／ｆｏｏｔｅｒｂｕｔｔｏｎ')。
   * ──────────────────────────────────────────────────────────────────────────────
   */
  evidence: {
    topRank: 3, // 通道前 N 名视为强证据
    bm25Ratio: 0.6, // 相对本查询最高分的比例
    requireTwoChannel: false,
  },
}

const BM25_K1 = 1.2
/**
 * 语料超限时**无条件保留**的最新写入比例（见 Corpus.build 的三层淘汰规则）：
 * 10% × 20000 = 最新 2000 条必进语料。它是"新记忆必进语料"的唯一硬保障 ——
 * 只要 rowid 落在最新这一小段里就不参与淘汰竞争。
 *
 * 刻意不做成用户配置项：它是一条**策略常量**而不是调参旋钮（调小就是把刚记下的东西
 * 交给淘汰赛去赌），而且 lib/index.js 的 CONFIG_SCHEMA 对未声明键只"保留 + warn"，
 * 加进去只会换来一条无谓告警。
 */
const NEWCOMER_RESERVE_RATIO = 0.1
const BM25_B = 0.75

function mergeConfig(config = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...config,
    channels: { ...DEFAULT_CONFIG.channels, ...(config.channels ?? {}) },
    boosts: { ...DEFAULT_CONFIG.boosts, ...(config.boosts ?? {}) },
    evidence: { ...DEFAULT_CONFIG.evidence, ...(config.evidence ?? {}) },
  }
}

const num = (x, fallback = 0) => (Number.isFinite(Number(x)) ? Number(x) : fallback)
const clampRange = (x, lo, hi) => Math.min(hi, Math.max(lo, x))

/**
 * 时间信号：基准时间取 occurred_at ?? created_at（事件时间优先，未知才回落写入时间）。
 * signal = clamp(1 − daysSince / recencySpanDays, 0.1, 1)；时间不可知时取最保守的 0.1。
 */
export function signalRecency(ts, now = Date.now(), spanDays = 365) {
  const t = Number(ts)
  const at = num(now, Date.now())
  if (!Number.isFinite(t) || t <= 0) return 0.1
  const span = num(spanDays, 365) > 0 ? num(spanDays, 365) : 365
  const days = Math.max(0, (at - t) / 86400000)
  return clampRange(1 - days / span, 0.1, 1)
}

/** 重要性信号：units.importance 本身已是 0..1、0.5 中性 —— 天然契合该公式。 */
export function signalImportance(importance) {
  const v = Number(importance)
  return Number.isFinite(v) ? clampRange(v, 0, 1) : 0.5
}

/**
 * 使用信号（对标 hindsight proof_count 的"证据强度"思路，本机独有）：
 * units.access_count = 该条被真实取回过的次数。ln 饱和，0 次即 0（无使用证据）。
 */
export function signalUsage(accessCount, reference = 1000) {
  const n = Number(accessCount)
  if (!Number.isFinite(n) || n <= 0) return 0
  const ref = num(reference, 1000) > 1 ? num(reference, 1000) : 1000
  return clampRange(Math.log1p(n) / Math.log1p(ref), 0, 1)
}

/**
 * 证据信号：仅 kind='abstract' 用 clamp(0.5 + ln(proofCount)/10, 0, 1)，
 * proofCount = edges 表里 kind='derivedFrom' 指向该条的入边数（lib/evolution.js 在写）。
 * 非 abstract 恒 0.5（中性）：普通条目没有"派生证据"这回事，不该被这个信号奖罚。
 * proofCount = 0 时 ln(0) = −∞ → clamp 到 0（未证实的抽象层条目排在后面）。
 */
export function signalProof(kind, proofCount) {
  if (kind !== 'abstract') return 0.5
  const n = Number(proofCount)
  const ln = Number.isFinite(n) && n > 0 ? Math.log(n) : Number.NEGATIVE_INFINITY
  return clampRange(0.5 + ln / 10, 0, 1)
}

/**
 * 读时折价信号（M2）：把一个语料条目折成 `{ factor, n, stale }`。
 *
 *   n     = units.access_count（被真实取回过的次数 = 证据量，单调只增，永不删除）
 *   stale = floor((now − (last_accessed ?? created_at)) / DAY)  ← **推断口径**
 *   factor = confNow(n, stale, decay) ∈ [0.5, 1]
 *
 * 「推断口径」的含义（别当成仓库事实）：本库没有"连续多少轮没有被重新确认"的字段，
 * 所以用**天数**近似 stale。误差来源明确：调用频率不同，天数的含义不同
 * （高频库里 30 天≈很多轮，低频库里 30 天≈很少轮）。真正修好要加轮次计数，属后续工作。
 *
 * 边界（与 `lib/decay-evidence.js` 的严格契约分工）：纯函数对非法 n **抛 TypeError**，
 * 而热路径不能因为库里一个脏值就整次检索失败 —— 所以在**这里**归一化：
 * 非法/负数 n 当 0（= 无证据，中性 0.5），时间不可知当 stale=0（= 刚确认过，不折价）。
 * `decay <= 0`（默认）直接返回中性 factor=1，不读时钟、不读语料 —— 评分与排序与接线前逐位等价
 * （返回对象多一个 `decay` 归因字段，恒 0，不参与计算）。
 */
export function decaySignalFor(doc, now = Date.now(), decay = 0, dayMs = 86400000) {
  const raw = Number(decay)
  if (!Number.isFinite(raw) || raw <= 0) return { factor: 1, n: 0, stale: 0, decay: 0 }
  // 夹取一次，**归因与计算共用同一个值**（见 clampDecay 的注释：归因写原始值 5、factor 按 1 算，
  // 复核的人会按 5 复算出完全不同的数，然后去怀疑公式）。
  const d = clampDecay(raw)
  // 条目缺失（语料里没有它）→ 不折价：**数据缺失不得等同于"证据为零"**，否则一次语料
  // 重建的时序问题就会静默地把命中打下榜。缺数据时保持中性是唯一安全的方向。
  if (!doc) return { factor: 1, n: 0, stale: 0, decay: d }
  const nRaw = Number(doc?.accessCount ?? 0)
  const n = Number.isFinite(nRaw) && nRaw > 0 ? nRaw : 0
  const lastRaw = Number(doc?.lastAccessed)
  const createdRaw = Number(doc?.createdAt)
  // 从未取回过（last_accessed 为空）→ 用写入时间当"最后一次确认"：写下它本身就是一次证据。
  const base = Number.isFinite(lastRaw) && lastRaw > 0 ? lastRaw : createdRaw
  const at = num(now, Date.now())
  const stale = Number.isFinite(base) && base > 0 ? Math.max(0, Math.floor((at - base) / dayMs)) : 0
  return { factor: clampRange(confNow(n, stale, d), 0, 1), n, stale, decay: d }
}

/** 构造一个合法日期的本地 0 点时间戳；月份/日越界（如 2026-13-45）返回 null。 */
function localYmd(y, mo, d) {
  if (!(y >= 1970 && y <= 9999) || mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const dt = new Date(y, mo - 1, d, 0, 0, 0, 0)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null
  return dt.getTime()
}

/** 本地日 0 点。 */
const startOfDay = (ts) => {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 按**日历日**加减（跨月/跨年/夏令时都正确，不用 86400000 硬加）。 */
const addDays = (ts, n) => {
  const d = new Date(ts)
  d.setDate(d.getDate() + n)
  return d.getTime()
}

const addMonths = (ts, n) => {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  d.setDate(1)
  d.setMonth(d.getMonth() + n)
  return d.getTime()
}

/** 周一为一周之始（中文语境）。 */
const startOfWeek = (ts) => {
  const base = startOfDay(ts)
  const dow = (new Date(base).getDay() + 6) % 7
  return addDays(base, -dow)
}

const startOfMonth = (ts) => addMonths(ts, 0)

const pad2 = (n) => String(n).padStart(2, '0')

/**
 * 解析 query 里的时间表达 → 半开区间 [from, to)（本地时区）。
 *
 * 认得的写法（按**特异性**从前到后匹配，先命中先返回）：
 *   YYYY-MM-DD / YYYY/M/D       → 那一天
 *   YYYY-MM（含 YYYY/MM）        → 那一月
 *   今天 / 昨天 / 前天            → 那一天
 *   最近N天 / 近N天 / N天内 / N天前 → N 天窗口 / N 天前那一天
 *   本周 / 上周、本月 / 上个月      → 周一为一周之始；自然月
 *   今年 / 去年                   → 自然年
 *
 * 解析不出返回 null —— 调用方按 channelGraph 的 skippedReason 风格跳过该通道，
 * **绝不猜**（猜错窗口比不召回更糟）。
 *
 * `now` 的缺省语义：**null / 缺省 / 非有限数一律回落 Date.now()**。
 * 不能写成 `num(now, Date.now())` —— `Number(null) === 0` 是有限数，会把"当前时刻"
 * 静默当成 1970-01-01（窗口整段落到 epoch 附近，时序通道永远返回空）。
 */
export function parseTimeWindow(query, { now = null } = {}) {
  const s = String(query ?? '')
  const at = now == null || !Number.isFinite(Number(now)) ? Date.now() : Number(now)

  // ① 显式日期：YYYY-MM-DD / YYYY/M/D
  const ymdMatch = s.match(/(?:^|[^\d])(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?![\d])/)
  if (ymdMatch) {
    const from = localYmd(Number(ymdMatch[1]), Number(ymdMatch[2]), Number(ymdMatch[3]))
    if (from !== null) {
      return { from, to: addDays(from, 1), label: `${ymdMatch[1]}-${pad2(Number(ymdMatch[2]))}-${pad2(Number(ymdMatch[3]))}`, kind: 'day' }
    }
  }

  // ② 显式年月：YYYY-MM（后面不能再跟 -DD，否则上面已返回）
  const ymMatch = s.match(/(?:^|[^\d])(\d{4})[-/](\d{1,2})(?![\d/-])/)
  if (ymMatch) {
    const from = localYmd(Number(ymMatch[1]), Number(ymMatch[2]), 1)
    if (from !== null) {
      return { from, to: addMonths(from, 1), label: `${ymMatch[1]}-${pad2(Number(ymMatch[2]))}`, kind: 'month' }
    }
  }

  // ③ 相对日
  const today = startOfDay(at)
  if (/今天|今日/.test(s)) return { from: today, to: addDays(today, 1), label: '今天', kind: 'day' }
  if (/昨天|昨日/.test(s)) return { from: addDays(today, -1), to: today, label: '昨天', kind: 'day' }
  if (/前天/.test(s)) return { from: addDays(today, -2), to: addDays(today, -1), label: '前天', kind: 'day' }

  // ④ N 天窗口 / N 天前（"最近3天""近 7 天""3天内""3天前"）
  const lastN = s.match(/(?:最近|近|过去)\s*(\d{1,4})\s*(?:天|日)/) ?? s.match(/(\d{1,4})\s*(?:天|日)内/)
  if (lastN) {
    const n = clampRange(Math.floor(Number(lastN[1])) || 1, 1, 3650)
    return { from: addDays(today, -(n - 1)), to: at + 1, label: `最近${n}天`, kind: 'range' }
  }
  const daysAgo = s.match(/(\d{1,4})\s*(?:天|日)前/)
  if (daysAgo) {
    const n = clampRange(Math.floor(Number(daysAgo[1])) || 0, 0, 36500)
    const from = addDays(today, -n)
    return { from, to: addDays(from, 1), label: `${n}天前`, kind: 'day' }
  }

  // ⑤ 周 / 月 / 年
  if (/本周|这周|这星期|本星期/.test(s)) {
    const from = startOfWeek(at)
    return { from, to: addDays(from, 7), label: '本周', kind: 'week' }
  }
  if (/上周|上个?星期/.test(s)) {
    const from = addDays(startOfWeek(at), -7)
    return { from, to: addDays(from, 7), label: '上周', kind: 'week' }
  }
  if (/本月|这个月|当月|本月份/.test(s)) {
    const from = startOfMonth(at)
    return { from, to: addMonths(from, 1), label: '本月', kind: 'month' }
  }
  if (/上月|上个月|上月份/.test(s)) {
    const from = addMonths(startOfMonth(at), -1)
    return { from, to: addMonths(from, 1), label: '上个月', kind: 'month' }
  }
  if (/今年|本年度|本年/.test(s)) {
    const from = localYmd(new Date(at).getFullYear(), 1, 1)
    return { from, to: localYmd(new Date(at).getFullYear() + 1, 1, 1), label: '今年', kind: 'year' }
  }
  if (/去年|上一年/.test(s)) {
    const from = localYmd(new Date(at).getFullYear() - 1, 1, 1)
    return { from, to: localYmd(new Date(at).getFullYear(), 1, 1), label: '去年', kind: 'year' }
  }

  return null
}

/**
 * 与 localYmd 同一套月份/日校验，但**不设 1970 下界**。
 * as_of 允许 1970 之前：语义是"那个时间点还没有任何记忆"，结果应为空而不是报错。
 */
function ymdLocal(y, mo, d) {
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) return null
  if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const dt = new Date(2000, 0, 1)
  dt.setFullYear(y, mo - 1, d)
  dt.setHours(0, 0, 0, 0)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null
  return dt.getTime()
}

/**
 * 解析 `as_of`（时间旅行）参数 → `{ at, note }`。**纯函数**，无 IO。
 *
 * `at === null` 的含义是**不做时间过滤**（维持现状），下面四条规则与工具 schema 里的
 * 参数描述必须字面一致，否则模型按描述传参、代码按另一套语义执行：
 *   ① `undefined` / `null` / 空串 → `at: null`（未指定）；
 *   ② 纯整数串 / 有限数 → epoch 毫秒（`'2026'` 就是 2026ms，不是年份 —— 不猜）；
 *   ③ `YYYY-MM-DD` / `YYYY/M/D` → 那一天的**结束时刻**（本地 23:59:59.999）。
 *      注意与 parseTimeWindow 的半开区间口径不同：那里问"这一天里发生的事"，
 *      这里问"这一天结束时成立什么"，所以取闭区间右端；
 *   ④ 其余可被 `Date.parse` 认出的串（完整 ISO）→ 原样转 ms；
 *   认不出一律 `at: null` + `note`：**猜错时间点比不过滤更坏**，所以绝不猜、也不抛。
 */
export function parseAsOf(value) {
  if (value === undefined || value === null) return { at: null, note: null }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { at: null, note: `as_of 不是有限数（${value}），按未指定处理` }
    return { at: Math.trunc(value), note: null }
  }
  const text = String(value).trim()
  if (!text) return { at: null, note: null }
  if (/^-?\d+$/.test(text)) {
    const n = Number(text)
    return Number.isFinite(n) ? { at: n, note: null } : { at: null, note: `as_of 数值非法（${text}），按未指定处理` }
  }
  const ymd = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/)
  if (ymd) {
    const start = ymdLocal(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]))
    if (start === null) return { at: null, note: `as_of 日期非法（${text}），按未指定处理` }
    return { at: addDays(start, 1) - 1, note: null }
  }
  const parsed = Date.parse(text)
  if (Number.isFinite(parsed)) return { at: parsed, note: null }
  return { at: null, note: `as_of 无法解析（${text}），按未指定处理` }
}

/** 内存语料索引：token 倒排 + 元数据 + 多粒度聚合。由 store 的版本戳惰性重建。 */
export class Corpus {
  /**
   * `includeExpired` / `asOf` 是**语料变体**，不是过滤参数：同一个库可以同时存在
   * 「当前 active」「含过期」「某时间点成立」三份语料。
   * 缓存键必须带上它们（见 `Recall.corpusKey`），否则一次 as_of 查询会污染默认语料，
   * 之后所有普通检索都静默返回过期集合 —— 比慢更坏，因为没有任何报错。
   */
  constructor(
    store,
    {
      maxDocs = DEFAULT_CONFIG.maxCorpusDocs,
      includeExpired = false,
      asOf = null,
      reserveRatio = NEWCOMER_RESERVE_RATIO,
    } = {},
  ) {
    this.store = store
    this.maxDocs = maxDocs
    this.includeExpired = includeExpired === true
    // 显式判 null/undefined：Number(null) === 0 是有限数，会把"未指定"静默当成 1970-01-01
    this.asOf = asOf === null || asOf === undefined ? null : Number.isFinite(Number(asOf)) ? Math.trunc(Number(asOf)) : null
    this.reserveRatio = num(reserveRatio, NEWCOMER_RESERVE_RATIO)
    this.stamp = null
    this.docs = new Map()
    this.df = new Map()
    this.avgLen = 1
    this.aggregates = { day: new Map(), trackScope: new Map() }
    this.truncated = false
  }

  /** 变体标识：进缓存键，也进版本戳（防同一实例被改成另一变体后沿用旧语料）。 */
  get variantKey() {
    return `${this.includeExpired ? 'all' : 'active'}|${this.asOf === null ? 'now' : this.asOf}`
  }

  ensure() {
    /**
     * 版本戳必须覆盖"语料内容会不会变"，而不只是"行数变没变"：
     * 演化（reinforce/decay/revive）与取回计数（tools.js）都直接 UPDATE
     * importance / access_count / status，**不 bump updated_at** —— 只看 t 会拿到陈旧语料，
     * 加权层就会按旧的 importance/access_count 打分。故加上 active 行数与两个分量和。
     *
     * **代价与节流（t6 备案，当前不实现节流）**：戳一变就 build() 全量重建语料。
     * mem_get 每次取回都 bump access_count（tools.js:159 只改 access_count / last_accessed，
     * 同样不 bump updated_at）→ 戳失效 → **每次取回都会触发一次全量重建**；
     * 真实库 998 条实测约 50ms/次（本机）。
     *
     * 何时该引入节流：单次重建成本 × 取回频率开始盖过检索预算（budgetMs 300ms 的同一数量级），
     * 即**条目量上万**或 mem_get 变成高频路径时。届时的做法（择一，别提前做）：
     *   ① 按行过期：只重建版本号变过的条目（需要 units 上有可比的 version/rowid 水位）；
     *   ② 把 access_count 从戳里摘出来做**增量累加**（重建时按 id 回读最新计数），
     *      让"取回"不再让整个语料失效 —— 但要注意权重信号会短暂陈旧，需接受这一点。
     */
    const row = this.store.db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(MAX(rowid), 0) AS m,
                COALESCE(MAX(updated_at), 0) AS t,
                COALESCE(SUM(access_count), 0) AS a,
                COALESCE(SUM(CAST(importance * 1000 AS INTEGER)), 0) AS i,
                COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS s,
                COALESCE(SUM(occurred_at), 0) AS o
           FROM units`,
      )
      .get()
    const proof = this.derivedFromTotal()
    /**
     * occurred_at **必须**进戳 —— 这条当初是"有条件的豁免"，条件现在已经不成立了：
     * 当初的理由是"本库不存在改某条事件时间的路径"，而 t12 给 `mem_update` 打通了改时间
     * （tools.js 的 `UPDATE units SET occurred_at`）、同步导入（sync.js）也会就地改它。
     * 其中 mem_update 会顺带 bump updated_at（戳跟着动，安全），但**同步导入不会**：远端行的
     * updated_at 常常不是本地的 MAX(updated_at)，戳不动 → 语料保留旧的 occurred_at →
     * recency 打分（doc.occurredAt）与时序通道的归窗（直接读 DB）用两个不同的值。
     * 所以这里按当初注释自己写下的规定，把发生时间之和并进戳。
     */
    /**
     * `metaEpoch` 必须进戳：rescan / unquarantine 只改 `units.meta`、不动 `updated_at`
     * （见 store.bumpMetaEpoch 的注释），没有它这类写入对运行中的进程不可见。
     */
    const metaEpoch = Number(this.store.getMeta('units:meta_epoch', '0')) || 0
    /**
     * as_of 变体的状态/内容投影直接读 `changes` 与 `unit_history`（见 build 的
     * statusAtMap / historyMap），这两张表变化时 units 行可能**一点不动**
     * （evolution 的 status 变更、updateUnit 的 history 追加都是这类），
     * 只看 units 的戳会沿用旧投影。只在显式用 as_of 时才付这两次 COUNT 的代价。
     */
    let temporalBits = ''
    if (this.asOf !== null) {
      const changes = Number(
        this.store.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM changes WHERE entity = 'unit'").get()?.m ?? 0,
      )
      const history = this.store.db
        .prepare('SELECT COUNT(*) AS n, COALESCE(MAX(edited_at), 0) AS m FROM unit_history')
        .get()
      temporalBits = `:${changes}:${history?.n ?? 0}:${history?.m ?? 0}`
    }
    const stamp = `${this.variantKey}:${row.n}:${row.m}:${row.t}:${row.a}:${row.i}:${row.s}:${row.o}:${proof}:${metaEpoch}${temporalBits}`

    if (stamp === this.stamp) return this
    this.stamp = stamp
    this.build()
    return this
  }

  /**
   * derivedFrom 入边总数：proof 信号的分母（写入即失效语料，见 ensure 的注释）。
   *
   * 取舍（t6 备案）：戳里只记**总数**，不记集合指纹 —— 依据是**边只增不减**
   * （evolution 只 INSERT OR REPLACE derivedFrom 边，全库无 DELETE/DROP edges 的路径；
   * 若将来出现删边，总数可能不变，此时戳就漏了，必须换成指纹）。
   * 计数**不过滤 status**：抽象条被归档后 proofCount 仍计入（保守方向 —— 归档条目本来
   * 也不在语料里，多算不会造成误召回）；反过来若要"只算 active 源的证据"就得 JOIN units，
   * 成本与语义都更重，当前不值得。
   */
  derivedFromTotal() {
    const row = this.store.db.prepare("SELECT COUNT(*) AS n FROM edges WHERE kind = 'derivedFrom'").get()
    return Number(row?.n ?? 0)
  }

  build() {
    this.docs.clear()
    this.df.clear()
    this.aggregates.day.clear()
    this.aggregates.trackScope.clear()
    const asOf = this.asOf
    /**
     * as_of 变体的**状态**过滤在 JS 里做（changes 表的时间点投影不在 SQL 里 join），
     * 所以 SQL 只按"那时是否已存在"限定，并且绝不能先 LIMIT：
     * 先截断会把"当时还 active、现在已归档"的行挤掉，语料就少了本该有的条目。
     */
    const where = []
    const args = []
    if (asOf !== null) {
      where.push('created_at <= ?')
      args.push(asOf)
    } else if (!this.includeExpired) {
      where.push("status = 'active'")
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    /**
     * 淘汰规则（T1 修复）。改造前是 `ORDER BY rowid LIMIT maxDocs` —— 升序取的是**最早**的
     * 两万条，超过上限之后新记忆永远进不了 C2/C3（BM25 语料），是静默的数据丢失：
     * 没有报错、没有告警，只是"昨天刚记的东西搜不到"。
     * 现在三层：
     *   ① rowid 落在最新 `reserve` 条里 → **无条件进**（"新记忆必进语料"由它兜底，
     *      哪怕它的 occurred_at 被回填成很久以前也一样）；
     *   ② 其余按 COALESCE(occurred_at, created_at) 倒序（与全文其他位置同一套时间口径）；
     *   ③ 同一时刻再按 pinned → importance 排，最后 rowid 兜底保证全序。
     * 被淘汰的是"最旧且不重要"的那一端，`truncated` 仍如实置位。
     */
    const reserve = Math.max(1, Math.floor(this.maxDocs * this.reserveRatio))
    const maxRow = this.store.db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS m FROM units ${whereSql}`).get(...args)
    const reserveGate = Number(maxRow?.m ?? 0) - reserve
    const rows = this.store.db
      .prepare(
        `SELECT rowid AS rid, id, track, scope, kind, day, meta, tokens, content, created_at, updated_at,
                origin, importance, access_count, last_accessed, pinned, occurred_at, status, superseded_by,
                not_when, corrects_id
           FROM units ${whereSql}
          ORDER BY (CASE WHEN rowid > ? THEN 1 ELSE 0 END) DESC,
                   COALESCE(occurred_at, created_at, 0) DESC,
                   (CASE WHEN pinned = 1 THEN 1 ELSE 0 END) DESC,
                   importance DESC,
                   rowid DESC
          ${asOf === null ? 'LIMIT ?' : ''}`,
      )
      .all(...args, reserveGate, ...(asOf === null ? [this.maxDocs + 1] : []))
    // 证据数（proof signal）：每条 abstract 被多少条 derivedFrom 边指向。
    // 同样**不过滤 status**（抽象条归档后仍计入；归档条目不在语料里，多算不会误召回），
    // 且依赖"边只增不减"——与 derivedFromTotal() 的取舍见该函数注释。
    const proofCounts = new Map()
    for (const r of this.store.db
      .prepare("SELECT to_id AS id, COUNT(*) AS n FROM edges WHERE kind = 'derivedFrom' GROUP BY to_id")
      .all()) {
      proofCounts.set(r.id, Number(r.n))
    }
    const statusAt = asOf === null ? null : this.statusAtMap(asOf)
    const history = asOf === null ? null : this.historyMap()
    const kept = []
    for (const row of rows) {
      const status = statusAt ? this.statusAtFor(statusAt, row, asOf) : (row.status ?? 'active')
      if (!this.includeExpired && status !== 'active') continue
      kept.push({ row, status })
      // 只多留一条就能判定 truncated —— as_of 变体的候选是全量取回的，不必都留在内存里
      if (kept.length > this.maxDocs) break
    }
    this.truncated = kept.length > this.maxDocs
    /**
     * 上面那段排序**只决定"谁留下"**；落进 `docs` 的顺序必须再按 rowid 升序还原。
     * 原因：`channelSparse` / `channelGranularity` 里都是 `sort((a,b) => b.score - a.score)`，
     * 分数相同的条目靠**插入顺序**破平（sort 稳定性）。语料顺序一变，平手的名次就跟着变，
     * 于是"超出上限前"的检索结果会与改造前不一致 —— 那是无谓的行为漂移，不是修复的一部分。
     * 两件事拆开：保留集合按"最新/最近/最重要"选，插入顺序仍按写入顺序。
     */
    const retained = kept.slice(0, this.maxDocs)
    retained.sort((a, b) => Number(a.row.rid) - Number(b.row.rid))
    let totalLen = 0
    for (const { row, status } of retained) {
      let meta = {}
      try {
        meta = row.meta ? JSON.parse(row.meta) : {}
      } catch {
        meta = {}
      }
      // 内容维度的时间旅行：as_of 早于最后一次编辑时要拿回**当时**的正文
      const content = history ? this.contentAtFor(history, row.id, asOf, row.content) : row.content
      const tokens = content === row.content && row.tokens ? row.tokens.split(' ').filter(Boolean) : tokenize(content)
      const tf = new Map()
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
      const doc = {
        id: row.id,
        track: row.track,
        scope: row.scope,
        kind: row.kind,
        day: row.day,
        createdAt: row.created_at,
        len: tokens.length,
        tf,
        content,
        ents: new Set((meta.ent ?? []).map((e) => String(e).toLowerCase())),
        /**
         * 归一化实体键，**在 rebuild 时算一次**（M2：C2 的实体匹配是
         * 「每文档 × 每查询实体」的嵌套循环，旧写法在最内层反复跑 normalizeEntity，
         * 实测把 channelSparse 拖到 +207%、整条 search +48%）。
         * 与 `ents` 并存：`ents` 仍是原始键（别处按原样比较用），这里只是给热路径用的缓存；
         * 空串会被滤掉（空键参与 includes 判定会把一切都匹配上）。
         */
        entsNorm: (meta.ent ?? []).map((e) => normalizeEntity(String(e))).filter(Boolean),
        aliases: (meta.alias ?? []).map((a) => String(a)),
        tags: (meta.tags ?? []).map((t) => String(t)),
        summary: meta.summary ?? '',
        // 加权层信号：事件时间优先，未知才回落写入时间
        occurredAt: row.occurred_at ?? null,
        // 记忆提纯（P0-P2）：不适用条件与「本条更正了哪条旧记忆」事实源（units.corrects_id）
        notWhen: row.not_when ?? null,
        correctsId: row.corrects_id ?? null,
        importance: Number(row.importance ?? 0.5),
        accessCount: Number(row.access_count ?? 0),
        lastAccessed: row.last_accessed ?? null,
        pinned: Number(row.pinned ?? 0),
        proofCount: proofCounts.get(row.id) ?? 0,
        /** 来源（prov 标记用，确定性事实：import / session:… / extract:… / evolve:… / tool …）。 */
        origin: row.origin ?? null,
        /**
         * 该条目在**本次语料时间点**上的状态（默认变体下恒为 'active'）。
         * `follow_supersede` 沿它 + `supersededBy` 前进，见 Recall.redirectSuperseded。
         */
        status,
        supersededBy: row.superseded_by ?? null,
        /** 被隔离（导入/同步补扫判 high）→ 不进自动注入，只能显式 mem_get/mem_search 取回（P0-2）。 */
        quarantined: meta.quarantined === true,
        /**
         * P1-3：β 信赖度。**只有"本机模型显式提交"的才是可显示的 β**：
         *   - `betaSource === 'model'`：由 `mem_update` 写入（内容之外的判断者给出），
         *   - 且条目未被标记 `untrusted`（扫描判 medium 的条目不该反过来自称可信）。
         * 同步/导入带进来的 `beta` 不满足这两个条件 ⇒ 这里返回 null（详情见 `lib/sync.js` 的 mergeScanMeta），
         * 否则"β 不能自证"这条设计就只是一句注释：任何能写 changes 日志的人都能给内容盖一个 β=10 的章。
         */
        beta:
          meta.betaSource === 'model' && meta.untrusted !== true && Number.isFinite(Number(meta.beta)) && meta.beta !== null
            ? Number(meta.beta)
            : null,
      }
      this.docs.set(doc.id, doc)
      totalLen += doc.len
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1)
      this.addToAggregate('day', doc.day, doc)
      this.addToAggregate('trackScope', `${doc.track}|${doc.scope}`, doc)
    }
    this.avgLen = this.docs.size > 0 ? totalLen / this.docs.size : 1
  }

  /**
   * 「某时间点该条的状态」（as_of 的状态维度）。数据源 `changes`（schema v1:126-134，带 `at` 列），
   * 写入口都在本仓库内：insertUnit / updateUnit 记 `op='upsert'` 带 status，lib/evolution.js:271/377/436
   * 记 `op='status'` 带 {status, superseded_by?, reason?}。
   * 只取 `at <= asOf` 的记录，**最后一条带 status 的胜出**（updateUnit 的 upsert payload 不含 status，
   * 不能拿它把状态重置掉）。
   */
  statusAtMap(asOf) {
    const byId = new Map()
    for (const row of this.store.db
      .prepare("SELECT entity_id, payload FROM changes WHERE entity = 'unit' AND at <= ? ORDER BY seq ASC")
      .all(asOf)) {
      let payload = null
      try {
        payload = JSON.parse(row.payload)
      } catch {
        payload = null
      }
      if (!payload || typeof payload.status !== 'string') continue
      byId.set(row.entity_id, payload.status)
    }
    return byId
  }

  /**
   * 没记日志的行按现值推断（三条，都是**保守**方向 —— 不把"可能过期"的条目当成过期）：
   *   ① 现值 active → 当时就是 active；
   *   ② 现值非 active 且 `updated_at <= asOf` → 变更确实发生在 asOf 之前，只是没写 changes；
   *   ③ 现值非 active 但 `updated_at > asOf` → 那是 asOf 之后才变的，当时还是 active。
   */
  statusAtFor(map, row, asOf) {
    if (map.has(row.id)) return map.get(row.id)
    if (row.status === 'active' || row.status == null) return 'active'
    const updated = Number(row.updated_at ?? 0)
    return updated > 0 && updated <= asOf ? row.status : 'active'
  }

  /**
   * `unit_history` 按 id/version 升序分组（as_of 的内容维度）。
   * **每行存的是被替换掉的旧版本**，`edited_at` 是替换发生的时刻（lib/store.js updateUnit）。
   * 所以"asOf 时的正文" = 最后一个 `edited_at <= asOf` 的下一版；没有（asOf 早于首次编辑）
   * 则取第一版。推导见 contentAtFor，0 次 / 1 次 / 多次编辑三个分支都有用例覆盖。
   */
  historyMap() {
    const map = new Map()
    for (const row of this.store.db.prepare('SELECT id, version, content, edited_at FROM unit_history ORDER BY id ASC, version ASC').all()) {
      let list = map.get(row.id)
      if (!list) {
        list = []
        map.set(row.id, list)
      }
      list.push(row)
    }
    return map
  }

  contentAtFor(map, id, asOf, currentContent) {
    const list = map.get(id)
    if (!list || list.length === 0) return currentContent
    let idx = -1
    for (let i = 0; i < list.length; i += 1) if (Number(list[i].edited_at ?? 0) <= asOf) idx = i
    if (idx < 0) return list[0].content
    return idx + 1 < list.length ? list[idx + 1].content : currentContent
  }

  addToAggregate(kind, key, doc) {
    if (!key) return
    const map = this.aggregates[kind]
    let agg = map.get(key)
    if (!agg) {
      agg = { key, tf: new Map(), len: 0, members: [] }
      map.set(key, agg)
    }
    for (const [t, n] of doc.tf) agg.tf.set(t, (agg.tf.get(t) ?? 0) + n)
    agg.len += doc.len
    agg.members.push(doc.id)
  }

  idf(token) {
    const n = this.docs.size
    const df = this.df.get(token) ?? 0
    return Math.log(1 + (n - df + 0.5) / (df + 0.5))
  }

  /** BM25：查询词条对某个 (tf, len) 打分。 */
  bm25(tf, len, terms) {
    let score = 0
    for (const term of terms) {
      const f = tf.get(term)
      if (!f) continue
      const norm = 1 - BM25_B + BM25_B * (len / this.avgLen)
      score += this.idf(term) * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * norm))
    }
    return score
  }
}

function minMaxNormalize(map) {
  let min = Infinity
  let max = -Infinity
  for (const v of map.values()) {
    if (v < min) min = v
    if (v > max) max = v
  }
  if (!Number.isFinite(min) || max - min < 1e-9) {
    const out = new Map()
    for (const k of map.keys()) out.set(k, 0)
    return out
  }
  const out = new Map()
  for (const [k, v] of map) out.set(k, (v - min) / (max - min))
  return out
}

function entropyOf(dist) {
  let h = 0
  let sum = 0
  for (const v of dist.values()) sum += v
  if (sum <= 0) return 0
  for (const v of dist.values()) {
    const p = v / sum
    if (p > 0) h -= p * Math.log(p)
  }
  return h
}

/**
 * 通道「跳过」是否属于**设计内行为**（P1-4 的判定核心，导出以便被测试与 CLI 共用）。
 *
 * 判据取**白名单**（只承认"这是正常的"），而不是黑名单（列举可疑原因）—— 因为"跳过原因"的
 * 文案会长（`时间窗口「昨天」内没有可用的查询词`），黑名单漏一条就会把正常行为误报成故障。
 * 反过来，任何没被白名单认出的跳过都会被打上可疑标记，方向是安全的那一侧。
 *
 * 真实教训：初版用黑名单（`/禁用|没有时间|未解析|时间表达/`），结果
 * ① `disabled`（用户主动关掉）没被匹配 → 报"考虑关掉省预算"（自相矛盾）；
 * ② `时间窗口「X」内无语义相关条目` 没被匹配 → 把设计内跳过报成故障。
 */
export function isDesignIntendedSkip(reason) {
  const text = String(reason ?? '')
  if (!text) return true
  return /禁用|关闭|disabled|off|没有时间|未解析|无时间|时间表达|超出范围|窗口内|没有可用|无语义相关|no window|not specified/i.test(text)
}

/**
 * 语料变体缓存的**保留上限**（F3）。
 *
 * 为什么必须有上界：`corpusFor()` 按 `includeExpired|asOf` 建整份 Corpus（含 tf / ents /
 * statusAtMap / historyMap），而 `as_of` 的取值空间是**每个不同时间戳各一份** ——
 * 面板拖时间轴、脚本遍历日期都会让缓存无界增长，且只在 `reconfigure()` 时才清。
 * 本批其它结构都带着明确上限（成本账本 500 / outbox 50 / bench turns 4096），这里同理。
 *
 * 取 8：一份 Corpus 可能就是 `maxCorpusDocs` 条（默认 2 万）的内存规模，8 份已经不小；
 * 而真实使用里同时活着的变体很少超过 3 个（默认 / 含过期 / 一个正在看的时间点）。
 * 淘汰按 LRU（`Map` 保序：命中挪到队尾，淘汰从队首取），**默认变体永不淘汰**。
 */
export const CORPUS_VARIANT_CAP = 8

export class Recall {
  constructor(store, config = {}) {
    this.store = store
    this.config = mergeConfig(config)
    /** 语料变体缓存：key = corpusKey()，value = Corpus。见 corpusFor。 */
    this.corpora = new Map()
    // 默认变体仍是 this.corpus：既有调用方（inject / writer / 测试）直接读它，契约不变
    this.corpus = this.corpusFor({})
  }

  reconfigure(config = {}) {
    this.config = mergeConfig({ ...this.config, ...config })
    // maxCorpusDocs 可能变 → 旧变体的 maxDocs 不再成立，整批丢弃重建
    this.corpora.clear()
    this.corpus = this.corpusFor({})
  }

  /**
   * 语料缓存键。`includeExpired` 与 `asOf` **必须**进键：语料整体按变体建，
   * 混用就是"as_of 查询把过期集合写进了默认语料"，之后普通检索静默返回过期条目 ——
   * 没有报错、没有降级标记，只有错结果。这是 T3 唯一的硬坑。
   */
  corpusKey({ includeExpired = false, asOf = null } = {}) {
    // 与 Corpus 构造函数同一套归一化：两处各写一份会让"键说 as_of=NaN、实例其实没过滤"这种
    // 静默错位成为可能（键与实例必须是同一份语义）
    const at = asOf === null || asOf === undefined || !Number.isFinite(Number(asOf)) ? null : Math.trunc(Number(asOf))
    return `${includeExpired === true ? 'all' : 'active'}|${at === null ? 'now' : at}`
  }

  corpusFor(opts = {}) {
    const key = this.corpusKey(opts)
    let corpus = this.corpora.get(key)
    if (corpus) {
      // LRU 访问序：命中即挪到队尾（`Map` 保序 → 队首就是最久未用的变体）
      this.corpora.delete(key)
      this.corpora.set(key, corpus)
      return corpus
    }
    corpus = new Corpus(this.store, {
      maxDocs: this.config.maxCorpusDocs,
      includeExpired: opts.includeExpired === true,
      asOf: opts.asOf ?? null,
    })
    this.corpora.set(key, corpus)
    this.evictCorpusVariants()
    return corpus
  }

  /**
   * 把变体缓存压回 `CORPUS_VARIANT_CAP` 以内（F3）。
   *
   * 两条边界写清：
   *   ① **默认变体（`corpusKey({})`）永不淘汰** —— `this.corpus` 被 inject / writer / 测试
   *      直接引用，它的引用与内容不能因为"查了几次 as_of"而消失；
   *   ② 被淘汰的只是**缓存条目**，调用方已经拿到手的 Corpus 实例仍然可用（它自包含），
   *      下次请求同一变体会重建一份 —— 正确性不受影响，代价是一次重建。
   * 淘汰顺序 = `corpora` 的插入序（命中时已挪到队尾），所以队首是"最久未用"。
   */
  evictCorpusVariants() {
    const keep = this.corpusKey({})
    while (this.corpora.size > CORPUS_VARIANT_CAP) {
      let victim = null
      for (const candidate of this.corpora.keys()) {
        if (candidate !== keep) {
          victim = candidate
          break
        }
      }
      // 只剩默认变体时停止（cap < 1 之类的坏配置也不至于把缓存清空）
      if (victim === null) return
      this.corpora.delete(victim)
    }
  }

  /**
   * 一次检索该用哪个语料变体（F6 修复的落点，`search()` 与 `diag()` 共用同一个判据）。
   *
   * `follow_supersede: true` 要把"已被取代"的命中改写成它的后继，可默认语料（active-only）
   * 里**根本没有 superseded 条目** —— 那些条目连 hits 都进不来，`redirectSuperseded()` 于是
   * 一次也不会被触发，参数与 `false` 逐字节等价（改造前就是这个状态：一个读起来能独立生效、
   * 实际必须配 `include_expired: true` 才有效的假开关）。
   *
   * 所以：`follow` 为 true 时**也让语料装进非 active 条目**（只为找到后继）。
   * 对外结果仍由调用方决定要不要看非 active —— `search()` 在 `follow && !expired` 时会把
   * 重定向后依然非 active 的命中滤掉（见那边的注释），于是"只 follow"的返回集合与
   * "只看 active"同语义，唯一的差别就是 superseded 被换成了它的后继。
   */
  corpusVariantFor({ includeExpired = false, followSupersede = false, asOf = null } = {}) {
    return this.corpusFor({ includeExpired: includeExpired === true || followSupersede === true, asOf })
  }

  scopeClause(scopes) {
    if (!scopes || scopes === 'all') return { sql: '', args: [] }
    const list = Array.isArray(scopes) ? scopes.filter(Boolean) : [scopes]
    if (list.length === 0) return { sql: '', args: [] }
    return { sql: ` AND u.scope IN (${list.map(() => '?').join(',')})`, args: list }
  }

  /** C1：FTS5 词法通道。 */
  channelLexical(query, { scopes, limit, corpus: corpusOpt = null }) {
    const match = ftsQuery(query)
    if (!match) return []
    /**
     * 这里**必须**按语料变体过滤（as_of / include_expired）：FTS 是 DB 直查，
     * 不认语料变体。改造后如果漏了这一步，`as_of` 早于某条创建时刻的查询仍会把它返回
     * （词法通道绕过时间旅行），而 `include_expired` 也拿不到归档条目的正文。
     * 同时去掉写死的 `u.status = 'active'`：成员资格由语料决定，不由 present 状态决定。
     *
     * 过取 4 倍再裁剪：变体可能把前若干名大批滤掉（例如 15000 条归档混在词法结果里），
     * 只取 limit 条会让通道"看起来没有命中"。
     */
    const corpus = (corpusOpt ?? this.corpusFor({})).ensure()
    const { sql, args } = this.scopeClause(scopes)
    const rows = this.store.db
      .prepare(
        `SELECT u.id, bm25(units_fts) AS score
           FROM units_fts JOIN units u ON u.rowid = units_fts.rowid
          WHERE units_fts MATCH ?${sql}
          ORDER BY score LIMIT ?`,
      )
      .all(match, ...args, Math.max(limit * 4, 200))
    return rows
      .filter((r) => corpus.docs.has(r.id))
      .slice(0, limit)
      .map((r, i) => ({ id: r.id, score: -Number(r.score), rank: i + 1 }))
  }

  /** C2：JS BM25 + 元数据加权（实体归一化命中 / 摘要 / 标签）。 */
  channelSparse(query, { scopes, limit, corpus: corpusOpt = null }) {
    // query 归一化：`diag()` 会在没有查询词时调用本通道，直接对它调 `query.includes(...)` 会崩
    // （实测：mem_diag 无参调用 → Cannot read properties of undefined (reading 'includes')）
    query = String(query ?? '')
    // 语料按变体取（active / 含过期 / 某时间点）：缺省回落默认变体
    const corpus = (corpusOpt ?? this.corpusFor({})).ensure()
    const terms = tokenize(query)
    /**
     * 实体匹配走 entities.js 的归一化键（大小写/空白/全角/分隔符差异不再漏配），
     * 加分数值语义不变：精确命中 +4、别名/部分包含 +1.5。
     *
     * 归一化只做**每查询一遍**（查询侧实体），文档侧用 build 时算好的 `doc.entsNorm`
     * 缓存 —— 旧写法在「每文档 × 每查询实体 × 每文档实体」三层里反复 normalizeEntity，
     * 是这条通道的主要开销（M2）。语义与 `entityMatches` 逐条对齐：
     *   ① 任一文档实体归一化后与查询实体**精确相等** → +4（哪怕先遇到的是包含关系）；
     *   ② 否则任一文档实体与查询实体**互相包含** → +1.5；
     *   ③ 空查询键 / 空文档键永不命中（避免空键把一切都匹配上）。
     */
    const queryEntities = extractEntities(query)
    const queryNorm = queryEntities.map((e) => normalizeEntity(e))
    const scopeSet = !scopes || scopes === 'all' ? null : new Set(Array.isArray(scopes) ? scopes : [scopes])
    const scored = []
    for (const doc of corpus.docs.values()) {
      if (scopeSet && !scopeSet.has(doc.scope)) continue
      let score = corpus.bm25(doc.tf, doc.len, terms)
      for (const q of queryNorm) {
        if (!q) continue
        let exact = false
        let partial = false
        for (const d of doc.entsNorm ?? []) {
          if (!d) continue
          if (d === q) {
            exact = true
            break
          }
          if (d.includes(q) || q.includes(d)) partial = true
        }
        if (exact) score += 4
        else if (partial) score += 1.5
      }
      if (doc.summary && terms.some((t) => doc.summary.includes(t))) score += 1.2
      for (const tag of doc.tags) if (query.includes(tag)) score += 1
      for (const alias of doc.aliases) if (alias && query.includes(alias)) score += 2
      if (score > 0) scored.push({ id: doc.id, score })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit).map((r, i) => ({ id: r.id, score: r.score, rank: i + 1 }))
  }

  /**
   * C5：时序通道（对标 hindsight temporal）。
   *
   * 先解析查询里的时间窗口（parseTimeWindow），拿不到窗口就跳过并给原因。
   * 窗口内**按语义相关性（bm25）选，而不是按新近度** —— 时间是过滤条件，不是排序依据；
   * 再**分时间桶轮转取代表**（桶内按 bm25 排，桶间轮转），避免结果全挤在窗口里最密的那一段。
   * 时间字段统一 COALESCE(occurred_at, created_at)：事件时间优先，未知才回落写入时间。
   * 窗口是**半开区间 [from, to)**（与 parseTimeWindow 的文档一致）：右端点专指"下一段起点"，
   * 因此「今天」不会把次日 00:00:00.000 整点的条目也算进来（相邻窗口不会各自多含一条）。
   *
   * 与 graph 一样只进总榜，不占基线保底席位（见 search 里的 addList 位置）。
   * 注意：窗口条件用了 COALESCE 因而**走不了索引**（逐行扫 units）—— 万级以内的记忆库
   * 开销可忽略，且外层仍有 budgetMs 守卫；真要上更大规模时再补 GENERATED COLUMN 索引。
   */
  channelTemporal(query, { scopes, limit, now = null, corpus: corpusOpt = null } = {}) {
    const cfg = this.config.boosts ?? {}
    // null / 缺省 / 非有限数 → 回落 boosts.now → 再回落 Date.now()。
    // 注意 Number(null) === 0 是有限数，写成 Number.isFinite(Number(now)) 会把"未指定 now"
    // 静默当成 epoch（窗口整体落到 1970），必须显式判 null。
    const atOpt = now ?? cfg.now
    const at = atOpt == null || !Number.isFinite(Number(atOpt)) ? Date.now() : Number(atOpt)
    const win = parseTimeWindow(query, { now: at })
    if (!win) return { list: [], reason: '未解析出时间窗口' }
    const terms = tokenize(query)
    if (terms.length === 0) return { list: [], reason: `时间窗口「${win.label}」内没有可用的查询词` }

    const corpus = (corpusOpt ?? this.corpusFor({})).ensure()
    const { sql, args } = this.scopeClause(scopes)
    /**
     * 这里**不再**写 `status = 'active'`：语料本身已经按变体（active / 含过期 / 某时间点）筛过，
     * 下面的 `corpus.docs.get(row.id)` 就是成员判据。写死 active 会让 include_expired / as_of
     * 变体里"当时 active 但现在归档"的条目在时序通道里凭空消失。
     */
    const rows = this.store.db
      .prepare(
        `SELECT id, COALESCE(occurred_at, created_at) AS ts
           FROM units u
          WHERE COALESCE(occurred_at, created_at) >= ? AND COALESCE(occurred_at, created_at) < ?${sql}`,
      )
      .all(win.from, win.to, ...args)

    const cand = []
    for (const row of rows) {
      const doc = corpus.docs.get(row.id)
      if (!doc) continue
      const s = corpus.bm25(doc.tf, doc.len, terms)
      if (s <= 0) continue
      cand.push({ id: row.id, score: s, ts: Number(row.ts) })
    }
    if (cand.length === 0) return { list: [], reason: `时间窗口「${win.label}」内无语义相关条目` }

    // 分桶：按窗口的日历跨度切桶（天窗口 1 桶，最多 8 桶）
    const spanDays = Math.max(1, (win.to - win.from) / 86400000)
    const bucketCount = Math.min(8, Math.max(1, Math.round(spanDays)))
    const bucketSize = (win.to - win.from) / bucketCount
    const buckets = new Map()
    for (const item of cand) {
      const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((item.ts - win.from) / bucketSize)))
      if (!buckets.has(idx)) buckets.set(idx, [])
      buckets.get(idx).push(item)
    }
    for (const list of buckets.values()) list.sort((a, b) => b.score - a.score)
    // 桶间轮转：每轮从每个（非空）桶取当前最优，直到装满 limit 或所有桶取空
    const order = [...buckets.values()].sort((a, b) => b[0].score - a[0].score)
    const picked = []
    for (let round = 0; picked.length < limit; round += 1) {
      let progressed = false
      for (const list of order) {
        if (round >= list.length) continue
        picked.push(list[round])
        progressed = true
        if (picked.length >= limit) break
      }
      if (!progressed) break
    }
    return {
      list: picked.map((r, i) => ({
        id: r.id,
        score: r.score,
        rank: i + 1,
        reason: `时间窗口 ${win.label}（分 ${order.length} 桶轮转取代表）`,
      })),
    }
  }

  /**
   * C4：关联图 + PPR（个性化 PageRank）。
   *
   * 种子来自已算好的词法/稀疏通道前若干名；沿 `edges`（coRetrieval 同批召回、
   * association 关联、derivedFrom 派生；contradicts 只作为弱负权重减分）游走。
   * 图的价值是"**词面没命中但与之强关联**"的条目：它的分数不来自查询词，
   * 而来自"被同一批取回过 / 被显式关联过"——这正是纯 BM25 补不上的那一类。
   *
   * 邻接表按 `store.stamp()` 缓存（写入即失效），避免每次检索都全表扫边。
   */
  graphIndex() {
    const stamp = this.store.stamp()
    if (this.graphCache && this.graphCache.stamp === stamp) return this.graphCache
    const adj = new Map()
    const push = (from, to, weight, kind) => {
      if (!adj.has(from)) adj.set(from, [])
      adj.get(from).push({ id: to, weight, kind })
    }
    const rows = this.store.db
      .prepare(
        `SELECT e.from_id, e.to_id, e.kind, e.weight
           FROM edges e
           JOIN units a ON a.id = e.from_id AND a.status = 'active'
           JOIN units b ON b.id = e.to_id AND b.status = 'active'`,
      )
      .all()
    for (const row of rows) {
      const w = row.kind === 'contradicts' ? -Math.abs(row.weight) * 0.3 : Math.abs(row.weight)
      // 无向游走：两个方向都能走（关联是双向的），权重按方向各存一份
      push(row.from_id, row.to_id, w, row.kind)
      push(row.to_id, row.from_id, w, row.kind)
    }
    this.graphCache = { stamp, adj, edges: rows.length }
    return this.graphCache
  }

  channelGraph(query, { scopes, limit, seeds = null, corpus: corpusOpt = null }) {
    const cfg = this.config.channels.graph
    const { adj, edges } = this.graphIndex()
    if (edges < (cfg.minEdges ?? 20)) return { list: [], reason: `关联边不足（${edges} < ${cfg.minEdges ?? 20}）` }
    const corpus = (corpusOpt ?? this.corpusFor({})).ensure()
    const seedList = (seeds ?? this.channelSparse(query, { scopes, limit: cfg.seedCount ?? 8, corpus })).slice(0, cfg.seedCount ?? 8)
    if (seedList.length === 0) return { list: [], reason: '无种子（词法/稀疏都没命中）' }
    const scopeSet = !scopes || scopes === 'all' ? null : new Set(Array.isArray(scopes) ? scopes : [scopes])
    /**
     * 游走边界取**本次语料**的成员（而不是写死 `status = 'active'` 的 DB 查询）：
     * include_expired / as_of 变体下语料集合与 active 集合不同，
     * 用 DB 现值当边界会把图通道指向一个不在语料里的 id（命中没有正文，只有空 snippet）。
     */
    const allowed = scopeSet
      ? new Set([...corpus.docs.values()].filter((d) => scopeSet.has(d.scope)).map((d) => d.id))
      : new Set(corpus.docs.keys())

    const damping = cfg.damping ?? 0.85
    const iterations = cfg.iterations ?? 12
    const seedWeight = new Map()
    let seedTotal = 0
    for (const s of seedList) {
      const w = 1 / (s.rank ?? 1)
      seedWeight.set(s.id, w)
      seedTotal += w
    }
    let rank = new Map()
    for (const [id, w] of seedWeight) rank.set(id, w / seedTotal)
    for (let i = 0; i < iterations; i += 1) {
      const next = new Map()
      for (const [id, w] of seedWeight) next.set(id, (next.get(id) ?? 0) + (1 - damping) * (w / seedTotal))
      for (const [id, r] of rank) {
        if (r <= 0) continue
        const nbrs = adj.get(id)
        if (!nbrs || nbrs.length === 0) {
          next.set(id, (next.get(id) ?? 0) + damping * r)
          continue
        }
        const sum = nbrs.reduce((a, n) => a + Math.abs(n.weight), 0) || 1
        for (const n of nbrs) {
          if (allowed && !allowed.has(n.id)) continue
          next.set(n.id, (next.get(n.id) ?? 0) + damping * r * (n.weight / sum))
        }
      }
      rank = next
    }
    const scored = []
    for (const [id, score] of rank) {
      if (score <= 0) continue
      if (seedWeight.has(id)) continue // 种子已由词法通道给出，图通道只补"新面孔"
      const kinds = [...new Set((adj.get(id) ?? []).map((n) => n.kind))]
      scored.push({ id, score, reason: `PPR 关联（${kinds.join('/') || 'edge'}）` })
    }
    scored.sort((a, b) => b.score - a.score)
    return { list: scored.slice(0, limit).map((r, i) => ({ ...r, rank: i + 1 })) }
  }

  /**
   * C3：多粒度 + 熵路由。
   * 粒度：entry（条目自身）/ day（当日全部条目）/ trackScope（同轨同作用域聚合）/
   *       abstract（抽象层条目，M3 起产生）。
   */
  channelGranularity(query, { scopes, limit, corpus: corpusOpt = null }) {
    const corpus = (corpusOpt ?? this.corpusFor({})).ensure()
    const terms = tokenize(query)
    const scopeSet = !scopes || scopes === 'all' ? null : new Set(Array.isArray(scopes) ? scopes : [scopes])
    const allow = (doc) => !scopeSet || scopeSet.has(doc.scope)

    const perGranularity = []

    // entry 粒度
    const entryScores = new Map()
    for (const doc of corpus.docs.values()) {
      if (!allow(doc)) continue
      const s = corpus.bm25(doc.tf, doc.len, terms)
      if (s > 0) entryScores.set(doc.id, s)
    }
    perGranularity.push({ name: 'entry', dist: minMaxNormalize(entryScores) })

    // 聚合粒度（day / trackScope / abstract）
    for (const kind of ['day', 'trackScope']) {
      const scores = new Map()
      for (const agg of corpus.aggregates[kind].values()) {
        if (agg.members.length < 2) continue
        const s = corpus.bm25(agg.tf, agg.len, terms)
        if (s <= 0) continue
        const discount = 1 / (1 + Math.log(agg.members.length))
        for (const id of agg.members) {
          const doc = corpus.docs.get(id)
          if (!doc || !allow(doc)) continue
          scores.set(id, Math.max(scores.get(id) ?? 0, s * discount))
        }
      }
      perGranularity.push({ name: kind, dist: minMaxNormalize(scores) })
    }

    const abstractScores = new Map()
    for (const doc of corpus.docs.values()) {
      if (doc.kind !== 'abstract' || !allow(doc)) continue
      const s = corpus.bm25(doc.tf, doc.len, terms)
      if (s > 0) abstractScores.set(doc.id, s)
    }
    perGranularity.push({ name: 'abstract', dist: minMaxNormalize(abstractScores) })

    // 熵路由：H 越低说明该粒度上有明确匹配 → 权重越高
    const entropies = perGranularity.map((g) => ({ name: g.name, h: entropyOf(g.dist) }))
    const positive = entropies.filter((e) => e.h > 1e-9)
    let weights
    if (positive.length === 0) {
      weights = new Map(entropies.map((e) => [e.name, 0]))
    } else {
      const hs = positive.map((e) => e.h)
      const ratio = Math.max(...hs) / Math.min(...hs)
      if (ratio < this.config.entropyUniformRatio) {
        // 无区分度 → 回落等权重
        weights = new Map(entropies.map((e) => [e.name, e.h > 1e-9 ? 1 / positive.length : 0]))
      } else {
        const invSum = positive.reduce((acc, e) => acc + 1 / e.h, 0)
        weights = new Map(entropies.map((e) => [e.name, e.h > 1e-9 ? 1 / e.h / invSum : 0]))
      }
    }

    const fused = new Map()
    for (const g of perGranularity) {
      const w = weights.get(g.name) ?? 0
      if (w <= 0) continue
      for (const [id, v] of g.dist) fused.set(id, (fused.get(id) ?? 0) + w * v)
    }
    const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit)
    const dominant = [...weights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
    return ranked.map(([id, score], i) => ({
      id,
      score,
      rank: i + 1,
      reason: `粒度权重 ${[...weights.entries()].map(([n, w]) => `${n}=${w.toFixed(2)}`).join(' ')}；主导 ${dominant}`,
    }))
  }

  runChannel(name, query, opts, budget) {
    const started = Date.now()
    try {
      const out = this[`channel${name[0].toUpperCase()}${name.slice(1)}`](query, opts)
      const list = Array.isArray(out) ? out : (out?.list ?? [])
      const reason = Array.isArray(out) ? null : (out?.reason ?? null)
      return { name, list, ms: Date.now() - started, ...(reason ? { skippedReason: reason } : {}) }
    } catch (error) {
      return { name, list: [], ms: Date.now() - started, error: error.message }
    }
  }

  /**
   * 检索主入口。
   * @param {{ query: string, scopes?: string[]|'all', k?: number, budgetMs?: number,
   *           asOf?: string|number|null, includeExpired?: boolean, followSupersede?: boolean }} params
   */
  search({
    query,
    scopes = 'all',
    k = null,
    budgetMs = null,
    sessionId = null,
    log = null,
    now = null,
    asOf = null,
    includeExpired = false,
    followSupersede = false,
  } = {}) {
    const cfg = this.config
    const started = Date.now()
    const topK = k ?? cfg.k
    const budget = budgetMs ?? cfg.budgetMs
    const degraded = []
    const channels = {}
    /**
     * 时间旅行三参数先归一化，再**只解析一次**：
     * `asOfInfo.at` 与 `expired` 一起进语料变体键（corpusFor → corpusKey），
     * 所以同一进程里默认 / 含过期 / 各时间点可以共存，互不污染。
     */
    const asOfInfo = parseAsOf(asOf)
    const expired = includeExpired === true
    const follow = followSupersede === true
    /**
     * 变体选择走 `corpusVariantFor()`（F6）：`follow` 单独为 true 时也要把非 active 条目装进语料，
     * 否则 `redirectSuperseded()` 永远没有可改写的命中 —— 理由见该方法上的注释。
     */
    const corpus = this.corpusVariantFor({ includeExpired: expired, followSupersede: follow, asOf: asOfInfo.at }).ensure()

    const coldStart = this.store.counts().unitsActive < cfg.coldStartUnits
    const plan = ['lexical', 'sparse', 'granularity']
    for (const name of plan) {
      const c = cfg.channels[name]
      if (!c?.enabled) {
        channels[name] = { list: [], ms: 0, skipped: c?.reason ?? 'disabled' }
        continue
      }
      if (coldStart && name !== 'lexical' && name !== 'sparse') {
        channels[name] = { list: [], ms: 0, skipped: '冷启动（记忆量低于阈值）' }
        degraded.push(`${name}:冷启动`)
        continue
      }
      if (Date.now() - started > budget) {
        channels[name] = { list: [], ms: 0, skipped: '超预算' }
        degraded.push(`${name}:超预算`)
        continue
      }
      const res = this.runChannel(name, query, { scopes, limit: cfg.perChannel, corpus }, budget)
      channels[name] = res
      if (res.error) degraded.push(`${name}:异常(${res.error})`)
    }
    if (!cfg.channels.graph?.enabled) {
      channels.graph = { list: [], ms: 0, skipped: cfg.channels.graph?.reason ?? 'disabled' }
    } else if (coldStart) {
      channels.graph = { list: [], ms: 0, skipped: '冷启动（记忆量低于阈值）' }
      degraded.push('graph:冷启动')
    } else if (Date.now() - started > budget) {
      channels.graph = { list: [], ms: 0, skipped: '超预算' }
      degraded.push('graph:超预算')
    } else {
      const seedMap = new Map()
      const collect = (list) => {
        for (const hit of list ?? []) if (!seedMap.has(hit.id)) seedMap.set(hit.id, { id: hit.id, rank: seedMap.size + 1, score: hit.score })
      }
      collect(channels.sparse?.list)
      collect(channels.lexical?.list)
      const seedList = [...seedMap.values()].slice(0, cfg.channels.graph?.seedCount ?? 8)
      const res = this.runChannel('graph', query, { scopes, limit: cfg.perChannel, seeds: seedList, corpus }, budget)
      channels.graph = res
      if (res.error) degraded.push(`graph:异常(${res.error})`)
      else if (res.skippedReason) channels.graph.skipped = res.skippedReason
    }
    // C5 时序通道：解析不出窗口 → 照 channelGraph 的 skippedReason 风格跳过
    if (!cfg.channels.temporal?.enabled) {
      channels.temporal = { list: [], ms: 0, skipped: cfg.channels.temporal?.reason ?? 'disabled' }
    } else if (coldStart) {
      channels.temporal = { list: [], ms: 0, skipped: '冷启动（记忆量低于阈值）' }
      degraded.push('temporal:冷启动')
    } else if (Date.now() - started > budget) {
      channels.temporal = { list: [], ms: 0, skipped: '超预算' }
      degraded.push('temporal:超预算')
    } else {
      const res = this.runChannel('temporal', query, { scopes, limit: cfg.perChannel, now, corpus }, budget)
      channels.temporal = res
      if (res.error) degraded.push(`temporal:异常(${res.error})`)
      else if (res.skippedReason) channels.temporal.skipped = res.skippedReason
    }
    /**
     * 语料截断告警：`degraded` 里留一句人话（注入侧不消费它，但 mem_diag/CLI 会打出来），
     * 同时把结构化字段 `corpusTruncated` / `corpusDocs` 放进返回值 ——
     * 只写进 degraded 等于没有消费方，这正是 T1 改造前"悄悄丢记忆"没人发现的原因。
     */
    if (corpus.truncated) {
      degraded.push(
        `语料超过 ${cfg.maxCorpusDocs} 条上限：只覆盖最新写入 + 最近/最重要的 ${corpus.docs.size} 条（${corpus.variantKey} 变体）`,
      )
    }

    // --- RRF 融合（按排名，不看分数量纲）---
    const fused = new Map()
    const addList = (name, list) => {
      const weight = cfg.channels[name]?.weight ?? 1
      for (const hit of list) {
        const entry = fused.get(hit.id) ?? { id: hit.id, rrf: 0, channels: {} }
        entry.rrf += weight / (cfg.rrfK + hit.rank)
        entry.channels[name] = { rank: hit.rank, score: hit.score, reason: hit.reason ?? null }
        fused.set(hit.id, entry)
      }
    }
    addList('lexical', channels.lexical?.list ?? [])
    addList('sparse', channels.sparse?.list ?? [])
    // 保底席位：**只看 C1+C2 的纯 RRF**（加权层不得打穿这条设计约束）
    const baseline = [...fused.values()].sort((a, b) => b.rrf - a.rrf)
    addList('granularity', channels.granularity?.list ?? [])
    addList('graph', channels.graph?.list ?? []) // C4：图通道只进总榜，不占基线保底席位
    addList('temporal', channels.temporal?.list ?? []) // C5：同上，只进总榜

    // --- 乘性加权层（对标 hindsight Stage3）：只改总榜排序，不改保底席位 ---
    const boostCfg = cfg.boosts ?? {}
    // 与 channelTemporal 同一条缺省规则：null / 缺省 / 非有限数 → 回落 boosts.now → Date.now()。
    // （Number(null) === 0 是有限数：若照 Number.isFinite(Number(now)) 判，未传 now 的默认检索
    //   会把"当前时刻"当成 epoch → 每条 recency signal 恒为 1，recency 项退化成常数因子。）
    const boostNowOpt = now ?? boostCfg.now
    const boostNow = boostNowOpt == null || !Number.isFinite(Number(boostNowOpt)) ? Date.now() : Number(boostNowOpt)
    let boosted = 0
    /**
     * 读时折价（M2）：`decayConfidence > 0` 才启用，于是**默认路径的评分与排序与接线前逐位等价**
     * （`entry.score` 仍是 `rrf × boost`，`entry.decay` 恒为 null —— 只有返回对象多了这个字段）。
     *
     * 为什么乘在 `score` 上而不是另立一个排序主键：沿用本文件既有契约 ——
     * 加权只在 **近似平手**（rrf 相对差 ≤ tieEpsilon）时决定先后，词面证据永远优先。
     * 折价也是"次序信号"，不是"相关性本体"，所以走同一条通道。
     */
    const decayConfRaw = num(cfg.decayConfidence, 0)
    // 夹到 [0,1] 后再进计算与归因（配 5 时按 1 算，归因也必须写 1）
    const decayConf = decayConfRaw > 0 ? clampDecay(decayConfRaw) : 0
    for (const entry of fused.values()) {
      const info = this.boostFor(entry.id, boostNow, corpus)
      entry.boost = info.factor
      entry.signals = info.signals
      entry.decay = null
      entry.score = entry.rrf * info.factor
      if (info.factor !== 1) boosted += 1
      if (decayConf > 0) {
        const d = decaySignalFor(corpus.docs.get(entry.id), boostNow, decayConf)
        entry.decay = { factor: d.factor, n: d.n, stale: d.stale, decay: d.decay }
        entry.score *= d.factor
      }
    }
    /**
     * ── 排序（2026-10-30 实测修复）：两条约束，之前只写在注释里 ───────────────────
     *
     * ① **加权只能做"次序"，不能盖过词面证据**。设计注释一直这么写，但数值上做不到：
     *    factor 带宽约 0.69~1.40（(1±0.2×0.5)³×(1±0.1×0.5)），而 RRF 分数的实际差距常只有
     *    10~20% —— 带宽大于带宽，加权必然能翻转"词法第一"。实测：查唯一标识符时，
     *    lexical#1 + sparse#1 + bm25=1.00 的条目被 importance=1.0 / access_count=1402 的老条目
     *    （lexical#8）挤到 #2（0.0379×1.316 > 0.0436×1.010）。
     *    现在：rrf 相对差 > `boosts.tieEpsilon`（默认 5%）→ 按 rrf 排；只有**近似平手**时
     *    factor 才参与决定先后。加权层退回它该待的位置：次序，而非相关性本体。
     *
     * ② **逐字命中置顶**。查询串（NFKC + 小写 + 空白折叠）逐字出现在条目正文里，就是
     *    "用户要找的就是这一条"，不该被任何权重淹掉 —— 这也是 dsh-world 那套"按原话找"的
     *    最低要求。`boosts.verbatimMinChars`（默认 4）挡掉"一个字的查询把全库都算命中"。
     */
    const normText = (t) => String(t ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
    const qNorm = normText(query)
    const verbatimMin = Math.max(2, Number(boostCfg.verbatimMinChars ?? 4))
    const eps = Math.max(0, Number(boostCfg.tieEpsilon ?? 0.05))
    const verbatimEnabled = boostCfg.verbatim !== false
    for (const entry of fused.values()) {
      if (!verbatimEnabled || qNorm.length < verbatimMin) {
        entry.verbatim = false
        continue
      }
      const doc = corpus.docs.get(entry.id)
      entry.verbatim = Boolean(doc) && normText(doc.content).includes(qNorm)
    }
    const overall = [...fused.values()].sort((a, b) => {
      if (a.verbatim !== b.verbatim) return a.verbatim ? -1 : 1 // 逐字命中优先
      const hi = Math.max(a.rrf, b.rrf) || 1
      if (Math.abs(b.rrf - a.rrf) / hi > eps) return b.rrf - a.rrf // 词面差距显著 → 按 rrf
      return b.score - a.score // 近似平手 → 才让加权决定先后
    })
    const verbatimHits = overall.filter((e) => e.verbatim).length

    // --- 基线保底：至少一半席位留给 C1+C2 ---
    //
    // **保证的范围（明示契约，实测于 t6 核验）**：保底只保**席位集合** ——
    // 最终 top-k 里至少有 `seats` 条来自 **纯 C1+C2 的 RRF 排序**（不受加权层影响），
    // 即 baselineIds ≡ baseline.slice(0, seats)，本条由单测逐条钉住。
    //
    // 它**不保证这些席位在 top-k 内的名次**：下面 `selected.sort(by overallOrder)` 让全部
    // 命中按总榜（含加权）顺序输出，因此加权可能把保底条目压到列表尾部（真实库快照实测
    // 22/24 条查询出现位移，但席位 24/24 仍在榜内）。想连名次一起保就要改排序，而那样会顶掉
    // 加权层的排序价值 —— 设计上不取这条路。
    const seats = Math.max(1, Math.floor(topK * cfg.baselineFloor))
    const selected = []
    const taken = new Set()
    const baselineIds = []
    for (const hit of baseline.slice(0, seats)) {
      selected.push(hit.id)
      taken.add(hit.id)
      baselineIds.push(hit.id)
    }
    for (const hit of overall) {
      if (selected.length >= topK) break
      if (taken.has(hit.id)) continue
      selected.push(hit.id)
      taken.add(hit.id)
    }
    // 只在这里决定"谁进 top-k"；名次完全交给总榜顺序（见上方"保证的范围"）
    const order = new Map(overall.map((h, i) => [h.id, i]))
    selected.sort((a, b) => order.get(a) - order.get(b))

    const byId = new Map(overall.map((h) => [h.id, h]))
    const hits = selected.map((id, i) => {
      const entry = byId.get(id)
      const doc = corpus.docs.get(id)
      return {
        id,
        rank: i + 1,
        rrf: entry.rrf,
        // score = rrf × 加权因子；boost ≠ 1 时 score ≠ rrf（加权层只影响总榜排序）
        score: entry.score ?? entry.rrf,
        boost: entry.boost ?? 1,
        /** 查询串是否逐字命中了这条正文（P1 排序修复的信号，便于归因）。 */
        verbatim: entry.verbatim === true,
        signals: entry.signals ?? null,
        /**
         * 读时折价（M2）：默认关闭时恒为 null；启用后为 `{ factor, n, stale, decay }`，供归因复核。
         * 注意这是**返回形状的新增字段**（不影响评分与排序，但会让"与接线前逐字节一致"不再成立）。
         * `decay` 是**夹取后**的值（配 5 也记 1），与 `factor` 用的同一个数。
         */
        decay: entry.decay ?? null,
        channels: entry.channels,
        track: doc?.track ?? null,
        kind: doc?.kind ?? null,
        scope: doc?.scope ?? null,
        createdAt: doc?.createdAt ?? null,
        occurredAt: doc?.occurredAt ?? null,
        notWhen: doc?.notWhen ?? null,
        correctsId: doc?.correctsId ?? null,
        snippet: doc ? doc.content.replace(/\s+/g, ' ').slice(0, 160) : '',
        content: doc?.content ?? '',
        origin: doc?.origin ?? null,
        quarantined: doc?.quarantined === true,
        beta: doc?.beta ?? null,
      }
    })

    // follow_supersede：命中已 superseded 的条目时改取其 active 后继（在证据判定之前换人，
    // 否则证据会算在一条用户根本看不到的旧 id 上）
    const redirected = follow ? this.redirectSuperseded(hits, corpus) : hits
    /**
     * F6：`follow_supersede: true` **单独**使用时，结果集仍要与"只看 active"同语义。
     *
     * 因为上面的语料为了让后继可达而装进了非 active 条目（`corpusVariantFor`），这里面会混进
     * 调用方从没要求的 archived / superseded 正文。`expired === false` 就是调用方在说
     * "只要 active"，所以这里把**重定向之后仍然非 active** 的命中滤掉：
     *   - archived → 直接不出现（与默认语料的可见集合一致）；
     *   - superseded 且后继也拿不到（悬空边 / 后继已归档 / 后继在 as_of 之后才建）→ 也不出现，
     *     而不是像"显式 include_expired + follow"那样保留原 id 并标 `supersedeDangling`。
     *     两种组合的差别是**刻意的**：`expired === true` 时调用方明确要看过期条目，所以保留原 id
     *     比丢一条更有用；`expired === false` 时那些条目本来就不该被看到。
     * 过滤后重排 rank，避免榜单出现 1,3,4 这种空洞（rank 是"第几条"，不是稳定 id）。
     */
    const finalHits =
      follow && !expired
        ? redirected
            .filter((hit) => (corpus.docs.get(hit.id)?.status ?? 'active') === 'active')
            .map((hit, i) => ({ ...hit, rank: i + 1 }))
        : redirected
    const evidence = this.evaluateEvidence(query, finalHits, channels, corpus)
    if (log ?? this.config.logRecall !== false) this.logRecall({ query, hits: finalHits, evidence, sessionId })
    return {
      query,
      scopes,
      k: topK,
      hits: finalHits,
      evidence,
      channels: Object.fromEntries(
        Object.entries(channels).map(([name, v]) => [
          name,
          { ms: v.ms ?? 0, count: v.list?.length ?? 0, skipped: v.skipped ?? null, error: v.error ?? null },
        ]),
      ),
      degraded,
      ms: Date.now() - started,
      baselineSeats: seats,
      // 保底席位实际取到的 id（按纯 C1+C2 RRF 顺序）—— 供归因与"加权不得打穿"的验收核对
      baselineIds,
      boosted,
      coldStart,
      /**
       * 语料的结构化状态：`truncated` 只说"超限了"，这里把**上限、实际覆盖条数、变体**一起给出去，
       * 上层（tools.js 的 mem_search / mem_diag / CLI）才消费得到 —— 告警只进 degraded
       * 等于没有消费方（T1 改造前的状态）。
       */
      corpusTruncated: corpus.truncated === true,
      corpusDocs: corpus.docs.size,
      corpusLimit: cfg.maxCorpusDocs,
      corpusVariant: corpus.variantKey,
      /** 时间旅行的生效情况（asOf 为解析后的时刻，null = 未过滤；asOfNote = 解析失败的原因）。 */
      asOf: asOfInfo.at,
      asOfNote: asOfInfo.note,
      includeExpired: expired,
      followSupersede: follow,
    }
  }

  /**
   * `follow_supersede` 的后继重定向（T3）。
   *
   * 后继沿 `units.superseded_by` 前进 —— 该字段由 lib/evolution.js:431 在 reconcile 时写入
   * （同时记一条 op='status' 的 changes）。逐跳上限 8 并带环检测：脏数据不许把一次检索变成死循环。
   *
   * 后继**不在本次语料里**时（悬空边、被归档、或 as_of 时间点之后才创建）原样保留原 id
   * 并标 `supersedeDangling: true`：宁可返回那条旧记忆，也不返回一个指不到任何正文的空卡片。
   */
  redirectSuperseded(hits, corpus) {
    const out = []
    /** finalId → 已产出的那条命中（用于"后继已在榜上"时合并来源）。 */
    const seen = new Map()
    for (const hit of hits) {
      let doc = corpus.docs.get(hit.id) ?? null
      const chain = []
      let dangling = false
      let guard = 0
      while (doc && doc.status === 'superseded') {
        const nextId = doc.supersededBy ? String(doc.supersededBy) : ''
        if (!nextId || guard >= 8 || chain.includes(nextId) || nextId === hit.id) {
          dangling = true
          break
        }
        const next = corpus.docs.get(nextId)
        if (!next) {
          dangling = true
          break
        }
        chain.push(doc.id)
        doc = next
        guard += 1
      }
      const redirect = !dangling && doc !== null && doc.id !== hit.id
      const finalDoc = redirect ? doc : (corpus.docs.get(hit.id) ?? null)
      const finalId = redirect ? doc.id : hit.id
      /**
       * 后继自己也在榜上时（很常见：active 那条通常排得更高），两条并一条 ——
       * 但**来源不能丢**：否则用户看到 active 条目，永远不知道"它取代了哪条旧结论"。
       * 先到的保留内容，后到的补上 supersededFrom / supersededChain。
       */
      const existing = seen.get(finalId)
      if (existing) {
        if (redirect && !existing.supersededFrom) {
          existing.supersededFrom = hit.id
          existing.supersededChain = chain
        }
        continue
      }
      const entry = {
        ...hit,
        id: finalId,
        supersededFrom: redirect ? hit.id : null,
        supersededChain: redirect ? chain : null,
        supersedeDangling: dangling,
        track: finalDoc?.track ?? hit.track,
        kind: finalDoc?.kind ?? hit.kind,
        scope: finalDoc?.scope ?? hit.scope,
        createdAt: finalDoc?.createdAt ?? hit.createdAt,
        occurredAt: finalDoc?.occurredAt ?? hit.occurredAt,
        notWhen: finalDoc?.notWhen ?? hit.notWhen ?? null,
        correctsId: finalDoc?.correctsId ?? hit.correctsId ?? null,
        snippet: finalDoc ? finalDoc.content.replace(/\s+/g, ' ').slice(0, 160) : hit.snippet,
        content: finalDoc?.content ?? hit.content,
        origin: finalDoc?.origin ?? hit.origin,
        quarantined: finalDoc?.quarantined === true,
        beta: finalDoc?.beta ?? hit.beta,
      }
      out.push(entry)
      seen.set(finalId, entry)
    }
    return out.map((hit, i) => ({ ...hit, rank: i + 1 }))
  }

  /**
   * 单条命中的加权因子（乘性）：四个信号各出一个 boost，相乘。
   *
   *   boost = (1 + recencyAlpha×(recency−0.5)) × (1 + importanceAlpha×(importance−0.5))
   *         × (1 + usageAlpha×(usage−0.5))     × (1 + proofAlpha×(proof−0.5))
   *
   * enabled=false → 恒为 1（且不读语料，保证与改造前逐位等价）；
   * 全部 α=0 → 每个括号都是 1.0，乘积也是 1.0（浮点精确）。
   */
  boostFor(id, now = Date.now(), corpus = null) {
    const cfg = this.config.boosts ?? {}
    if (cfg.enabled === false) return { factor: 1, signals: null }
    const doc = (corpus ?? this.corpus).docs.get(id)
    const signals = {
      recency: signalRecency(doc?.occurredAt ?? doc?.createdAt ?? null, now, cfg.recencySpanDays),
      importance: signalImportance(doc?.importance),
      usage: signalUsage(doc?.accessCount, cfg.usageReference),
      proof: signalProof(doc?.kind, doc?.proofCount),
    }
    const factor =
      (1 + num(cfg.recencyAlpha) * (signals.recency - 0.5)) *
      (1 + num(cfg.importanceAlpha) * (signals.importance - 0.5)) *
      (1 + num(cfg.usageAlpha) * (signals.usage - 0.5)) *
      (1 + num(cfg.proofAlpha) * (signals.proof - 0.5))
    return { factor, signals }
  }

  /** 归因留档（设计 §6.4）：事后可复盘"这次为什么召回 / 没召回"。 */
  logRecall({ query, hits, evidence, sessionId = null }) {
    try {
      const stmt = this.store.db.prepare(
        'INSERT INTO recall_log (ts, session_id, query, unit_id, channel, rank, score, injected, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      const ts = Date.now()
      for (const hit of hits.slice(0, this.config.perChannel ?? 50)) {
        stmt.run(
          ts,
          sessionId,
          String(query).slice(0, 500),
          hit.id,
          Object.keys(hit.channels ?? {}).join('+') || null,
          hit.rank,
          hit.rrf,
          evidence.inject && hit.rank <= 3 ? 1 : 0,
          (evidence.reasons.find((r) => r.startsWith(hit.id)) ?? null)?.slice(0, 300) ?? null,
        )
      }
    } catch {
      /* 留档失败绝不影响检索 */
    }
  }

  /**
   * 证据判定（§6.2）：注入不看 RRF 分数（它只编码排名），看证据。
   * 证据 = 两通道同时命中 / 单通道强证据（前 N 名 或 bm25 相对分高）/ 实体精确命中。
   */
  evaluateEvidence(query, hits, channels, corpus = null) {
    const cfg = this.config.evidence
    /**
     * `requireTwoChannel`（P1-1 接线；默认 false，与接线前**逐位等价**）。
     *
     * 接线前它只被声明、从未被读过 —— 那种"假开关"比没有开关更坏：按文档调参得到的是噪声。
     * 语义按名字来：开启后**只承认"两通道同时命中"这一条强证据**，单通道的三条快捷判据
     * （通道前 N 名 / bm25 相对分 / 实体精确命中）一律不再算数。
     * 实体精确命中同样被跳过 —— 它是标识符级信号、与通道数无关，但这正是严格模式要放弃的东西，
     * 否则 `requireTwoChannel` 名不副实。代价是可能漏注入；这是显式 opt-in 的取舍。
     */
    const strict = cfg.requireTwoChannel === true
    /**
     * 严格模式的"两通道"**必须含词法(lexical)或稀疏(sparse)** —— 真实库实测（40 条真实 query、
     * 320 条命中）有 99.1% 的命中本来就 ≥2 通道，因为 granularity/graph/temporal 太容易同时命中，
     * 于是"只要 ≥2 通道"这条判据在真实语料上**恒真**：开关打开后 0/40 查询发生翻转，等于没接。
     * 要求至少一个**表面证据通道**（字面/实体）之后，它才真的在收紧。
     */
    const surface = (keys) => keys.includes('lexical') || keys.includes('sparse')
    const queryEntities = extractEntities(query)
    const maxBm25 = Math.max(0, ...(channels.lexical?.list ?? []).map((h) => h.score))
    const rankIn = (name, id) => channels[name]?.list?.find((h) => h.id === id)?.rank ?? null
    const reasons = []
    let strong = false

    for (const hit of hits) {
      const chans = hit.channels ?? {}
      const keys = Object.keys(chans)
      const channelCount = keys.length
      const pair = strict ? channelCount >= 2 && surface(keys) : channelCount >= 2
      if (pair) {
        reasons.push(`${hit.id}:两通道同时命中（${keys.join('+')}）`)
        strong = true
      } else if (strict && channelCount >= 2) {
        // 只靠 granularity/graph/temporal 凑出的"两通道"：严格模式下不算强证据（给它留个可读的理由）
        reasons.push(`${hit.id}:${channelCount} 通道但无词法/稀疏（严格模式不算）`)
      }
      if (strict) continue // 严格模式：单通道快捷判据全部作废（见函数头注释）
      if (hit.verbatim === true) {
        reasons.push(`${hit.id}:查询串逐字命中`)
        strong = true
      }
      if (strict) continue
      const lexRank = rankIn('lexical', hit.id)
      if (lexRank !== null && lexRank <= cfg.topRank) {
        reasons.push(`${hit.id}:词法前 ${lexRank}`)
        strong = true
      }
      const sparseRank = rankIn('sparse', hit.id)
      if (sparseRank !== null && sparseRank <= cfg.topRank) {
        reasons.push(`${hit.id}:稀疏语义前 ${sparseRank}`)
        strong = true
      }
      // 该函数也被单测直接调用（3 个参数）：corpus 缺省时回落默认变体，不假设调用方一定给管脚
      const doc = (corpus ?? this.corpus).docs.get(hit.id)
      if (doc && queryEntities.length > 0) {
        // 与 C2 同一条归一化判据：写法差异（大小写/空白/全角/分隔符）不再漏判
        const exact = queryEntities.find((e) => entityMatches(e, [...doc.ents]))
        if (exact) {
          reasons.push(`${hit.id}:实体精确命中（${exact}）`)
          strong = true
        }
      }
      if (maxBm25 > 0 && chans.lexical && chans.lexical.score / maxBm25 >= cfg.bm25Ratio) {
        reasons.push(`${hit.id}:bm25 相对分 ${(chans.lexical.score / maxBm25).toFixed(2)}`)
        strong = true
      }
    }
    return { inject: strong, reasons: reasons.slice(0, 8) }
  }

  /**
   * 归因诊断：各通道原始列表 + 融合过程（§6.4）。
   *
   * **graph 通道必须输出真实榜单**（T2）：改造前这里是硬编码 `[]`，而图通道在 search 里
   * 是实现的（channelGraph）—— 于是 `mem_diag` 会稳定地报告"图通道没有产出"，
   * 让人把"边不够 / 冷启动 / 超预算"误判成"图通道没实现或坏了"。诊断工具说谎比不诊断更坏。
   * 现在每条通道都带 `skipped` 原因（与 search 里的 skip 判据同源），
   * 并给 `graphEdges` 让"边不足"可被直接核对。
   */
  diag(query = '', { scopes = 'all', limit = 8, asOf = null, includeExpired = false, followSupersede = false } = {}) {
    const result = this.search({ query, scopes, k: limit, asOf, includeExpired, followSupersede })
    const asOfInfo = parseAsOf(asOf)
    // 诊断必须看**同一次检索实际用的那份语料**（变体由 asOf/includeExpired/followSupersede 决定），
    // 否则 include_expired / as_of / follow_supersede 查询的解释会按默认语料写，归因成了另一件事。
    const corpus = this.corpusVariantFor({
      includeExpired: includeExpired === true,
      followSupersede: followSupersede === true,
      asOf: asOfInfo.at,
    }).ensure()
    const detail = (list) =>
      list.slice(0, limit).map((h) => ({
        id: h.id,
        rank: h.rank,
        score: Number(h.score?.toFixed?.(4) ?? h.score),
        track: corpus.docs.get(h.id)?.track ?? null,
        reason: h.reason ?? null,
        head: corpus.docs.get(h.id)?.content.replace(/\s+/g, ' ').slice(0, 70) ?? '',
      }))
    const temporal = this.channelTemporal(query, { scopes, limit, corpus })
    // channelTemporal 恒返回 { list, reason }（它不是数组）—— 这里直接取，不再留 Array 兼容分支
    const temporalList = temporal.list ?? []
    // 三条通道先算出来：图通道要拿 sparse/lexical 的榜当种子（见下），顺序不能倒
    const lexicalList = this.channelLexical(query, { scopes, limit, corpus })
    const sparseList = this.channelSparse(query, { scopes, limit, corpus })
    const granularityList = this.channelGranularity(query, { scopes, limit, corpus })
    /**
     * 图通道：真跑一遍，**种子推导与 search 里那段逐条对齐**（先 sparse 再 lexical、
     * 按到达顺序定 rank、截到 seedCount）—— 诊断必须解释"刚才那次检索"，
     * 用另一套种子去跑会得到一份"看起来像但不等价"的榜，比空数组更难察觉。
     */
    const graphCfg = this.config.channels.graph
    let graphList = []
    let graphSkipped = null
    if (!graphCfg?.enabled) {
      graphSkipped = graphCfg?.reason ?? 'disabled'
    } else {
      const seedMap = new Map()
      const collect = (list) => {
        for (const hit of list ?? []) {
          if (!seedMap.has(hit.id)) seedMap.set(hit.id, { id: hit.id, rank: seedMap.size + 1, score: hit.score })
        }
      }
      collect(sparseList)
      collect(lexicalList)
      const seeds = [...seedMap.values()].slice(0, graphCfg?.seedCount ?? 8)
      const graph = this.channelGraph(query, { scopes, limit, corpus, seeds })
      graphList = graph.list ?? []
      graphSkipped = graph.reason ?? null
    }
    const graphEdges = this.graphIndex().edges
    const channels = {
      lexical: lexicalList,
      sparse: sparseList,
      granularity: granularityList,
      graph: graphList,
      graphSkipped,
      graphEdges,
      temporal: temporalList,
      temporalSkipped: temporal.reason ?? null,
    }
    return {
      query,
      channels,
      fused: result.hits,
      evidence: result.evidence,
      degraded: result.degraded,
      ms: result.ms,
      // lane 溯源：融合结果的每条命中原本就带 `channels`（各通道 rank/score/reason），
      // 这里再给一份扁平化的 lane 名顺序，方便 mem_diag 的文本输出与外部工具对齐。
      lanes: result.hits.map((h) => ({ id: h.id, lanes: Object.keys(h.channels ?? {}) })),
      corpusVariant: corpus.variantKey,
      corpusTruncated: result.corpusTruncated,
      formatter: () => {
        const lines = [
          `查询「${query}」（${result.ms} ms · 语料 ${corpus.docs.size}/${result.corpusLimit} 条${result.corpusTruncated ? '（已截断）' : ''} · 变体 ${corpus.variantKey}${result.asOfNote ? ` · ${result.asOfNote}` : ''}${result.degraded.length ? ` · 降级 ${result.degraded.join(',')}` : ''}）`,
        ]
        for (const [name, list] of Object.entries({
          lexical: channels.lexical,
          sparse: channels.sparse,
          granularity: channels.granularity,
          graph: graphList,
          temporal: temporalList,
        })) {
          lines.push(`  ── ${name} ──`)
          if (name === 'graph') {
            lines.push(`   边 ${graphEdges} 条${graphSkipped ? ` · 跳过：${graphSkipped}` : ''}`)
          }
          if ((name === 'temporal' || name === 'graph') && list.length === 0) {
            const why = name === 'temporal' ? (temporal.reason ?? '无结果') : (graphSkipped ?? '无结果')
            lines.push(`   跳过：${why}`)
            continue
          }
          for (const d of detail(list)) {
            const why = d.reason ? `  ${d.reason}` : ''
            lines.push(`   #${d.rank} [${d.id}] ${d.track ?? '-'} ${d.score}  ${d.head}${why}`)
          }
        }
        lines.push(`  ── 融合（保底席位 ${result.baselineSeats}，加权 ${result.boosted ?? 0} 条）──`)
        for (const h of result.hits) {
          const boost = (h.boost ?? 1) !== 1 ? ` boost=${h.boost.toFixed(3)}` : ''
          const from = h.supersededFrom ? ` ⟲superseded_from=${h.supersededFrom}` : ''
          lines.push(`   #${h.rank} [${h.id}] ${h.track ?? '-'} rrf=${h.rrf.toFixed(5)}${boost} 通道=${Object.keys(h.channels).join('+')}${from}  ${h.snippet.slice(0, 60)}`)
        }
        lines.push(`  证据：${result.evidence.inject ? '达标' : '不足'} ${result.evidence.reasons.join(' | ')}`)
        return lines.join('\n')
      },
    }
  }
}

/** 便捷工厂。 */
export function createRecall(store, config = {}) {
  return new Recall(store, config)
}
