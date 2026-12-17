/**
 * 会话提取（设计 §5.3）：会话结束（空闲）→ LLM 结构化抽取 → 待确认队列（零直写）。
 *
 * 铁律（附录 A，来自 memgas issue #1 的教训）：
 *   - 结构化输出的 LLM 调用**必须显式声明推理档位**（默认 minimal；off/none 在本机网关会返回空正文），绝不继承宿主默认；
 *   - 预算必须充足且可配（默认 8000），失败保留原始输出前缀；
 *   - 失败计数与最近原因必须可见（写进 meta，`mem_status` 展示）；
 *   - 连续失败 `degradeAfterFailures` 次后降级为"只记录不抽取"，不再白烧 token。
 *
 * 幂等：按会话游标（`sessions.ingest_cursor`）断点续做，同一区间绝不重复提取。
 */
import { sha1 } from './paths.js'
import { extractEntities } from './entities.js'
import { recordCost } from './cost-ledger.js'
import { validateNotWhen } from './writer.js'

export const EXTRACT_DEFAULTS = {
  enabled: true,
  manual: true,
  auto: true,
  idleMinutes: 3,
  minTurns: 2,
  maxWaitMinutes: 30,
  onDispose: true,
  onCompaction: true,
  catchUp: true,
  maxItemsPerRun: 8,
  requireConfirm: true,
  maxTranscriptChars: 12000,
  /**
   * 单次提取最多处理多少条消息（P0-1 游标切片的一批）。
   * 旧实现固定 20 条且永远取最新 20 条；现在配合 `ingest_cursor` 从最旧往后取，积压分批消化。
   */
  maxMessages: 200,
  distill: {
    // 网关只认 {minimal,low,medium,high,xhigh,max}；off/none 会**静默返回空正文**（实测）
    reasoningEffort: 'minimal',
    maxTokens: 8000,
    failVisible: true,
    degradeAfterFailures: 3,
    /**
     * 降级后的**冷却期**（分钟）。到点允许一次"探针"重试（成功率复位），默认 60。
     * 0 = 永不自动恢复（旧行为：只能手改数据库）。
     * 为什么必须有：`extract_degraded` 之前是**终态** —— 连手动 `mem_extract` 都被拒，
     * 配置修好（换模型/补 reasoningEfforts）也不会重试。与 idle-stop 的同型毛病。
     */
    degradeCooldownMinutes: 60,
  },
  tracks: ['user', 'memory', 'key', 'project', 'daily'],
  /**
   * 本库关注的抽取倾向（对标 hindsight 的 retain_mission）。
   * 空串 = 不注入：提示词与未配置 mission 时**逐字一致**，保持既有行为与命中率基线不变。
   * 非空时作为「本库关注什么」追加进抽取系统提示（例：总是包含技术决策 / API 设计 / 架构权衡，忽略寒暄与会议事务）。
   */
  mission: '',
}

export const TRACK_GUIDE = `轨道定义（必须严格按此判定）：
- user：用户本人是谁、偏好、沟通方式、习惯（跨项目）
- memory：跨项目的环境事实、工具、惯例、规则（所有会话都适用）
- key：当前项目的长期约定、决策、架构、踩坑（项目级长期）
- project：当前项目的进展与过程记录（做完什么、怎么做的）
- daily：今天做了什么（按天记录）

判断原则：能跨项目复用 → memory；只对当前项目长期有效 → key；过程性记录 → project/daily；
关于用户本人的 → user。宁可选 project，也不要把过程性内容塞进 key。`

