/**
 * dsh-memory-core —— dsh 插件入口（M1：工具面接入）。
 *
 * 支持的最新 dsh：`0.1.5-rc.1`（npm `latest`）。接线只用**官方文档化的扩展点**，
 * 且全部走"探测 + 降级"：
 *   - `inject = ['tools']`：唯一硬依赖（工具注册必需）。**可选服务一律不写进 inject**，
 *     改用 `ctx.get(name)` 探测——旧插件的教训是 inject 里放 headless 不存在的服务
 *     会让整棵插件树加载失败（设计 §4.3 故障隔离）。
 *   - 缺 `@deepseek-ai/dsh-tools` 依赖也行：工具以**原始 JSON Schema 定义**注册。
 *
 * 阶段：M1（`mem_search` / `mem_get` / `mem_diag` / `mem_status`）。
 * M2 起接注入（常驻段 + 按轮卡片），M3 起接写入/提取/待确认。
 * 设计意图的实际载体是 `README.md`（唯一权威的现状描述）与 `docs/`
 * （`DESIGN-ROFM-ALIGN-v1.md` 记参考轮的设计理由与逐项落点，`CHANGELOG-LOCAL.md` 记文档与代码的对账）。
 * 历史上这里引用的 `DESIGN.md §16` 在仓库与 git 全历史里都不存在，别再照它找。
 */
import { mkdirSync } from 'node:fs'
import { closeDb, latestBackup, migrate, openDb, quickCheck } from './db.js'
import { installApi } from './api.js'
import { EVOLVE_DEFAULTS, WriteWatchdog } from './evolution.js'
import { EXTRACT_DEFAULTS, extractSession, markExtracted, noteSessionActivity, routeOf } from './extract.js'
import { health } from './health.js'
import { probeHost } from './host.js'
import { InjectionLedger, humanText, renderRecallSection, renderResidentSection, renderSkeletonSection } from './inject.js'
import { renderRecentSection } from './recent.js'
import { extractNodes, pruneNodes, upsertNodes } from './skeleton.js'
import { backupDir, dataDir, dbPath as defaultDbPath, deriveEntryId, projectHash, scopeForProject, sha1 } from './paths.js'
import { PromptManager } from './prompts.js'
import { Recall } from './recall.js'
import { SkillManager } from './skills.js'
import { TodoManager } from './todos.js'
import { readTranscript, renderTranscript } from './session-log.js'
import { getSessionMode, isCaptureDisabled } from './session-modes.js'
import { Store } from './store.js'
import { buildTools } from './tools.js'
import { createBenchControl, registerBenchService } from './bench-control.js'
import * as writerModule from './writer.js'
import { runTickOnce } from './tick.js'
import { REVIEW_DEFAULTS, runReview, approveReviewSuggestion, approveAbstractSuggestion, createAbstractSuggestion } from './review.js'
import { purifierSnapshot, bumpReadCount, PURIFIER_WINDOW_DAYS } from './purifier-stats.js'
import { archiveUnit, supersedeUnit, restoreUnit } from './unit-lifecycle.js'

export { clearSessionMode, getSessionMode, isCaptureAllowed, isCaptureDisabled, isRecallDisabled, listSessionModes, metaKeyFor as sessionModeMetaKey, parseSessionMode, setSessionMode, SESSION_MODE_DIMS, SESSION_MODE_META_PREFIX, SESSION_MODE_VALUES } from './session-modes.js'

export const name = 'memory-core'
export const inject = ['tools']

// ── 声明式配置（T1）────────────────────────────────────────────────────────
//
// 为什么手写而不是 `@deepseek-ai/schemastery`（路线与理由）：
//   ① `package.json` 里**没有任何 dependencies**（刻意的设计：不声明 peerDependencies，
//      避免 pnpm 安装期去拉宿主包，见 package.json 的 `dsh.supported.note`）；
//   ② 本仓没有 `node_modules`，`node --test test/` 在仓根直接跑 —— 一旦 `import
//      '@deepseek-ai/schemastery'`，测试环境立刻 MODULE_NOT_FOUND；
//   ③ 宿主真正用到的接口很窄：cordis 的 `resolveConfig()` 只做
//      `runtime.Config['~standard'].validate(config)`（Standard Schema v1），
//      拿 `{ value }` 或 `{ issues }`，异步直接拒绝。所以手写一个 `~standard` 对象
//      就满足宿主约定，**不需要**新增依赖。
//
// 设计取舍（三条，都是为了不把"校验"变成新的静默失败源）：
//   1. **只覆盖最贵的 6 组键**：`db` / `extract` / `recall` / `skeleton` / `evolve` / `review`。
//      其中 `extract.*` 是会话提取的模型调用（每次提取一次补全），`review.*` 是后台质量评审
//      （每次评审最多 gate + full 两次调用，受 `dailyBudget` 约束，且只产生 pending 建议），
//      `recall.maxCorpusDocs` 决定每次检索扫多少行，`evolve.intervalMinutes` 决定后台巡演频率。
//      键名**逐字对齐现有代码读取的键**（`config.extract.maxMessages` 等），一律不重命名。
//   2. **未声明的键：原样保留 + 一条 warn，绝不丢弃**。这条是刻意的：本 schema 故意只覆盖 6 组，
//      `residentOrder` / `recent.enabled` / `prompts.seed` /
//      `skillsDir` / `writeGuard` / `extract.distill.*` 等**代码真的在读**的键都在 schema 之外
//      （`grep -n "config\.review\|config\.residentOrder" lib/index.js`）。把"未声明"实现成"丢弃"
//      等于一次性删掉这些功能 —— 与"校验"的目的正好相反。
//   3. **非法值收敛，不抛**：类型错 → 回默认，越界 → 夹到边界，然后 warn。
//      `Config['~standard'].validate` 因此**永远不返回 issues**（issues 会让 cordis 抛
//      ValidationError → 整棵插件树加载失败）。配置写错不该让用户失去记忆能力。
const CONFIG_WARN_LIMIT = 50

/**
 * 不许被"原样保留"的键（原型污染面）：配置可能来自 JSON/yml 反序列化，
 * `JSON.parse('{"__proto__":{"x":1}}')` 会产生一个**自有** `__proto__` 属性，
 * 直接写进归一结果就等于改了归一结果的原型（下游 `config.xxx` 全部受影响）。
 * 这类键不是"未声明的用户配置"，是攻击面 —— 丢掉 + 告警，代价为零。
 */
const UNSAFE_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 6 组声明键的默认值（**单一事实源**：`cordis.patch.yml` 的 config 块必须与之一致，有测试钉住）。 */
export const CONFIG_DEFAULTS = Object.freeze({
  // 事实源库路径。null = `$DSH_HOME/memory-core/mem.db`（由 lib/paths.js 的 dbPath() 决定）。
  db: null,
  // 会话提取：**唯一会调 LLM 的一环**，最贵的配置面。
  extract: Object.freeze({
    enabled: true,
    auto: true,
    idleMinutes: 3,
    minTurns: 2,
    maxWaitMinutes: 30,
    maxMessages: 200,
    maxItemsPerRun: 8,
    maxTranscriptChars: 12000,
  }),
  // 召回：`maxCorpusDocs` 决定 C2/C3 通道扫多少行；`decayConfidence` 是读时折价（0=关闭）。
  recall: Object.freeze({ maxCorpusDocs: 20000, decayConfidence: 0, persistSeen: true }),
  // 会话骨架抽取（每回合关闭时跑一次，纯机械、零模型调用）。
  skeleton: Object.freeze({ enabled: true, maxMessages: 20 }),
  // 后台演化巡演（默认 30 分钟一次）。
  evolve: Object.freeze({ enabled: true, intervalMinutes: 30 }),
  // 质量评审（P1）：默认开启，但只产生 pending 建议 —— 任何模式都不改 units，人工批准才应用。
  // `dryRun` 是安全声明（固定 suggest-only），不是自动执行开关；`dailyBudget` 是每天真实 LLM 调用次数上限。
  review: Object.freeze({
    enabled: true,
    dryRun: true,
    dailyBudget: 20,
    batchSize: 8,
    staleDays: 30,
    autoArchiveDays: 14,
    allowModelDecide: false,
  }),
})

