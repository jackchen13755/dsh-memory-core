/**
 * bench 控制服务（T1）—— **仅当 config 显式开启 `benchControl: true` 时**注册的进程内控制面。
 *
 * 为什么需要它（已核实的第 2 处不兼容）：外部评测载体（DSH-MemBench）判断"这一轮到底有没有
 * 注入记忆"，靠的是扫会话事件里 `user/message` 的 `source.form === 'recall'` —— 那是 prime
 * 的实现形状。本插件把召回走的是 `systemPrompt.context` 的三段注入（常驻 600 / 骨架 605 /
 * 按轮卡片 610 + 近期原文 615 / 提示词 620），宿主侧事件里**没有** `form === 'recall'` 的消息。
 * 不改 inject.js（它没有余量替评测记账），改由插件**自己在渲染回路上记账**，评测侧再读这份账。
 *
 * 三条设计红线：
 *   1. **默认关闭、零开销、不留痕**：`benchControl !== true` 时 `createBenchControl()` 返回 null，
 *      `lib/index.js` 不会包任何回调、不会注册服务、不会写任何 meta 键 —— 生产路径与改造前逐位一致。
 *   2. **记账绝不连累注入**：`recordSegment` 全程 try/catch，任何异常都只让这一笔记账丢失；
 *      渲染出来的文本原样返回（调用方拿到的字节串不受影响）。
 *   3. **不重复计数**：宿主可能在**同一轮**里多次组装提示词（多步 tool 调用），同一段的重复渲染
 *      必须覆盖而不是累加，否则"注入 token"会随步数虚高。所以按 `会话|轮次` 聚合成一个 turn，
 *      段级只保留**最后一次**的字数。
 */

import { summary as summarizeCost } from './cost-ledger.js'

/** 服务名（消费方：`bench/harness/*.mjs` 与将来的 bench 驱动插件，走 `ctx.get(name)`）。 */
export const BENCH_CONTROL_SERVICE = 'memory-core-bench'

/** 开启开关的配置键。**只有 `=== true` 才算开启**（见 `isBenchControlEnabled`）。 */
export const BENCH_CONTROL_CONFIG_KEY = 'benchControl'

/**
 * 轮次表的保留上限。评测一场最多几千轮，留 4096 足够；超出丢最旧，
 * 避免长时间开启（有人把它留在 profile 里）把内存变成无界增长。
 */
export const INJECTION_TURN_CAP = 4096

/**
 * 开关判据 —— **严格 `=== true`**。
 *
 * 为什么不用真值判断：`'true'` / `1` / `{}` / `'yes'` 都真值，而"评测记账"这件事一旦被
 * 配置文件里的字符串拼错打开，就等于在用户的真实记忆库里常驻一份统计；反过来，
 * 写错的开关应当**不生效**（fail-closed），而不是碰运气生效。边界用例在
 * `test/lib/bench-control.test.js` 里逐条钉住。
 */
export function isBenchControlEnabled(config) {
  return Boolean(config) && config[BENCH_CONTROL_CONFIG_KEY] === true
}

/** 非负整数或 0：`turns` 可能来自宿主接口，`Number(...)` 前先挡掉 null/''（`Number(null) === 0` 会骗人）。 */
function turnOf(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.trunc(n))
}

/** 段级文本 → 计入的字符数。只认字符串；其它形状（null/undefined/对象）按空串算。 */
function charsOf(text) {
  return typeof text === 'string' ? text.length : 0
}

/**
 * 创建控制面。**未开启时返回 null**（不是"开启但空转"）——调用方据此判断要不要挂记账钩子，
 * 于是关闭态连一次 `if` 都不多付。
 *
 * @param {{ store?: any, config?: object, now?: () => number }} [opts]
 * @returns {null | {
 *   enabled: true,
 *   recordSegment: (name: string, turn: { sessionId?: string|null, turn?: number|null }, text: any) => boolean,
 *   getRecallInjections: () => object,
 *   getDistillUsage: () => object,
 *   reset: () => void,
 * }}
 */