export const EXTRACT_SYSTEM = `你是记忆提取器。从对话里提取"值得跨会话长期保留"的内容，输出严格 JSON。

${TRACK_GUIDE}

只提取这些类型：用户偏好、环境事实、工具用法、项目约定、决策、踩坑根因、可复用的做法。
**不要提取**：一次性的中间状态、密钥/token/密码、模型的推理过程、工具的长原始输出、代码细节的逐行复述。
**也不要把这些当成"用户说过的话"**（它们是插件或压缩器注入的运行时内容，不是对话）：
会话骨架段（形如「[会话骨架]」「约束:/决策:/进度:」）、记忆注入块（形如「【记忆（dsh-memory-core）】」「【本轮相关记忆（自动召回）】」）、
压缩检查点摘要（形如「[memory] N 段更早的对话已归档」）、系统提醒块（形如「<system-reminder>」）以及任何以「Current runtime context」开头的快照正文。
这些块里出现的规则/决定，只能作为"线索"去**原文对话**里找依据；找不到依据就不要写进 items。
**同时**判断本轮是否沉淀出了"可复用的工作方法"——即值得写成技能（SKILL.md）的流程/协议/检查清单：
- 只在**方法本身可复用**时建议（如"某类 bug 的排查步骤""某项目的发布核对清单"），不要建议一次性任务；
- 技能正文写成可执行步骤（命令、判据、验证方式），不要写空泛原则；
- 没有就省略 skills 字段，**不要硬凑**。

如果本轮没有任何值得长期保留的内容，返回 {"items": []}。

输出格式（严格 JSON，不要 markdown 代码块，不要解释）：
{"items":[{"content":"一条独立可读的记忆（中文，含关键标识符/路径/组件名原样）","track":"user|memory|key|project|daily","kind":"rule|preference|fact|decision|pitfall|env|progress","confidence":0.0-1.0,"evidence":"来自用户还是助手 + 关键原话片段","aliases":["换个说法时可能用到的词"],"entities":["路径/组件名/命令/bug号"],"occurredAt":"YYYY-MM-DD 或 null","notWhen":"≤200字的不适用条件或 null","corrects":"明确更正的旧记忆 id（仅当对话明确纠正且带 [mem:id] 时）或 null"}],"skills":[{"name":"kebab-case-技能名","description":"一句话说明何时使用","body":"## 步骤\n1. …\n## 验证\n…","reason":"为什么值得沉淀"}]}

要求：
1. content 必须自包含（脱离对话也看得懂），一条只讲一件事，≤300 字；
2. 不确定的内容 confidence 给低分（助手推断 ≤0.6，用户明说可 0.9+）；
3. 保留原文语言与标识符原样，不要翻译、不要改写路径与组件名；
4. occurredAt = 这条事实/事件**发生**的时间（不是现在、不是对话时间）：能从上下文判定就写 YYYY-MM-DD，判不出或只是泛泛而谈就写 null，**不要编造日期**；
5. notWhen = 这条记忆的**不适用条件**（什么情况下不该套用这条，≤200 字）；没有就写 null，不要硬凑；
6. corrects = 本条明确否定了哪条旧记忆时，填那条旧记忆的 id（仅当用户明确纠正旧结论、且对话里带有 [mem:id] 标记时）；不确定、只是补充或延续就写 null，**不要猜 id**。`

/**
 * mission 注入后的抽取系统提示（对标 hindsight retain_mission）。
 * mission 为空（默认）时**原样返回 EXTRACT_SYSTEM**——不新增一个字符，保证改造前后提示词逐字一致。
 */
export function buildExtractSystem({ mission = EXTRACT_DEFAULTS.mission } = {}) {
  const text = String(mission ?? '').trim()
  if (!text) return EXTRACT_SYSTEM
  return `${EXTRACT_SYSTEM}

本库关注的抽取倾向（retain_mission，请你据此取舍优先级；仍受上面「不要提取」清单约束）：
${text}`
}

/** 构造提取请求（消息数组）。 */
export function buildExtractRequest({ transcript, maxItems = 8, tracks = EXTRACT_DEFAULTS.tracks, mission = EXTRACT_DEFAULTS.mission }) {
  const prompt = [
    `可选轨道：${tracks.join(' / ')}`,
    `单次最多输出 ${maxItems} 条；宁少勿滥。`,
    '',
    '对话转录（从旧到新）：',
    transcript,
  ].join('\n')
  return {
    system: buildExtractSystem({ mission }),
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  }
}