/**
 * 声明式 schema（机器可读）：`{ 键: { type, default, fields? } }`。
 * `fields` 里每项可带 `min` / `max`；校验循环直接读它，**不在别处内联判定**。
 */
export const CONFIG_SCHEMA = Object.freeze({
  db: { type: 'string', nullable: true, default: null, note: '事实源库路径；null = $DSH_HOME/memory-core/mem.db' },
  extract: {
    type: 'object',
    default: CONFIG_DEFAULTS.extract,
    note: '会话提取（唯一会调 LLM 的一环）',
    fields: {
      enabled: { type: 'boolean', default: true, note: '总开关；false = 完全不提取' },
      auto: { type: 'boolean', default: true, note: '空闲/压缩前自动提取；false = 只能手动 mem_extract' },
      idleMinutes: { type: 'number', min: 0, max: 1440, default: 3, note: '会话空闲多少分钟算结束' },
      minTurns: { type: 'integer', min: 1, max: 1000, default: 2, note: '至少多少新轮次才值得提取' },
      maxWaitMinutes: { type: 'number', min: 1, max: 10080, default: 30, note: '长会话兜底：一直活跃也最多等这么久' },
      maxMessages: { type: 'integer', min: 1, max: 2000, default: 200, note: '单批最多处理多少条消息（游标切片）' },
      maxItemsPerRun: { type: 'integer', min: 1, max: 100, default: 8, note: '单次提取最多产出多少条候选' },
      maxTranscriptChars: { type: 'integer', min: 1000, max: 200000, default: 12000, note: '转录字符上限（直接决定 prompt 成本）' },
    },
  },
  recall: {
    type: 'object',
    default: CONFIG_DEFAULTS.recall,
    note: '五通道召回',
    fields: {
      maxCorpusDocs: { type: 'integer', min: 1, max: 1000000, default: 20000, note: 'C2/C3 通道覆盖的最大语料条数' },
      decayConfidence: { type: 'number', min: 0, max: 1, default: 0, note: '读时折价；0 = 关闭，与接线前逐位等价' },
      persistSeen: { type: 'boolean', default: true, note: '注入账本的 seen 水位是否持久化' },
    },
  },
  skeleton: {
    type: 'object',
    default: CONFIG_DEFAULTS.skeleton,
    note: '会话骨架抽取（零模型调用）',
    fields: {
      enabled: { type: 'boolean', default: true },
      maxMessages: { type: 'integer', min: 1, max: 500, default: 20, note: '从最近多少条消息里抽骨架' },
    },
  },
  evolve: {
    type: 'object',
    default: CONFIG_DEFAULTS.evolve,
    note: '后台演化巡演（强化/对账/衰减/产物）',
    fields: {
      enabled: { type: 'boolean', default: true },
      intervalMinutes: { type: 'number', min: 1, max: 1440, default: 30, note: '巡演间隔（分钟）' },
    },
  },
  review: {
    type: 'object',
    default: CONFIG_DEFAULTS.review,
    note: '质量评审（只产生 pending 建议，任何模式都不改 units）',
    fields: {
      enabled: { type: 'boolean', default: true, note: '演巡回演里的质量评审开关（只写建议，不自动应用）' },
      dryRun: { type: 'boolean', default: true, note: '安全声明：固定 suggest-only（任何取值都不自动改 units）' },
      dailyBudget: { type: 'integer', min: 0, max: 200, default: 20, note: '每天真实 LLM 调用次数上限（gate/full 每次尝试都算）' },
      batchSize: { type: 'integer', min: 1, max: 50, default: 8, note: '单次巡演最多处理多少候选' },
      staleDays: { type: 'integer', min: 1, max: 365, default: 30, note: '时钟兜底重新评审间隔（天）' },
      autoArchiveDays: { type: 'integer', min: 0, max: 365, default: 14, note: '超期 pending 建议自动归档天数（0 = 不清扫）' },
      allowModelDecide: { type: 'boolean', default: false, note: '是否允许模型经 mem_review 批准建议（默认仅人工）' },
    },
  },
})

/** 值的可读描述（告警文案用；`null`/数组/对象都给出人类能懂的名字）。**绝不抛**（BigInt / 循环引用也不许把校验带崩）。 */
function describeValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  if (value === undefined) return 'undefined'
  if (typeof value === 'number' && !Number.isFinite(value)) return `非有限数(${value})`
  let shown
  try {
    shown = JSON.stringify(value)
  } catch {
    shown = undefined
  }
  return `${typeof value}(${String(shown ?? value).slice(0, 40)})`
}

/**
 * 单值归一：类型错 → 默认；越界 → 夹到边界；两者都留一条 warn。
 * **判定只在这里**（`git grep` 里 `config` 判定不该出现在 yml/patch 中）。
 */
function normalizeConfigValue(name, value, spec, emit) {
  const fallback = spec.default
  if (spec.type === 'boolean') {
    if (typeof value === 'boolean') return value
    emit(`\`${name}\` 应为 boolean，收到 ${describeValue(value)}；已回落默认 ${JSON.stringify(fallback)}`)
    return fallback
  }
  // number / integer
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    emit(`\`${name}\` 应为${spec.type === 'integer' ? '整数' : '有限数'}，收到 ${describeValue(value)}；已回落默认 ${JSON.stringify(fallback)}`)
    return fallback
  }
  let n = value
  if (spec.type === 'integer' && !Number.isInteger(n)) {
    emit(`\`${name}\` 应为整数，收到 ${describeValue(value)}；已取整为最接近的整数`)
    n = Math.round(n)
  }
  if (spec.min !== undefined && n < spec.min) {
    emit(`\`${name}\` 小于下界 ${spec.min}（收到 ${value}）；已夹到 ${spec.min}`)
    return spec.min
  }
  if (spec.max !== undefined && n > spec.max) {
    emit(`\`${name}\` 大于上界 ${spec.max}（收到 ${value}）；已夹到 ${spec.max}`)
    return spec.max
  }
  return n
}

/**
 * 归一化插件配置。**纯函数**：不读库、不碰宿主，只做"声明键收敛 + 未声明键保留"。
 *
 * @param {any} raw 宿主/单测传进来的原始配置（任何形状都接受，绝不抛）
 * @param {{ warn?: (msg: string) => void }} [options] 告警出口（单测传收集器即可静音）
 * @returns {{ config: object, warnings: string[] }}
 */
export function validateConfig(raw = {}, { warn = (msg) => console.warn(msg) } = {}) {
  const warnings = []
  const emit = (message) => {
    if (warnings.length >= CONFIG_WARN_LIMIT) return
    warnings.push(message)
    if (warnings.length === CONFIG_WARN_LIMIT) {
      try {
        warn(`[memory-core] config: 告警超过 ${CONFIG_WARN_LIMIT} 条，后续同类告警已省略`)
      } catch {
        /* 告警通道坏了不影响归一 */
      }
      return
    }
    try {
      warn(`[memory-core] config: ${message}`)
    } catch {
      /* 忽略 */
    }
  }

  let input = raw
  if (input === null || input === undefined) {
    input = {}
  } else if (typeof input !== 'object' || Array.isArray(input)) {
    emit(`配置顶层应为对象，收到 ${describeValue(input)}；已整体按默认值处理`)
    input = {}
  }

  const config = {}
  // ① 未声明的顶层键：原样保留 + warn（理由见文件头注释第 2 条）
  for (const key of Object.keys(input)) {
    if (Object.prototype.hasOwnProperty.call(CONFIG_SCHEMA, key)) continue
    if (UNSAFE_CONFIG_KEYS.has(key)) {
      emit(`配置键 \`${key}\` 属于原型污染面，已丢弃`)
      continue
    }
    config[key] = input[key]
    emit(`未声明的配置键 \`${key}\` 已原样保留（本 schema 只校验 ${Object.keys(CONFIG_SCHEMA).join(' / ')}）`)
  }

  // ② db：字符串或 null
  const rawDb = input.db
  if (rawDb === undefined || rawDb === null) {
    config.db = CONFIG_DEFAULTS.db
  } else if (typeof rawDb === 'string' && rawDb.trim().length > 0) {
    config.db = rawDb
  } else {
    emit(`\`db\` 应为非空字符串或 null，收到 ${describeValue(rawDb)}；已回落默认（$DSH_HOME/memory-core/mem.db）`)
    config.db = CONFIG_DEFAULTS.db
  }

  // ③ 五组对象键：声明字段归一 + 未声明子键原样保留
  for (const [group, groupSpec] of Object.entries(CONFIG_SCHEMA)) {
    if (group === 'db') continue
    const groupsDefault = CONFIG_DEFAULTS[group]
    const rawGroup = input[group]
    if (rawGroup === undefined || rawGroup === null) {
      config[group] = { ...groupsDefault }
      continue
    }
    if (typeof rawGroup !== 'object' || Array.isArray(rawGroup)) {
      emit(`\`${group}\` 应为对象，收到 ${describeValue(rawGroup)}；已整组回落默认值`)
      config[group] = { ...groupsDefault }
      continue
    }
    const merged = {}
    for (const field of Object.keys(groupSpec.fields)) {
      const fieldSpec = groupSpec.fields[field]
      const name = `${group}.${field}`
      if (!Object.prototype.hasOwnProperty.call(rawGroup, field) || rawGroup[field] === undefined) {
        merged[field] = fieldSpec.default
        continue
      }
      merged[field] = normalizeConfigValue(name, rawGroup[field], fieldSpec, emit)
    }
    for (const key of Object.keys(rawGroup)) {
      if (Object.prototype.hasOwnProperty.call(groupSpec.fields, key)) continue
      if (UNSAFE_CONFIG_KEYS.has(key)) {
        emit(`配置键 \`${group}.${key}\` 属于原型污染面，已丢弃`)
        continue
      }
      merged[key] = rawGroup[key]
      emit(`未声明的配置键 \`${group}.${key}\` 已原样保留（${group} 只校验 ${Object.keys(groupSpec.fields).join(' / ')}）`)
    }
    config[group] = merged
  }

  return { config, warnings }
}