export function createBenchControl({ store = null, config = {}, now = () => Date.now() } = {}) {
  if (!isBenchControlEnabled(config)) return null

  /** key = `会话|轮次`；value = { sessionId, turn, chars: Map<段名, 字符数>, at } */
  const turns = new Map()
  /** 段名 → 最后一次观测。`lastSegments` 直接给它，便于评测侧按段看"哪一段没进来"。 */
  const lastSegments = {}
  /** 因为上限被丢弃的轮数（可观测：报告里能看出"账本满了"，而不是静默截断）。 */
  let droppedTurns = 0

  const keyFor = ({ sessionId = null, turn = null } = {}) => {
    // 没有会话 id 时退化成 `anon|轮次`：同一轮里的多段仍归并到一起，
    // 而不是每段各算一轮（段数被当成轮数是最常见的假指标）。
    const t = turnOf(turn)
    return `${sessionId ?? 'anon'}|${t === null ? 0 : t}`
  }

  const recordSegment = (name, turn = {}, text = '') => {
    try {
      if (typeof name !== 'string' || !name) return false
      const chars = charsOf(text)
      const key = keyFor(turn)
      let bucket = turns.get(key)
      const at = now()
      if (!bucket) {
        bucket = { sessionId: turn?.sessionId ?? null, turn: turnOf(turn?.turn), chars: new Map(), at }
        turns.set(key, bucket)
        // 插入即淘汰最旧（Map 保序）：只在上限被撞到时付一次 delete
        while (turns.size > INJECTION_TURN_CAP) {
          const oldest = turns.keys().next().value
          turns.delete(oldest)
          droppedTurns += 1
        }
      }
      // 段级覆盖而不是累加：同一轮里宿主可能组装多次提示词，累加会让 token 随步数虚高
      bucket.chars.set(name, chars)
      bucket.at = at
      lastSegments[name] = {
        chars,
        injected: chars > 0,
        at,
        sessionId: bucket.sessionId,
        turn: bucket.turn,
      }
      return true
    } catch {
      // 记账失败绝不影响注入：调用方拿到的是原始渲染结果
      return false
    }
  }

  const getRecallInjections = () => {
    let injectedTurns = 0
    let injectedChars = 0
    let totalChars = 0
    for (const bucket of turns.values()) {
      let bucketChars = 0
      for (const chars of bucket.chars.values()) bucketChars += chars
      totalChars += bucketChars
      if (bucketChars > 0) {
        injectedTurns += 1
        injectedChars += bucketChars
      }
    }
    return {
      /** 求值过的轮次数（按 `会话|轮次` 去重，不是"段回调被调用次数"）。 */
      turns: turns.size,
      /** 其中至少有一段注入了非空文本的轮数。 */
      injectedTurns,
      /** 注入字符总数（只统计注入了内容的轮）。 */
      injectedChars,
      /** 全部段合计的字符数（含标题行为空、正文为空的情形，等于 0）。 */
      totalChars,
      /** 段级最后观测：`{ [段名]: { chars, injected, at, sessionId, turn } }`。 */
      lastSegments: { ...lastSegments },
      /** 因保留上限被丢弃的轮数；非 0 = 报告要标注"账本已满"。 */
      droppedTurns,
    }
  }

  /**
   * 蒸馏/token 成本汇总：**直接复用** `lib/cost-ledger.js` 的 `summary`（不另算一份口径）。
   * `runs === 0` 时返回它的空形态（不是 null）—— "这个库没记过账"是一个有效结论。
   */
  const getDistillUsage = () => summarizeCost(store)

  /**
   * 清空注入账。**只清内存计数，不动 `cost:ledger`**：成本账本是持久化的只追加旁路数据，
   * 清它等于让评测把"这次跑了多少 token"永远丢掉；而注入账本是本次会话的过程量，重开一段
   * A/B 对照前应该归零。这个分工写进文档，别让调用方以为 reset 能"重置成本"。
   */
  const reset = () => {
    turns.clear()
    for (const key of Object.keys(lastSegments)) delete lastSegments[key]
    droppedTurns = 0
  }

  return {
    enabled: true,
    recordSegment,
    getRecallInjections,
    getDistillUsage,
    reset,
  }
}

/**
 * 把控制面注册成 cordis 服务，返回注销函数（拿不到 `ctx.provide` 时返回 null）。
 *
 * 为什么必须探测 `ctx.provide`：本仓的测试用**最小假 ctx**（只有 get/on/inject/effect，
 * 见 `test/lib/session-modes.test.js`）装配 `apply()`。硬调 `ctx.provide` 会让所有装配级
 * 测试崩掉 —— 而"评测记账"完全不值得让宿主或测试付出这种代价。
 */
export function registerBenchService(ctx, surface) {
  if (!surface) return null
  if (!ctx || typeof ctx.provide !== 'function') return null
  try {
    const dispose = ctx.provide(BENCH_CONTROL_SERVICE, surface)
    return typeof dispose === 'function' ? dispose : () => {}
  } catch {
    // 重复装配（热重载）时宿主会抛 already provided：竞态下跳过，绝不让插件加载失败
    return null
  }
}