/** 从模型输出里抠出第一个平衡的 JSON 对象（容忍 markdown 围栏与前后废话）。 */
export function extractJson(raw) {
  let text = String(raw ?? '')
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  if (fence) text = fence[1]
  const start = text.search(/[{[]/)
  if (start === -1) return null
  const open = text[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) {
        const slice = text.slice(start, i + 1)
        try {
          return JSON.parse(slice)
        } catch {
          return null
        }
      }
    }
  }
  return null
}

const KINDS = new Set(['rule', 'preference', 'fact', 'decision', 'pitfall', 'env', 'progress'])

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/
/** 模型常见的"没有日期"占位写法，一律视同 null（而不是当非法值）。 */
const NULLISH_DATE = /^(null|nil|undefined|none|n\/a|na|unknown|未知|不详|不知道|-|—)$/i

/**
 * occurredAt 归一化：容忍 ISO 日期 / YYYY-MM-DD / 空 / 非法值，返回 epoch ms 或 null。
 *
 * 铁律：本函数**只决定 occurredAt 一个字段**，永远不抛错、永远不返回 undefined——
 * 坏日期绝不能连累整条记忆被丢弃（宁可 occurredAt=null，也要把 content 留住）。
 */
export function parseOccurredAt(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? Math.trunc(value) : null
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || NULLISH_DATE.test(text)) return null
  const dateOnly = DATE_ONLY.exec(text)
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    const ms = Date.UTC(year, month - 1, day)
    if (!Number.isFinite(ms)) return null
    const back = new Date(ms)
    // 逐字段回读：挡住 2026-02-30 / 2026-13-01 这类"能算成别的一天"的越界日期
    if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null
    return ms
  }
  const parsed = Date.parse(text) // ISO 8601（含时区）与常见日期时间
  return Number.isFinite(parsed) ? parsed : null
}

/** 校验并规范化模型输出（坏条目丢弃，不整批拒绝）。 */
export function parseExtraction(raw, { tracks = EXTRACT_DEFAULTS.tracks, maxItems = 8 } = {}) {
  const json = extractJson(raw)
  if (!json) return { ok: false, reason: 'no JSON object in model output', rawPrefix: String(raw ?? '').slice(0, 500), items: [], skills: [] }
  const list = Array.isArray(json) ? json : Array.isArray(json.items) ? json.items : []
  if (!Array.isArray(list)) return { ok: false, reason: 'items 不是数组', rawPrefix: String(raw ?? '').slice(0, 500), items: [], skills: [] }
  const items = []
  const skills = []
  const seenSkill = new Set()
  const rawSkills = Array.isArray(json?.skills) ? json.skills : []
  for (const cand of rawSkills.slice(0, 3)) {
    if (!cand || typeof cand !== 'object') continue
    const name = String(cand.name ?? '').trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(name) || seenSkill.has(name)) continue
    const body = String(cand.body ?? '').trim()
    if (body.length < 30) continue // 技能正文必须成篇（几步可执行步骤），拒绝一句话占位
    seenSkill.add(name)
    skills.push({ name, description: String(cand.description ?? '').trim().slice(0, 200), body: body.slice(0, 6000), reason: String(cand.reason ?? '').trim().slice(0, 300) })
  }
  const seen = new Set()
  for (const entry of list.slice(0, maxItems * 2)) {
    if (!entry || typeof entry !== 'object') continue
    const content = String(entry.content ?? '').trim()
    if (content.length < 4) continue
    const track = tracks.includes(entry.track) ? entry.track : 'project'
    const kind = KINDS.has(entry.kind) ? entry.kind : track === 'daily' || track === 'project' ? 'progress' : 'fact'
    const key = sha1(`${track}|${content}`)
    if (seen.has(key)) continue
    seen.add(key)
    const confidence = Number(entry.confidence)
    items.push({
      content: content.slice(0, 2000),
      track,
      kind,
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5,
      evidence: String(entry.evidence ?? '').slice(0, 300),
      aliases: Array.isArray(entry.aliases) ? entry.aliases.slice(0, 8).map(String) : [],
      entities: Array.isArray(entry.entities) ? entry.entities.slice(0, 16).map(String) : extractEntities(content),
      // 事件发生时间（number|null）：解析失败只丢这个字段，不丢整条（见 parseOccurredAt）
      occurredAt: parseOccurredAt(entry.occurredAt ?? entry.occurred_at),
      // 不适用条件（≤200 字）：不合法/超长只丢这个字段置 null，不丢整条
      notWhen: (() => {
        const nw = validateNotWhen(entry.notWhen)
        return nw && nw.ok ? (nw.value ?? null) : null
      })(),
      // 明确更正的旧记忆 id：仅接受安全字符集且 ≤128；否则置 null（不丢整条）
      corrects: typeof entry.corrects === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(entry.corrects) ? entry.corrects : null,
    })
    if (items.length >= maxItems) break
  }
  return { ok: true, items, skills, rawPrefix: null }
}