/**
 * 宿主 cordis 插件约定：`Config` 是一个 Standard Schema v1 对象。
 * cordis 的 `resolveConfig()` 只做 `Config['~standard'].validate(raw)` → `{ value }` / `{ issues }`。
 *
 * 这里**永远返回 `{ value }`**：非法值已在 `validateConfig` 里收敛，不返回 issues 就不会让
 * cordis 抛 ValidationError 把整棵插件树带下去。
 *
 * **这一路刻意不告警**（F9）：宿主会先用 schema 解析配置（`resolveConfig`），再把解析结果交给
 * `apply()`，而 `apply()` 自己要归一一次。两处都 `console.warn` 的话，同一批未声明键每次加载
 * 各告警 2 遍，直接打穿"每键一条"的告警预算（`CONFIG_WARN_LIMIT`），也让"配置有问题"这件事
 * 看起来比实际严重一倍。
 * 告警的唯一出口因此是 `apply()`——配置**真正生效**的那一刻（也是唯一能保证只发生一次的地方：
 * 声明面可能被宿主反复调用，例如热重载/面板预校验）。归一语义两边完全一致，只是安静一路。
 */
export const Config = Object.freeze({
  '~standard': Object.freeze({
    version: 1,
    vendor: 'dsh-memory-core',
    validate: (value) => ({ value: validateConfig(value, { warn: () => {} }).config }),
  }),
})

export { Store } from './store.js'
export { Recall, createRecall } from './recall.js'
export { buildTools, scopeForExec } from './tools.js'
export { InjectionLedger, renderResidentSection, renderRecallSection, renderSkeletonSection, estimateTokens, humanText } from './inject.js'
export { renderRecentSection, RECENT_DEFAULTS, RECENT_HEADER } from './recent.js'
export { extractNodes, classifyText, nodeLines, upsertNodes, loadNodes, pruneNodes, skeletonStats, NODE_KINDS } from './skeleton.js'
export { readTranscript, readTranscriptFromLog, renderTranscript, findSessionLog, decompressMultiFrame } from './session-log.js'
export { scanSecrets, scanInjection, INJECTION_PATTERNS, normalizeOccurredAt, writeMemory, approveSuggestion, rejectSuggestion, archiveSuggestion, restoreSuggestion, sweepSuggestions, relate, similarity, NOT_WHEN_MAX, validateNotWhen, validateCorrects, checkPortability } from './writer.js'
export { PromptManager, expandVars, sanitizeSnapshotBody, DEFAULT_CATEGORIES } from './prompts.js'
export { EVOLVE_DEFAULTS, runEvolution, reinforce, decay, reconcile, abstractCluster, WriteWatchdog } from './evolution.js'
export { REVIEW_DEFAULTS, runReview, approveReviewSuggestion, approveAbstractSuggestion, createAbstractSuggestion } from './review.js'
export { purifierSnapshot, bumpReadCount, PURIFIER_WINDOW_DAYS } from './purifier-stats.js'
export { archiveUnit, supersedeUnit, restoreUnit } from './unit-lifecycle.js'
export { runTickOnce } from './tick.js'
export { installApi } from './api.js'
export { TodoManager, stampTodoLine } from './todos.js'
export { SkillManager, parseSkill, setFrontmatterFlag } from './skills.js'
export * as extract from './extract.js'
export { probeHost, detectHostVersion, SUPPORTED_DSH } from './host.js'
export { health } from './health.js'
export { importLegacy, inferKind } from './legacy-import.js'
export { extractEntities, normalizeEntity, entityMatches } from './entities.js'
export { exportSnapshot, diffSnapshot } from './snapshot.js'
export { tokenize, tokensField, ftsQuery } from './tokens.js'
export { parseEntry, parseFile, renderEntries, splitEntries } from './markdown.js'
export { mapProjectHashes } from './scan-cwds.js'

/**
 * 打开事实源库（不抛：失败降级为内存库并在状态里说明，见设计 §4.3）。
 * @param {{ db?: string }} [config]
 */
export function openStore(config = {}) {
  const path = config.db ?? defaultDbPath()
  try {
    mkdirSync(dataDir(), { recursive: true })
    const db = openDb(path)
    migrate(db)
    const store = new Store(db)
    return { ok: true, store, db, path, degraded: false }
  } catch (error) {
    try {
      const db = openDb(':memory:')
      migrate(db)
      const store = new Store(db)
      return { ok: false, store, db, path: ':memory:', degraded: true, error: error.message }
    } catch (fatal) {
      return { ok: false, store: null, db: null, path: ':memory:', degraded: true, error: fatal.message }
    }
  }
}