/** 从会话读模型路由（provider/model）：提取复用会话自己的路由，不额外要求用户配 key。 */
export function routeOf(session) {
  try {
    const header = session?.requestHeader?.()
    const config = header?.config
    if (config?.provider && config?.model) return { provider: config.provider, model: config.model }
  } catch {
    /* 忽略 */
  }
  return null
}

/**
 * 从流式记录里尽力取 usage（T3）。宿主没有公开的记录形状契约，所以这里只认**已见过的三种**：
 *   `record.usage` 对象 / `type: 'usage'` 的记录本身 / 顶层直挂同名键；数值键名兼容 camelCase
 *   与 snake_case（不同网关两种都出现过）。
 * 取不到任何一项就返回 null —— **不猜 0**（0 与"没拿到"在账本里是两件事）。
 */
function pickUsage(record) {
  if (!record || typeof record !== 'object') return null
  const src = record.usage && typeof record.usage === 'object' ? record.usage : record.type === 'usage' ? record : null
  if (!src) return null
  const pick = (...names) => {
    for (const name of names) {
      const raw = src[name]
      /**
       * **先挡掉「没报」再 Number()**（F8）。`Number(null) === 0`、`Number('') === 0`、
       * `Number(false) === 0` —— 直接转会把「这次没报这个字段」静默写成「这次花了 0」，
       * 而 `lib/cost-ledger.js` 的契约是「0 与『没拿到』是两件事」：后者必须是 null，
       * 否则 `summary().unknown` 根本不计数，账本会系统性偏低且看不出来。
       * `0` 本身仍是合法值（网关真的报了 0），所以判据只排除"空/非数值"这几类。
       * 别名逐个试：某个键显式给 null 时继续看下一个别名（不同网关的字段名不同）。
       */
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

/** 发出请求的字符数（system + 各消息的 text 段）：本插件自己算得出来的那部分成本。 */
function requestChars(request) {
  let total = String(request?.system ?? '').length
  for (const message of request?.messages ?? []) {
    if (typeof message?.content === 'string') total += message.content.length
    else for (const part of message?.content ?? []) if (part?.type === 'text' && typeof part.text === 'string') total += part.text.length
  }
  return total
}

/**
 * 调 LLM 做抽取。硬参数：显式 reasoningEffort + 充足 maxTokens；
 * 若该模型不支持所请求的档位，退一步不带档位重试并记录降级原因。
 *
 * **返回值的 `attempts` 是成本账的唯一来源**（F4）：这个函数在档位自愈路径上会发**两次**
 * `llm.stream()`，两次都烧 token。调用方（`extractSession`）必须按 `attempts` 逐次记账，
 * 不能只看最后一次 —— 否则失败那次乃至成功那次里"被重试掉的那次"的 usage 会被静默丢掉，
 * 而 `lib/cost-ledger.js` 的契约是「一次 LLM 调用一行，取不到写 null，绝不漏记」。
 * `usage` 保留为**最后一次** attempt 的 usage（既有调用方的读法不变）；
 * `attempts` 为空只可能是"两次都在 `llm.stream()` 上同步抛错"（请求从未发出）。
 */
export async function callExtractLlm({ llm, route, request, config = EXTRACT_DEFAULTS, signal = null, log = () => {} }) {
  const cfg = { ...EXTRACT_DEFAULTS.distill, ...(config.distill ?? {}) }
  /**
   * 每次**真实发出**的 `llm.stream()` 一笔，按发生顺序；成本账按它逐条记。
   *
   * 「真实发出」的判据 = `llm.stream()` 成功返回了 stream。同步抛错说明一个字节都没发出去
   * （网关地址错 / 校验未过），这种请求不产生成本，因此**不登记**；
   * 一旦拿到 stream，后续无论正常结束还是迭代中抛错，都是一次已发出的调用 → 登记。
   */
  const attempts = []
  const attempt = async (withEffort) => {
    const options = {
      provider: route.provider,
      model: route.model,
      system: request.system,
      temperature: 0,
      messages: request.messages,
      maxTokens: cfg.maxTokens,
      ...(withEffort && cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}),
      ...(signal ? { signal } : {}),
    }
    const startedAt = Date.now()
    const effort = withEffort && cfg.reasoningEffort ? cfg.reasoningEffort : null
    const stream = llm.stream(options)
    const entry = { at: startedAt, effort, usage: null, error: null }
    attempts.push(entry)
    let text = ''
    /** 取最后一次**非空**的 usage：有的网关在末尾 finish 记录里才给，逐字段合并避免被后来的空值覆盖。 */
    let usage = null
    try {
      for await (const record of stream) {
        if (record?.type === 'text-delta' && typeof record.text === 'string') text += record.text
        const seen = pickUsage(record)
        if (seen) {
          usage = usage ?? { input: null, output: null, reasoning: null }
          for (const [key, value] of Object.entries(seen)) if (value !== null) usage[key] = value
        }
      }
      entry.usage = usage
      return { text, usage, at: startedAt, effort }
    } catch (error) {
      // 迭代中抛错：请求已发出、可能已计费。**抛错前已经取到的 usage 仍然算数**（不是猜的）；
      // 一个都没取到就留 null（不猜 0），由调用方记一行 null，`summary().unknown` 能数到。
      entry.usage = usage
      entry.error = String(error?.message ?? error)
      throw error
    }
  }
  const tryOnce = async (withEffort) => {
    try {
      // 展开 attempt 的结果：`{ text, usage, at, effort }`（见 attempt 的返回），别把整个对象塞进 text
      return { ...(await attempt(withEffort)) }
    } catch (error) {
      return { error: String(error?.message ?? error) }
    }
  }
  const first = await tryOnce(true)
  if (!first.error && first.text.trim() !== '') {
    return { ok: true, text: first.text, effort: cfg.reasoningEffort, degraded: null, usage: first.usage ?? null, attempts }
  }
  // 两条自愈路径：① 报"不支持该档位"；② 更隐蔽的一种——**档位不被网关认可时静默返回空正文**
  // （本机实测 off/none 只回 finish、无 text/reasoning）。两种都退回"不带档位"重试一次。
  const reason = first.error ? `不支持档位 ${cfg.reasoningEffort}（${first.error}）` : `档位 ${cfg.reasoningEffort} 下正文为空`
  log(`提取调用需退回默认档位（${reason}）`)
  const retry = await tryOnce(false)
  if (!retry.error && retry.text.trim() !== '') {
    return { ok: true, text: retry.text, effort: null, degraded: `${reason}，已退回默认档位`, usage: retry.usage ?? null, attempts }
  }
  if (retry.error) return { ok: false, error: retry.error, effort: null, degraded: null, usage: null, attempts }
  return { ok: false, error: '模型返回空正文（档位与默认档位均为空）', effort: null, degraded: null, usage: null, attempts }
}

/** 计失败与降级状态（写进 meta，`mem_status` 可见）。 */
export function recordExtractFailure(store, { reason, rawPrefix = null, config = EXTRACT_DEFAULTS }) {
  const cfg = { ...EXTRACT_DEFAULTS.distill, ...(config.distill ?? {}) }
  const failures = Number(store.getMeta('extract_failures', '0')) + 1
  store.setMeta('extract_failures', failures)
  store.setMeta('extract_last_failure', reason)
  store.setMeta('extract_last_failure_at', new Date().toISOString())
  store.setMeta('extract_last_raw_prefix', String(rawPrefix ?? '').trim() ? String(rawPrefix).slice(0, 500) : '(空输出)')
  if (cfg.degradeAfterFailures > 0 && failures >= cfg.degradeAfterFailures) {
    store.setMeta('extract_degraded', 'true')
  }
  return { failures, degraded: store.getMeta('extract_degraded', 'false') === 'true' }
}

/**
 * 手动复位降级状态（排障/换模型后的逃生口）：`dsh-mem extract --reset` 与 `mem_extract retry` 共用。
 * 只清两个 meta 键，不动任何记忆数据。
 */
export function resetExtractDegrade(store) {
  store.setMeta('extract_failures', 0)
  store.setMeta('extract_degraded', 'false')
  return { failures: 0, degraded: false }
}

export function recordExtractSuccess(store, { items, model, effort }) {
  store.setMeta('extract_failures', 0)
  store.setMeta('extract_degraded', 'false')
  store.setMeta('extract_last_success_at', new Date().toISOString())
  store.setMeta('extract_last_model', `${model}${effort ? `@${effort}` : ''}`)
  const total = Number(store.getMeta('extract_items_total', '0')) + items
  store.setMeta('extract_items_total', total)
}

/**
 * 抽取一条会话（活体转录或落盘日志由调用方提供转录）。
 * @returns {{ ok: boolean, queued?: number, skipped?: number, reason?: string }}
 */
export async function extractSession({ store, transcript, llm, route, sessionId = null, cwd = null, config = EXTRACT_DEFAULTS, signal = null, log = () => {}, enqueue = null, enqueueSkill = null, force = false }) {
  const cfg = { ...EXTRACT_DEFAULTS, ...config, distill: { ...EXTRACT_DEFAULTS.distill, ...(config.distill ?? {}) } }
  /**
   * 降级闸门（2026-10-30 修）：不再是终态。
   *   - `force: true`：调用方显式要求重试（`mem_extract retry=true`），直接放行；
   *   - 冷却到期：距上次失败超过 `degradeCooldownMinutes` 时放一次探针，并把计数清零；
   *   - 其余情况仍然跳过（省 token 的初衷不变）。
   */
  if (store.getMeta('extract_degraded', 'false') === 'true') {
    const cooled = (() => {
      const mins = Number(cfg.distill?.degradeCooldownMinutes ?? EXTRACT_DEFAULTS.distill.degradeCooldownMinutes)
      if (!(mins > 0)) return false
      const at = Date.parse(String(store.getMeta('extract_last_failure_at', '')))
      return Number.isFinite(at) && Date.now() - at >= mins * 60000
    })()
    if (!force && !cooled) {
      const why = cooled ? '' : '（可传 retry=true 强制重试一次）'
      return { ok: false, reason: `已降级（连续抽取失败），跳过本次${why}` }
    }
    if (cooled && !force) {
      // 冷却到期的探针：先清零，失败会重新累计并再次降级
      store.setMeta('extract_failures', 0)
      store.setMeta('extract_degraded', 'false')
    }
  }
  if (!llm || !route) return { ok: false, reason: '没有可用的模型路由' }
  const request = buildExtractRequest({ transcript, maxItems: cfg.maxItemsPerRun, tracks: cfg.tracks, mission: cfg.mission })
  const startedAt = Date.now()
  const res = await callExtractLlm({ llm, route, request, config: cfg, signal, log })
  /**
   * T3 记账点：蒸馏调用**成功与失败都记** —— 失败的调用同样烧了 token，漏记会让账本系统性偏低。
   * `input_chars` 是本插件算得出来的；`output_tokens` / `reasoning_tokens` 依赖宿主流里的 usage
   * 记录（形状无公开契约），取不到就是 null（见 `lib/cost-ledger.js` 的边界说明）。
   *
   * **口径（F4）：一次真实 `llm.stream()` 一行，不是一次 `extractSession` 一行。**
   * 档位自愈路径会发两次请求（`callExtractLlm` 的 `attempts`），两次都计费；旧实现只记最后一
   * 次的 usage，恰好在"不得少记"这条声明下少记。所以这里按 `attempts` 逐条写行：
   *   - `at` 取**该次调用**的发出时刻（不是整段的 `startedAt`，否则两行时间不可区分）；
   *   - `input_chars` 每次都是同一个请求的长度 —— 发两次就是两倍输入，逐行计是唯一诚实的口径；
   *   - 抛错的那次也记一行，`output_tokens` / `reasoning_tokens` 为 null（请求已发出，可能已计费，
   *     取不到 usage 就写 null 让 `summary().unknown` 数得到，绝不猜 0）。
   * `attempts` 为空 = 两次都在 `llm.stream()` 上同步抛错（一个字节都没发出去，没有可记的成本），
   * 此时退回"一次一行"记一次缺席的失败 —— 与改造前同口径，`unknown` 里仍能看出这次失败。
   */
  const calls = Array.isArray(res.attempts) && res.attempts.length > 0 ? res.attempts : [{ at: startedAt, usage: res.usage ?? null }]
  for (const call of calls) {
    recordCost(store, {
      at: call.at ?? startedAt,
      provider: route.provider,
      model: route.model,
      layer: 'extract',
      input_chars: requestChars(request),
      output_tokens: call.usage?.output ?? null,
      reasoning_tokens: call.usage?.reasoning ?? null,
    })
  }
  if (!res.ok) {
    const state = recordExtractFailure(store, { reason: res.error, config: cfg })
    return { ok: false, reason: `模型调用失败：${res.error}`, failures: state.failures, degraded: state.degraded }
  }
  const parsed = parseExtraction(res.text, { tracks: cfg.tracks, maxItems: cfg.maxItemsPerRun })
  if (!parsed.ok) {
    const state = recordExtractFailure(store, { reason: parsed.reason, rawPrefix: parsed.rawPrefix, config: cfg })
    return { ok: false, reason: parsed.reason, failures: state.failures, degraded: state.degraded }
  }

  // 一律进待确认队列（零直写）：enqueue 由调用方注入 writer.writeMemory（force=false）。
  let queued = 0
  let skipped = 0
  const results = []
  for (const item of parsed.items) {
    const outcome = enqueue
      ? enqueue(item)
      : { status: 'queued' }
    results.push({ item, outcome })
    if (outcome?.status === 'queued' || outcome?.status === 'queued-duplicate') queued += 1
    else skipped += 1
  }
  // 技能候选（自进化审查）：同样零直写，只进待确认队列，人工采纳后才写入技能库
  let skillQueued = 0
  for (const cand of parsed.skills ?? []) {
    const outcome = enqueueSkill
      ? enqueueSkill(cand)
      : { status: 'queued' }
    if (outcome?.status === 'queued' || outcome?.status === 'queued-duplicate') skillQueued += 1
  }
  recordExtractSuccess(store, { items: parsed.items.length, model: route.model, effort: res.effort })
  return { ok: true, queued, skipped, skillQueued, items: parsed.items, skills: parsed.skills ?? [], results, degraded: res.degraded, model: route.model, effort: res.effort }
}

/**
 * 判断哪些会话该跑提取（设计 §5.3 触发矩阵的"空闲"与"长会话兜底"两支）。
 *
 * ⚠️ max-wait 的基准**不能**用 `sessions.last_seen`：它是每次活动都刷新的"最近活动时间"，
 * 于是一个一直在用的会话永远够不到 30 分钟 → 「长会话兜底」形同虚设（实测：跑了 100 分钟
 * 的会话 turns_processed=0、一次都没被自动提取，用户看到的就是"本会话生成的待确认写不进来"）。
 * 正确基准：上次提取时间（DB）> 本进程首次观察到该会话的时间（`state.firstSeen`）> last_seen。
 * @param {{ store: any, live: Map<string,{lastSeen:number, seq:number, turns:number, firstSeen?:number}>, config?: object, now?: number }} deps
 */
export function planAutoExtract({ store, live = new Map(), config = EXTRACT_DEFAULTS, now = Date.now() }) {
  const cfg = { ...EXTRACT_DEFAULTS, ...config }
  if (cfg.auto === false) return []
  const due = []
  for (const [sessionId, state] of live.entries()) {
    const row = store.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId)
    const cursor = row?.ingest_cursor ?? 0
    const newTurns = Math.max(0, (state.turns ?? 0) - (row?.turns_processed ?? 0))
    if (state.seq <= cursor) continue
    const idleMs = now - (state.lastSeen ?? 0)
    // 从未提取过时以"首次观察到该会话的时间"为基准（老状态没有 firstSeen 才退回 last_seen）
    const baseline = row?.last_extract_at ?? state.firstSeen ?? row?.last_seen ?? now
    const waitedMs = now - baseline
    const byIdle = idleMs >= cfg.idleMinutes * 60000
    const byMaxWait = waitedMs >= cfg.maxWaitMinutes * 60000 && newTurns >= cfg.minTurns
    if (!byIdle && !byMaxWait) continue
    if (newTurns < cfg.minTurns) continue
    due.push({ sessionId, reason: byIdle ? 'idle' : 'max-wait', cursor, seq: state.seq, newTurns })
  }
  return due
}

/** 记录一次提取完成（游标前移，供断点续做）。 */
export function markExtracted({ store, sessionId, cursor, scope = null, title = null, turns = null }) {
  const row = store.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId)
  const now = Date.now()
  if (row) {
    store.db
      .prepare('UPDATE sessions SET ingest_cursor = ?, scope = COALESCE(?, scope), title = COALESCE(?, title), last_extract_at = ?, turns_processed = COALESCE(?, turns_processed) WHERE id = ?')
      .run(cursor, scope, title, now, turns, sessionId)
  } else {
    store.db
      .prepare('INSERT INTO sessions (id, scope, ingest_cursor, last_seen, title, last_extract_at, turns_processed) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sessionId, scope, cursor, now, title, now, turns ?? 0)
  }
}

export function noteSessionActivity({ store, sessionId, scope = null, seq = 0, turns = 0 }) {
  const row = store.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId)
  const now = Date.now()
  if (row) {
    store.db
      .prepare('UPDATE sessions SET last_seen = ?, scope = COALESCE(?, scope) WHERE id = ?')
      .run(now, scope, sessionId)
  } else {
    store.db
      .prepare('INSERT INTO sessions (id, scope, ingest_cursor, last_seen, title) VALUES (?, ?, 0, ?, NULL)')
      .run(sessionId, scope, now)
  }
}