/** 读 meta 里的 JSON（缺失/坏数据返回 null，绝不抛）。 */
function safeJsonMeta(store, key) {
  try {
    const raw = store.getMeta(key, null)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/**
 * 提取产物 → writeMemory 的 input（会话提取路径唯一的字段映射点）。
 *
 * occurredAt 必须在这里透传：抽取侧判出的"事件发生时间"只有落库这一步能记住它，
 * 漏掉它整条时间维度链路就白做（t2 的 units.occurred_at 列与 item.occurredAt 都已就绪）。
 * 空值显式给 null（写 NULL，不写 0）—— 调用方（lib/extract.js）已把非法值归一成 null。
 */
export function extractItemToInput(item = {}, { sessionId = null, reason = 'manual' } = {}) {
  return {
    content: item.content,
    track: item.track,
    kind: item.kind,
    alias: item.aliases,
    ent: item.entities,
    occurredAt: item.occurredAt ?? null,
    // P0/P1：抽取侧的不适用条件与「明确更正的旧记忆 id」在这里透传（writeMemory 主字段名是 corrects；
    // 抽取产物用 `corrects`，也兼容调用方直接给 `correctsId`）。
    notWhen: item.notWhen ?? null,
    corrects: item.corrects ?? item.correctsId ?? null,
    source: `extract:${sessionId ?? 'session'}#${reason}`,
  }
}

/**
 * 把会话 cwd 同步进 `projects` 表（`hash=projectHash(cwd)` → `cwd`）。
 *
 * 为什么必须在这里维护（复审 B1）：跨项目可移植性门禁（`checkPortability`）在批准/改写/提级时
 * 只能凭 `project:<hash>` 作用域去 `projects` 表反查来源项目 cwd。旧实现只有 `legacy-import`
 * 与 `scope-remap` 会写这张表；正常会话跟踪只写 `sessions.scope`，于是运行期的
 * `promote-suggest` 批准永远查不到路径 → 门禁静默放行。正常会话首次 flush / 提取时记下 cwd
 * 即可让门禁真正生效。失败不影响主流程（返回 false，不抛）。
 */
export function rememberProjectCwd(store, cwd) {
  if (!store || typeof store.putProject !== 'function') return false
  if (typeof cwd !== 'string' || !cwd.trim()) return false
  try {
    store.putProject({ hash: projectHash(cwd), cwd })
    return true
  } catch {
    return false
  }
}

/**
 * 抽取产物入队前的 `corrects` 降级（复审 m11）。
 *
 * LLM 抽取可能给出不存在 / 已归档 / 格式非法 / 自指 / 成环的旧记忆 id；若原样交给
 * `writeMemory`，`validateCorrects` 会让整条写入 `rejected` —— 一条幻觉 id 连带丢掉整条
 * 有价值的抽取内容。这里在入队前逐条校验（复用 `writer.validateCorrects`，`fromId` 取本条
 * 内容按写入规则将派生的 unit id 以识别自指/成环）：合法则保留，非法则把 `corrects`
 * （及别名 `correctsId`）置 null，其余字段原样保留。返回新对象，不突变入参。
 */
export function sanitizeExtractedCorrects(store, item = {}, { cwd = null } = {}) {
  if (!item || typeof item !== 'object') return item
  const raw = item.corrects ?? item.correctsId ?? null
  if (raw === null || raw === undefined || raw === '') return { ...item, corrects: null, correctsId: null }
  const track = typeof item.track === 'string' && item.track ? item.track : 'memory'
  let selfId = null
  try {
    const scope = writerModule.resolveScope({ cwd, scope: typeof item.scope === 'string' && item.scope ? item.scope : null, track })
    selfId = deriveEntryId(track, scope, String(item.content ?? '').trim())
  } catch {
    selfId = null
  }
  let checked = { ok: false }
  try {
    checked = writerModule.validateCorrects(store, { fromId: selfId, targetId: raw })
  } catch {
    checked = { ok: false }
  }
  if (checked && checked.ok === true && typeof checked.value === 'string' && checked.value) {
    return { ...item, corrects: checked.value, correctsId: checked.value }
  }
  return { ...item, corrects: null, correctsId: null }
}

/**
 * 把插件级 config 归一成 `Recall` 的配置对象（P1-1 的 B1 修复）。
 *
 * `Recall` 的配置形状是 `{ ...通道, evidence: {...} }`，而插件配置把检索参数放在 `recall` 下。
 * 早先只传 `config.recall`，于是写在插件根部（与 `recall` 平级）的 `evidence.requireTwoChannel`
 * **永远读不到** —— 又一个"文档承诺、代码不认"的假开关（与 §0.4 同型）。
 * 现在两种写法都接受：`recall.evidence` 优先，根部 `evidence` 作为兜底并入。
 */
export function recallConfigOf(config = {}) {
  const recall = { ...(config.recall ?? {}) }
  const rootEvidence = config.evidence
  if (rootEvidence && typeof rootEvidence === 'object') {
    recall.evidence = { ...(rootEvidence ?? {}), ...(recall.evidence ?? {}) }
  }
  return recall
}

/**
 * 按会话单飞（P0-1b）：同一会话的提取不并发，**不同会话互不阻塞**。
 *
 * 旧实现是全局 `Set` + `size > 0`：多项目同时空闲时，第二个会话的提取被静默拒掉，
 * 直到下一轮 tick（60 秒）才可能轮到 —— 而报错文案还写着"单会话单任务"。
 * 抽成独立函数是为了能被单测钉住（装配闭包里那段没法直接测）。
 */
export function createInflight() {
  const running = new Map()
  return {
    has(key) {
      return running.has(key ?? '(none)')
    },
    size() {
      return running.size
    },
    run(key, fn, { force = false } = {}) {
      const k = key ?? '(none)'
      if (running.has(k) && !force) {
        return Promise.resolve({ ok: false, reason: '该会话已有提取任务在跑（同会话单任务）' })
      }
      const task = Promise.resolve()
        .then(fn)
        .catch((error) => ({ ok: false, reason: String(error?.message ?? error) }))
        .finally(() => running.delete(k))
      running.set(k, task)
      return task
    },
    drain() {
      return Promise.all([...running.values()]).catch(() => {})
    },
  }
}

/**
 * 构造注入账本（P0-4 的装配点，单独导出以便测试钉住"生产路径真的把 store 传进去了"）。
 *
 * 为什么值得单独一个函数：`seen` 水位持久化**写对了但没接线**时，功能会静默失效，
 * 而所有单测都手工 `new InjectionLedger({ store })`，照样全绿 —— 与 §0.4 那三个
 * 「声明了但没人读」的死配置属于同一类失败模式。
 */
export function buildLedger({ store = null, config = {} } = {}) {
  return new InjectionLedger({ store, persistSeen: config?.recall?.persistSeen !== false })
}

/**
 * dsh 插件装配。
 * @param {any} ctx cordis context
 * @param {{ db?: string, recall?: object, tools?: boolean, verbose?: boolean, extract?: object, review?: object }} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  /**
   * 配置先归一（T1）：声明键收敛到合法值，未声明键原样保留。
   * 这一步必须在**任何**下游读取之前 —— 否则 `maxCorpusDocs: 'abc'` 这类值会一路带到
   * `Corpus` 的 `NaN` 切片里；而 `Config['~standard']` 只是给宿主看的声明面，
   * **不接线就等于又一个"声明了但没人读"的假配置**（本仓反复踩过的同型失败）。
   * 归一后的形状与改造前逐键兼容：合法配置的输出与输入等值，省略的键补默认值。
   *
   * **告警只在这里发生**（F9）：`Config['~standard'].validate` 是宿主的声明面、可能被反复调用，
   * 那边一律静默；这里是被调一次、配置真正生效的地方，所以归一的 warn 全部从这里出。
   */
  const config = validateConfig(rawConfig, { warn: (msg) => console.warn(msg) }).config
  const host = probeHost(ctx)
  if (config.verbose) {
    console.log(
      `[memory-core] 宿主 dsh ${host.version ?? '未知'}（声明支持 ${host.supported}，兼容 ${host.compatible === null ? '未知' : host.compatible ? '✓' : '✗'}）；能力 ${Object.entries(host.caps)
        .map(([k, v]) => `${k}=${v ? '✓' : '✗'}`)
        .join(' ')}`,
    )
  }

  const opened = openStore(config)
  if (!opened.store) {
    console.warn(`[memory-core] 事实源库不可用，插件进入空转（不影响宿主）：${opened.error}`)
    return
  }
  if (opened.degraded) {
    console.warn(`[memory-core] 事实源库打开失败，已降级为内存库：${opened.error}`)
  }

  const ledger = buildLedger({ store: opened.store, config })
  const state = { host, opened, store: opened.store, recall: new Recall(opened.store, recallConfigOf(config)), tools: [], ledger }

  // ── bench 控制服务（T1）──────────────────────────────────────────────────
  // **默认关闭**：`config.benchControl !== true` 时这里是 null，下面既不包回调也不注册服务，
  // 生产路径与改造前逐位一致（零开销、零 meta 键、零服务表面积）。开启后只做两件事：
  //   ① 把渲染回调包一层记账（文本原样返回，见 lib/bench-control.js 的红线 2）；
  //   ② 注册 `memory-core-bench` 服务，供 bench/harness 读注入统计与成本汇总。
  // 记账的轮次口径来自 InjectionLedger 的真实轮数（`noteUserMessage` 递增），
  // 而不是"段回调被调用次数"——后者会被宿主同一步里的多次组装放大。
  const bench = createBenchControl({ store: opened.store, config })
  state.bench = bench
  if (bench) {
    const turnKeyOf = (context) => {
      const sessionId = context?.agent?.session?.id ?? null
      // 用 sessions.get 只读探测：**不**调 ledger.session()，否则没有用户消息的会话
      // 也会被凭空创建一条账（常驻段每轮都渲染，代价会滚起来）
      const s = sessionId ? state.ledger.sessions?.get(sessionId) : null
      return { sessionId, turn: s ? s.turns : 0 }
    }
    /** 段渲染记账包装：先拿原值、再记账、最后原样返回（异常路径与包装前逐位一致）。 */
    state.benchWrap = (name, render) => (context) => {
      const text = render(context)
      try {
        bench.recordSegment(name, turnKeyOf(context), text)
      } catch {
        /* 记账失败绝不影响注入 */
      }
      return text
    }
    try {
      state.benchDispose = registerBenchService(ctx, bench)
    } catch {
      state.benchDispose = null
    }
    if (state.benchDispose) {
      // 卸载时把服务注销掉：热重载（插件被装配两次）时 `provide` 会抛 already provided，
      // 那就是"评测开关开了但服务不见了"——静默坏掉。把 dispose 挂进 cordis 生命周期即可避免。
      try {
        ctx.effect(() => () => state.benchDispose?.())
      } catch {
        /* 拿不到 effect 也不影响记账（只是卸载时不注销） */
      }
    }
  }

  // ── 提示词管理器（M3 追加模块；语义参考 dsh-memory-evolve）────────────────
  // 历史修复（幂等）：把早期没写 session_id 的建议补上归属会话
  try {
    const fixed = state.store.backfillSuggestionSessions()
    if (fixed > 0) console.warn(`[memory-core] 回填 ${fixed} 条建议的归属会话`)
  } catch {
    /* 回填失败不影响启动 */
  }
  state.todos = new TodoManager(state.store)
  state.skills = new SkillManager(state.store, { dir: config.skillsDir ?? null })
  state.skills.scan()
  state.watchdog = new WriteWatchdog(config.writeGuard ?? EVOLVE_DEFAULTS.writeGuard)
  state.evolveCfg = { ...EVOLVE_DEFAULTS, ...(config.evolve ?? {}) }
  // 质量评审配置（P1）：REVIEW_DEFAULTS 提供兜底，config.review 已经过 validateConfig 归一（7 键齐全）。
  state.reviewCfg = { ...REVIEW_DEFAULTS, ...(config.review ?? {}) }
  state.prompts = new PromptManager(state.store)
  if (config.prompts?.seed !== false) {
    const seeded = Number(state.store.db.prepare('SELECT COUNT(*) AS n FROM prompts').get()?.n ?? 0)
    if (seeded === 0) {
      const res = state.prompts.importSeed()
      if (res.imported > 0 && config.verbose) console.log(`[memory-core] 已写入提示词种子库 ${res.imported} 条`)
    }
  }
  state.agents = null
  try {
    ctx.inject(['agents'], (agentsCtx) => {
      state.agents = agentsCtx.agents ?? null
    })
  } catch {
    /* headless 等无 agents 服务的场景：立即注入降级为"下一轮生效" */
  }

  /**
   * 会话骨架抽取（零模型调用）。
   *
   * 触发点是 `agent/turn-stopping`（宿主已文档化、本插件早已订阅，且按主会话回合关闭触发一次），
   * 刻意**不用** `tools/post-execute`：那个瀑布在工具链里被 await 且无内建超时，
   * 监听器抛错会把该次工具结果变成 isError —— 为一个旁路统计冒这个风险不值得。
   *
   * 去重键用「消息条数 + 最后一条文本前缀」而不是 seq：活体事件的 seq 语义不作保证，
   * 用文本指纹更稳（同一转录必得同一键）。
   */
  const skeletonTick = (session) => {
    try {
      const cfg = { enabled: true, maxMessages: 20, allowDiskFallback: false, ...(config.skeleton ?? {}) }
      if (cfg.enabled === false) return null
      const sessionId = session?.id
      if (!sessionId) return null
      state.skeletonSeq ??= new Map()

      /**
       * 便宜信号先行（实测踩过）：`readTranscript` 的活体路径约 2ms，但**落盘兜底**是
       * `readFileSync` + 全量 zstd 解压 + 逐行 JSON.parse —— 4.1MB 会话日志实测 **150ms 同步阻塞**，
       * 而这个函数在**每回合关闭**时都会跑一次。所以：
       *   ① 先用 O(1) 的 events 长度/末事件 seq 判"有没有新内容"，避免白扫；
       *   ② 无活体事件时**默认不落盘**（allowDiskFallback 显式开启才走），否则每回合都要付那 150ms。
       */
      const events = (() => {
        try {
          return session?.ownEvents?.() ?? session?.events ?? []
        } catch {
          return []
        }
      })()
      if (events.length === 0 && cfg.allowDiskFallback !== true) return null
      const cheapKey = `${events.length}:${events[events.length - 1]?.seq ?? ''}`
      if (events.length > 0 && state.skeletonSeq.get(sessionId) === cheapKey) return null

      const { messages } = readTranscript(session, { maxMessages: cfg.maxMessages })
      if (!Array.isArray(messages) || messages.length === 0) return null
      const last = messages[messages.length - 1]
      const key = `${messages.length}:${sha1(String(last?.text ?? '')).slice(0, 16)}`
      if (state.skeletonSeq.get(sessionId) === key) return null
      // 长期进程里 Map 不能按会话 id 无界增长：超过上界就丢掉最旧的一批（丢只影响去重，不影响正确性）
      if (state.skeletonSeq.size > 500) {
        for (const k of [...state.skeletonSeq.keys()].slice(0, 200)) state.skeletonSeq.delete(k)
      }
      const nodes = extractNodes(messages, { maxMessages: cfg.maxMessages })
      if (nodes.length === 0) {
        state.skeletonSeq.set(sessionId, key)
        return null
      }
      const res = upsertNodes(state.store, { sessionId, nodes })
      pruneNodes(state.store, { sessionId })
      state.skeletonSeq.set(sessionId, key)
      return res
    } catch (error) {
      console.warn(`[memory-core] 会话骨架抽取失败（已忽略）：${error.message}`)
      return null
    }
  }

  // 回合推进：主 agent 回合即将关闭时推进注入计划（subagent 不消耗次数）
  try {
    ctx.on?.('agent/turn-stopping', (payload) => {
      try {
        const header = payload?.agent?.session?.header
        if (!header || header.origin === 'subagent') return
        state.prompts.tickTurn(payload?.agent?.session?.id ?? null)
        skeletonTick(payload?.agent?.session)
      } catch (error) {
        console.warn(`[memory-core] 注入轨推进失败（已忽略）：${error.message}`)
      }
    })
  } catch (error) {
    console.warn(`[memory-core] turn-stopping 订阅失败（已忽略）：${error.message}`)
  }

  // ── 会话活动跟踪（M3：会话结束自动提取的原料）───────────────────────────
  state.sessions = new Map() // sessionId → session 对象（活体）
  state.live = new Map() // sessionId → { lastSeen, seq, turns }
  state.compactPending = new Set() // 需要"压缩前立即提取"的会话
  /**
   * 正在跑的提取任务：**按会话**单飞（P0-1b，可测实现见 `createInflight`）。
   * 旧实现是全局 `Set` + `size > 0` 判定，报错文案却写"单会话单任务" —— 实测多项目同时空闲时，
   * 第二个会话的提取会被静默拒掉，直到下一轮 tick（60 秒后）才可能轮到。
   */
  state.inflight = createInflight()

  try {
    ctx.on?.('session/event', (subject, event) => {
      try {
        const id = subject?.id ?? subject?.header?.id
        if (!id || !event) return
        // firstSeen：本进程第一次看到这个会话的时间 —— 「长会话兜底」（planAutoExtract 的
        // max-wait 支）拿它当基准；last_seen 会随每次活动刷新，活跃会话永远够不到 30 分钟。
        const state4 = state.live.get(id) ?? { lastSeen: 0, seq: 0, turns: 0, firstSeen: Date.now() }
        state4.lastSeen = Date.now()
        state4.seq = Math.max(state4.seq, Number(event.seq ?? 0))
        /**
         * 两维独立（F1 修复；见 `lib/session-modes.js:8-9`「别记但可以看」）：
         * `capture` 只管「是否落库/提取」，`recall` 只管「是否注入」，两者**不得互相牵连**。
         *
         * `noteUserMessage()` 是**按轮召回的查询来源**（`renderRecallSection` 靠 `s.query`，
         * 见 `lib/inject.js:764`），而且它**只驻内存、不写行**（`lib/inject.js:257-263`：
         * 只改 query / queryAt / turns 三个内存字段与 totals，没有任何 store 写入）。
         * 所以它归 recall 维度，**不能进 capture 闸门** —— 旧版本把它关在闸门里，
         * 结果是 `capture:off` + `recall:on` 的会话注入直接退化成 `no-query`，
         * 即「别记但可以看」这条被文档明确允许的组合根本用不了。
         */
        if (event.type === 'user/message') {
          const text = humanText([event.data])
          if (text) {
            // recall 维度：只驻内存的查询来源（不落库、不提取）
            state.ledger.noteUserMessage(id, text)
            if (!isCaptureDisabled(state.store, id)) {
              state.watchdog.noteTurn(id)
              state4.turns += 1
            }
            /**
             * 上面那个 `if` 是会话级 capture 闸门（T2，隐私最小面）：`capture=off` 的会话
             * **不喂捕获面**，拦的是写守卫的轮次计数（noteTurn）与提取规划的轮次数（turns）。
             * **不拦**会话活动跟踪（下面的 `noteSessionActivity` 只写 id/scope/seq，不落正文），
             * 因为面板的"本会话"归属与作用域解析要靠它，且它不构成对内容的记忆。
             * 无记录 / inherit → `isCaptureDisabled` 恒 false → 与改造前逐位一致。
             */
          }
        } else if (event.type === 'compaction/start') {
          state.compactPending.add(id)
          // P1：记录"刚压缩过"的边界轮次，最近对话原文块据此在压缩后重发一次（之后每步不再变）
          try {
            const ls = state.ledger.session(id)
            if (ls) {
              ls.compactedAt = Number(ls.turns ?? 0)
              ls.recentBlock = null // 失效缓存，压缩后重新生成
            }
          } catch {
            /* 账本不可用不影响主流程 */
          }
          /**
           * P0-2（2026-10-30）：**压缩开始时即刻触发提取**，而不是等下一个 tick（`setInterval` 60 秒）。
           * 旧行为号称"压缩前提取"，实际是"压缩后 ≤60 秒"，这段时间里被压缩掉的约束只能靠 220 token 的
           * 骨架段找回，而骨架段靠词表命中、覆盖有限（对照 dsh-world 的 `compaction.ts` 契约 +
           * `runtime.ts` 的 `state.reload` 确定性重注入）。
           * 用 `setTimeout(0)` 后置：压缩事务本身可能还没提交完，不能在事件回调里同步读转录。
           * `compactPending` 保留为兜底 —— tick 仍会补一次，`runExtraction` 的按会话单飞保证不会重复跑。
           */
          if (extractCfg.onCompaction !== false && !isCaptureDisabled(state.store, id)) {
            setTimeout(() => {
              void runExtraction(id, { reason: 'compaction', force: false }).catch(() => {})
            }, 0)
          }
        }
        state.live.set(id, state4)
        state.sessions.set(id, subject)
        // 落库节流：最多每 10 秒写一次
        if (Date.now() - (state4.flushedAt ?? 0) > 10000) {
          state4.flushedAt = Date.now()
          // 会话作用域：由会话 cwd 推导项目作用域（面板/待办/技能按此过滤；一次性写实）
          const sessionCwd = subject?.header?.cwd ?? null
          // 正常运行时同步维护 projects 表（hash → cwd）：批准/改写/提级时的可移植性门禁靠它
          // 反查来源项目路径；旧实现只在 legacy-import/scope-remap 才写，运行期 promote 会失效（B1）。
          if (sessionCwd) rememberProjectCwd(state.store, sessionCwd)
          noteSessionActivity({
            store: state.store,
            sessionId: id,
            scope: sessionCwd ? scopeForProject({ cwd: sessionCwd }) : null,
            seq: state4.seq,
            turns: state4.turns,
          })
        }
      } catch {
        /* 跟踪失败不影响会话 */
      }
    })
  } catch (error) {
    console.warn(`[memory-core] session/event 订阅失败（已忽略）：${error.message}`)
  }

  // ── 写入 / 提取运行时（工具与定时任务共用）─────────────────────────────
  const extractCfg = { ...EXTRACT_DEFAULTS, ...(config.extract ?? {}) }

  /**
   * 捕获放行判定（T2 的唯一闸门）：**全局 `extract.enabled` × 会话级 capture 档位**。
   *
   * 两个条件必须分开写清楚，因为它们回答的是不同问题：
   *   - `extract.enabled === false`：用户不想要记忆能力（全局，改造前就有）；
   *   - `capture === 'off'`：这个会话别记（会话级，T2 新增）；`inherit`（无记录）= 不表态 = 放行。
   * 合成一个函数是为了让「压缩前提取 / 空闲巡演 / 手动 mem_extract」三处**不可能漏掉一处**
   * （漏一处就是一个能静默上报记忆的旁路，隐私开关最怕这个）。
   */
  const captureAllowed = (sessionId) => extractCfg.enabled !== false && !isCaptureDisabled(state.store, sessionId)

  /**
   * 当前**打开的项目**的作用域（"精确区分会话 / 项目"）：活体会话的 cwd 优先
   * （sessions 表是节流写的，刚开的会话可能还没落库），其次退回 sessions.scope 记录。
   * 采纳 project/key 轨时按它落 scope —— 用的是用户此刻打开的项目，不是建议产生时那个。
   */
  function projectScopeForSession(sessionId) {
    if (!sessionId) return null
    const id = String(sessionId)
    const cwd = state.sessions.get(id)?.header?.cwd ?? null
    if (cwd) return scopeForProject({ cwd })
    return state.store.db.prepare('SELECT scope FROM sessions WHERE id = ?').get(id)?.scope ?? null
  }

  /**
   * 统一的建议采纳：按 kind 分派到记忆 / 待办 / 技能 / 质量评审（memory-review）/ 抽象（memory-abstract）；
   * 记忆的 project/key 轨按当前项目解析 scope。评审类建议的批准由 lib/review.js 负责应用（人工批准是唯一入口）。
   */
  function approveSuggestionByKind({ id, overrides = {}, decidedBy = 'user', sessionId = null, projectScope = null }) {
    const row = state.store.db.prepare('SELECT kind FROM suggestions WHERE id = ?').get(String(id))
    if (!row) return { ok: false, message: `未找到建议 ${id}` }
    if (row.kind === 'todo') return state.todos.approveSuggestion({ id, overrides, decidedBy })
    if (row.kind === 'skill') return state.skills.approveSuggestion({ id, overrides, decidedBy })
    if (row.kind === 'memory-review') {
      return approveReviewSuggestion({
        store: state.store,
        id,
        overrides,
        decidedBy,
        projectScope: projectScope ?? projectScopeForSession(sessionId),
        sessionId,
      })
    }
    if (row.kind === 'memory-abstract') {
      return approveAbstractSuggestion({
        store: state.store,
        id,
        overrides,
        decidedBy,
        projectScope: projectScope ?? projectScopeForSession(sessionId),
        sessionId,
      })
    }
    return writerModule.approveSuggestion({
      store: state.store,
      id,
      overrides,
      decidedBy,
      projectScope: projectScope ?? projectScopeForSession(sessionId),
    })
  }

  const runtime = {
    llm: (() => {
      try {
        return ctx.get('llm') ?? null
      } catch {
        return null
      }
    })(),
    writer: {
      writeMemory: (args) => {
        const res = writerModule.writeMemory({ store: state.store, recall: state.recall, ...args })
        const m = /^session:(.+)$/.exec(String(args?.origin ?? ''))
        if (m) state.watchdog.noteWrite(m[1])
        return res
      },
      approveSuggestion: (args) => writerModule.approveSuggestion({ store: state.store, ...args }),
      rejectSuggestion: (args) => writerModule.rejectSuggestion({ store: state.store, ...args }),
      archiveSuggestion: (args) => writerModule.archiveSuggestion({ store: state.store, ...args }),
      restoreSuggestion: (args) => writerModule.restoreSuggestion({ store: state.store, ...args }),
      scanSecrets: writerModule.scanSecrets,
      scanInjection: writerModule.scanInjection,
    },
    prompts: state.prompts,
    todos: state.todos,
    skills: state.skills,
    /** 当前打开项目的作用域（面板/工具采纳 project/key 轨时按它落 scope）。 */
    projectScopeForSession,
    /**
     * 按会话反查当前 cwd（HTTP API 编辑时的可移植性门禁取来源项目路径用）：
     * 活体会话优先；进程重启后由 `projects` 表全表 cwd 兜底覆盖（findProjectPaths）。
     */
    sessionCwdFor(sessionId) {
      if (!sessionId) return null
      try {
        return state.sessions.get(String(sessionId))?.header?.cwd ?? null
      } catch {
        return null
      }
    },
    /**
     * 会话级记忆开关的读写口（T2）。暴露在这里是为了让 `lib/tools.js` / `lib/api.js` /
     * 面板不必各自 `import` 一个新模块就能接线（那两个文件本轮不在我的写作用域内，由队友接）。
     * 语义与 `lib/session-modes.js` 完全一致，本对象只是**转调**，不复制判定。
     */
    sessionMode: {
      get: (sessionId) => getSessionMode(state.store, sessionId),
      captureDisabled: (sessionId) => isCaptureDisabled(state.store, sessionId),
    },
    /** 捕获是否放行（全局开关 × 会话档位；面板展示"本会话会不会被记"用这个）。 */
    captureAllowed,
    /** 统一的建议采纳：按 kind 分派到记忆 / 待办 / 技能。 */
    approveSuggestion: approveSuggestionByKind,
    /** 立即注入的"踢一步"：发 next-step 插话，让模型本回合内再走一步看到新规则。 */
    steer(sessionId, text) {
      try {
        const agent = state.agents?.get?.(sessionId)
        if (!agent?.steer) return false
        agent.steer({
          role: 'user',
          id: `memcore-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        })
        return true
      } catch {
        return false
      }
    },
    /**
     * 立即抽取一个会话（工具 mem_extract、空闲定时器、压缩前都走这里）。
     *
     * **P0-1：`ingest_cursor` 现在真的是切片边界**（对照 dsh-world 的 `sourceArchive.ts`
     * 从 `nextSeq` 往后逐页重放）。旧实现有两处让"断点续做"名不副实：
     *   ① 切片永远是**最新** N 条（环形缓冲 shift）→ 长会话里游标之后最旧的那批永远轮不到；
     *   ② 提取成功后游标直接写成 `liveState.seq`（会话最新 seq），**不管这批到哪** → 剩下的内容
     *      被永久跳过，而账面显示"已处理"。
     * 现在：`afterSeq = 游标`、按 seq 升序取一批、成功后游标前移到**本批最后一条的 seq**。
     * 积压会分多次 tick 消化完（每次一批），而不是被尾部截断后丢弃。
     */
    async extractNow(sessionId, { turns = null, dryRun = false, reason = 'manual', force = false } = {}) {
      // 会话级 capture 闸门（T2）：手动 `mem_extract` 也走这里，所以必须拦在最前，
      // 而不是靠上游调用方自觉 —— "这个会话别记"对用户是一条承诺，不能有人手点一下就破。
      if (sessionId && !captureAllowed(sessionId)) {
        return { ok: false, reason: `会话 ${sessionId} 已设置 capture=off（或全局 extract.enabled=false），不提取` }
      }
      const session = sessionId ? state.sessions.get(sessionId) : null
      const cursorRow = sessionId ? state.store.db.prepare('SELECT ingest_cursor FROM sessions WHERE id = ?').get(sessionId) : null
      const cursor = Number(cursorRow?.ingest_cursor ?? 0) || 0
      const batchSize = Number.isFinite(Number(turns)) && Number(turns) > 0 ? Number(turns) : Number(extractCfg.maxMessages ?? 200) || 200
      const transcriptRes = sessionId
        ? readTranscript(session, { maxMessages: batchSize, afterSeq: cursor, order: 'oldest' })
        : { messages: [], source: 'none' }
      if (sessionId && transcriptRes.messages.length === 0) {
        return { ok: false, reason: `游标之后没有新消息（游标 ${cursor}，来源 ${transcriptRes.source}），无需提取` }
      }
      const transcript = renderTranscript(transcriptRes.messages, { maxChars: extractCfg.maxTranscriptChars })
      if (transcript.length < 80) {
        return { ok: false, reason: `转录太短（${transcriptRes.messages.length} 条消息，来源 ${transcriptRes.source}），不值得提取` }
      }
      const ctxCwd = session?.header?.cwd ?? null
      // 提取前也确保来源 cwd 已进 projects 表（离线/补提取/本进程未收到 flush 的会话同样可信）
      if (ctxCwd) rememberProjectCwd(state.store, ctxCwd)
      const enqueue = (item) => {
        // m11：入队前把非法 corrects（目标不存在/非 active/自指/成环）降级为 null，不丢整条内容
        const safeItem = sanitizeExtractedCorrects(state.store, item, { cwd: ctxCwd })
        return writerModule.writeMemory({
          store: state.store,
          recall: state.recall,
          cwd: ctxCwd,
          // 字段映射走 extractItemToInput：occurredAt 在这里透传（漏了这一步时间维度就白做）
          input: extractItemToInput(safeItem, { sessionId, reason }),
          origin: `extract:${sessionId ?? 'session'}`,
          sessionId, // 归属会话：面板据此区分"本会话/全部"
          force: false, // 零直写：一律进待确认队列
        })
      }
      // 技能候选（自进化审查）：同一份 LLM 产出里的 skills 字段，同样零直写
      const enqueueSkill = (cand) =>
        state.skills.suggest({
          name: cand.name,
          description: cand.description,
          body: cand.body,
          sessionId,
          reason: cand.reason || '会话提取（自进化审查）',
        })
      const route = routeOf(session) ?? safeJsonMeta(state.store, 'extract_last_route')
      const res = await extractSession({
        store: state.store,
        transcript,
        llm: runtime.llm,
        route,
        sessionId,
        cwd: ctxCwd,
        config: extractCfg,
        enqueue: dryRun ? null : enqueue,
        enqueueSkill: dryRun ? null : enqueueSkill,
        log: (m) => console.warn(`[memory-core] ${m}`),
        force, // 显式重试：绕过"已降级"闸门（见 lib/extract.js 的降级闸门注释）
      })
      if (res.ok && sessionId && !dryRun) {
        const liveState = state.live.get(sessionId)
        // 游标 = 本批最后一条的 seq（**不是会话最新 seq**）：剩下的积压下一批继续，绝不跳过
        const batchLastSeq = Number(transcriptRes.messages.at(-1)?.seq ?? cursor) || cursor
        markExtracted({
          store: state.store,
          sessionId,
          cursor: Math.max(cursor, batchLastSeq),
          scope: ctxCwd ? `project:${projectHash(ctxCwd)}` : null,
          turns: liveState?.turns ?? 0,
        })
        if (route) state.store.setMeta('extract_last_route', JSON.stringify(route))
      }
      return res
    },
  }

  const runExtraction = async (sessionId, opts) =>
    state.inflight.run(sessionId, () => runtime.extractNow(sessionId, opts), { force: opts?.force === true })
  state.runExtraction = runExtraction

  // HTTP API（面板与红点角标的后端；web-only，无 webServer 服务时自动跳过）
  state.apiInstalled = installApi(ctx, {
    store: state.store,
    recall: state.recall,
    prompts: state.prompts,
    todos: state.todos,
    skills: state.skills,
    /** 统一的建议采纳（面板与工具共用同一个入口，避免"路由直连专用实现"那类分叉 bug）。 */
    approveSuggestion: approveSuggestionByKind,
    ledger: state.ledger,
    runtime,
    host,
    config,
  })

  // 空闲定时器（P0 解耦）：调度逻辑在 lib/tick.js 的 runTickOnce ——
  //   extract.auto=false 只跳过自动提取，sweepSuggestions 与 runEvolution 始终按各自开关执行。
  //   这里只做薄包装（注入装配依赖）+ 顶层 catch。
  ctx.effect(() => {
    /**
     * 空闲巡演建单前的捕获闸门（T2）：`test/lib/session-modes.test.js` 的接线断言以源码文本
     * 钉住下面这行判定；实际循环在 lib/tick.js，这里作为候选预过滤传入（tick 内也会再次过闸）。
     */
    function filterTickDue(due) {
      const kept = []
      for (const item of due) {
        if (!captureAllowed(item.sessionId)) continue
        kept.push(item)
      }
      return kept
    }
    const tick = async () => {
      try {
        await runTickOnce({
          store: state.store,
          live: state.live,
          compactPending: state.compactPending,
          config,
          extractCfg,
          evolveCfg: state.evolveCfg,
          reviewCfg: state.reviewCfg,
          runtime,
          captureAllowed,
          filterDue: filterTickDue,
          runExtraction,
          log: (m) => console.warn(`[memory-core] ${m}`),
        })
      } catch (error) {
        console.warn(`[memory-core] 空闲提取失败（已忽略）：${error.message}`)
      }
    }
    // 用 Node 原生定时器：**不能**写 `ctx.setInterval`（cordis 对未 inject 的服务做属性
    // 访问会直接抛 `cannot get property "timer" without inject`，整个 entry 会加载失败）；
    // 生命周期由本 effect 的 disposer 负责清理，unref 保证不阻塞进程退出。
    const timer = setInterval(() => void tick(), 60000)
    timer.unref?.()
    return () => {
      try {
        clearInterval(timer)
      } catch {
        /* 忽略 */
      }
    }
  }, 'dsh-memory-core: idle-extract')

  // 退出前排空（有界）：提取是异步的，插件卸载时给它一段时间收尾
  ctx.effect(
    () => () => {
      if (extractCfg.onDispose === false) return
      const drain = state.inflight.drain()
      const timeout = new Promise((resolve) => {
        const t = setTimeout(resolve, 5000)
        t.unref?.()
      })
      return Promise.race([drain, timeout]).then(() => undefined)
    },
    'dsh-memory-core: drain',
  )

  // ② 两个提示词上下文段：常驻段（低频稳定）+ 按轮卡片（有命中才变）
  const residentCache = { key: null, value: null }
  const residentFor = (cwd) => {
    const reminder = config.resident?.todoReminder === false ? null : state.todos.reminderLine({ cwd })
    const key = `${cwd ?? ''}|${state.store.stamp()}|${reminder ?? ''}|${JSON.stringify(config.resident ?? {})}`
    if (residentCache.key === key) return residentCache.value
    const base = renderResidentSection({ store: state.store, cwd, config })
    const text = [base.text, reminder].filter(Boolean).join('\n')
    const value = { ...base, text, tokens: base.tokens + (reminder ? 20 : 0) }
    residentCache.key = key
    residentCache.value = value
    state.ledger.noteResident(value.tokens)
    return value
  }

  try {
    ctx.inject(['systemPrompt'], (spCtx) => {
      const register = (name, order, text) => {
        // bench 记账（仅 `benchControl: true` 时）：包装层拿到什么就返回什么，关闭时原样传出。
        const render = state.benchWrap && typeof text === 'function' ? state.benchWrap(name, text) : text
        try {
          spCtx.systemPrompt.context({ name, order, text: render })
        } catch (error) {
          // 幂等保护：宿主把插件装配两次时同名段会抛 already registered（旧插件踩过 issue #23）
          if (!String(error?.message ?? '').includes('already registered')) throw error
          console.warn(`[memory-core] 提示词段 ${name} 已注册，跳过重复注册`)
        }
      }
      register('memory-core:resident', config.residentOrder ?? 600, (context) => {
        try {
          return residentFor(context?.agent?.session?.header?.cwd ?? null).text
        } catch {
          return ''
        }
      })
      // 会话骨架（605）：独立段、独立预算，绝不并入常驻规则段
      register('memory-core:skeleton', config.skeletonOrder ?? 605, (context) => {
        try {
          const res = renderSkeletonSection({
            store: state.store,
            sessionId: context?.agent?.session?.id ?? null,
            config,
          })
          return res.text
        } catch {
          return ''
        }
      })
      register('memory-core:recall', config.recallOrder ?? 610, (context) => {
        try {
          const agent = context?.agent
          const sessionId = agent?.session?.id
          const cwd = agent?.session?.header?.cwd ?? null
          const res = renderRecallSection({
            store: state.store,
            recall: state.recall,
            ledger: state.ledger,
            sessionId,
            cwd,
            config,
          })
          state.ledger.noteRecall(sessionId, res)
          const warn = state.watchdog?.warningFor(sessionId) ?? null
          return [warn, res.text].filter(Boolean).join('\n')
        } catch {
          return ''
        }
      })
      // 提示词注入轨：只渲染"本轮该出现"的（countdown===0），由 turn-stopping 推进
      /**
       * 最近 N 轮**原文**段（P1，order 默认 615）。独立预算 300，不并进 1200/220/400。
       * 只在边界发（会话首轮 / 刚压缩完），回合内缓存 —— 否则宿主每步都会因为"内容变了"再追加快照。
       */
      register('memory-core:recent', config.recentOrder ?? 615, (context) => {
        try {
          const agent = context?.agent
          const sessionId = agent?.session?.id
          if (!sessionId) return ''
          if (config.recent?.enabled === false) return ''
          const res = renderRecentSection({ session: agent?.session, ledger: state.ledger, sessionId, config })
          return res.text
        } catch {
          return ''
        }
      })
      register('memory-core:prompts', config.promptsOrder ?? 620, (context) => {
        try {
          return state.prompts.renderSection(context?.agent?.session?.id ?? null)
        } catch {
          return ''
        }
      })
    })
  } catch (error) {
    console.warn(`[memory-core] 提示词段注入失败（已忽略）：${error.message}`)
  }

  /**
   * 工具注册。**两条装载路径都要能拿到 `tools` 服务**：
   *   - bundles 路径：cordis 读 entry options 的 inject（本模块同时导出了 `inject`）；
   *   - `loader.create` / 热注入路径：entry options 不带 inject，静态导出不被采纳，
   *     此时必须靠 `ctx.inject([...], cb)` 手动注入（否则报
   *     `cannot get property "tools" without inject`）。
   * 注册失败只告警，绝不让宿主加载失败。
   */
  const registerTools = (toolsCtx) => {
    toolsCtx.effect(() => {
      try {
        if (typeof toolsCtx.tools?.register !== 'function') {
          console.warn('[memory-core] 宿主未提供 tools.register，跳过工具注册')
          return () => {}
        }
        const disposers = []
        /**
         * 能力探测**按需刷新**（2026-10-30 实测踩到）：`probeHost` 在 `apply()` 那一刻只跑一次，
         * 而宿主 0.2.1-rc.5 里 `tools` / `commands` / `webserver` 的注册时机晚于插件启动，
         * 于是 `mem_status` 报出 `tools=✗ commands=✗ webserver=✗` —— 而工具明明在跑。
         * caps 只用于展示（全仓无行为门控），所以是"报告说谎"而不是功能损坏；
         * 修法是让状态工具在被调用时重新探测一次（探测本身只是几个 typeof，成本可忽略）。
         */
        function refreshedHostView() {
          const view = { ...host, latestBackup: latestBackup(backupDir()) }
          view.refresh = () => {
            try {
              Object.assign(view, probeHost(toolsCtx), { latestBackup: latestBackup(backupDir()) })
            } catch {
              /* 探测失败保留旧值，绝不抛给调用方 */
            }
            return view
          }
          return view
        }
        for (const def of buildTools({
          store: state.store,
          recall: state.recall,
          host: refreshedHostView(),
          config,
          ledger: state.ledger,
          runtime,
        })) {
          disposers.push(toolsCtx.tools.register(def))
          state.tools.push(def.name)
        }
        state.recall.reconfigure(recallConfigOf(config))
        return () => {
          for (const dispose of disposers.reverse()) {
            try {
              dispose?.()
            } catch {
              /* 忽略卸载异常 */
            }
          }
          state.tools = []
        }
      } catch (error) {
        console.warn(`[memory-core] 工具注册失败（已忽略，不影响宿主）：${error.message}`)
        return () => {}
      }
    }, 'dsh-memory-core: tools')
  }

  try {
    ctx.inject(['tools'], registerTools)
  } catch (error) {
    console.warn(`[memory-core] tools 注入失败（已忽略）：${error.message}`)
  }

  // 库句柄随插件卸载关闭。
  ctx.effect(
    () => () => {
      try {
        closeDb(state.opened.db)
      } catch {
        /* 忽略 */
      }
    },
    'dsh-memory-core: store',
  )
}

export default apply
