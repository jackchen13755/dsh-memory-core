/**
 * 60s 后台 tick 的纯调度函数（P0 解耦 · 记忆提纯 P0–P2）。
 *
 * 为什么单独抽出来：旧实现把「空闲提取 / 超期建议清扫 / 演化巡演」串在 `lib/index.js`
 * 的 `setInterval` 闭包里，并且第一行就是 `if (extractCfg.auto === false) return`——
 * 于是关掉自动提取（`extract.auto=false`）会**连带关掉** `sweepSuggestions` 与 `runEvolution`
 * （强化/衰减/产物/评审/抽象全部停摆）。更糟的是这段逻辑不可直接测：要验证"关掉提取仍跑演化"
 * 只能起整个插件、等 60 秒。
 *
 * 现在这里只做三件事（每件独立 try/catch，单步失败不阻断后续）：
 *   ① 自动提取：**仅** `extractCfg.auto !== false` 时执行
 *      （`planAutoExtract` → 并入 `compactPending` → 捕获闸门 → `runExtraction`）；
 *      `extract.enabled=false` / 会话 `capture=off` 仍由 `captureAllowed` 逐项拦截（未注入时默认由
 *      `extractCfg.enabled !== false` 推导；生产 index 注入含会话档位的版本）。
 *      `compactPending` 无论本轮是否跑提取（含 auto=false / 规划抛错）都会清空，避免陈旧会话 id 累积。
 *   ② 超期 pending 建议清扫（`sweepSuggestions`）：始终执行，超期天数取 `reviewCfg.autoArchiveDays`。
 *   ③ 演化巡演（`runEvolution`）：始终按 `evolveCfg.enabled` / `intervalMinutes` / `evolve_last_at`
 *      到点执行；**到期先写 `evolve_last_at` 再 await**（与旧实现一致，失败不会每个 tick 重试打爆）；
 *      调用形状带 `review: reviewCfg`，让评审只在巡演里被触发（受 `review.enabled` 控制）。
 *
 * 所有依赖均可注入（store / live / compactPending / config / extractCfg / evolveCfg / reviewCfg /
 * runtime / now / runExtraction / runEvolutionFn / sweepSuggestionsFn / planAutoExtractFn /
 * captureAllowed / filterDue / log），因此 `test/p0-tick-decouple.test.js` 能在临时库上
 * 直接验证「tick → runEvolution → review」全链路，不必等真实定时器。
 */

import { EVOLVE_DEFAULTS, runEvolution } from './evolution.js'
import { EXTRACT_DEFAULTS, planAutoExtract } from './extract.js'
import { sweepSuggestions } from './writer.js'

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
 * 跑一轮 tick。
 *
 * @param {object} deps
 * @param {any} deps.store 事实源 Store（`getMeta` / `setMeta` 必须可用）
 * @param {Map<string, any>} [deps.live] 活体会话状态（planAutoExtract 用）
 * @param {Set<string>} [deps.compactPending] 压缩前待提取会话集合（本函数会清空）
 * @param {object} [deps.config] 归一后的插件配置（兜底读 extract/evolve/review 组）
 * @param {object} [deps.extractCfg] 提取配置（覆盖 config.extract）
 * @param {object} [deps.evolveCfg] 演化配置（覆盖 config.evolve）
 * @param {object} [deps.reviewCfg] 评审/清扫配置（覆盖 config.review）
 * @param {{ llm?: any }} [deps.runtime] 运行时（取 `llm`）
 * @param {number} [deps.now] 当前时间（默认 Date.now()；可注入便于测 interval/过期）
 * @param {(sessionId: string, opts: object) => Promise<any>} [deps.runExtraction] 提取执行器
 * @param {Function} [deps.runEvolutionFn] 演化入口（默认 lib/evolution.js 的 runEvolution）
 * @param {Function} [deps.sweepSuggestionsFn] 建议清扫（默认 lib/writer.js 的 sweepSuggestions）
 * @param {Function} [deps.planAutoExtractFn] 提取规划（默认 lib/extract.js 的 planAutoExtract）
 * @param {(sessionId: string) => boolean} [deps.captureAllowed] 捕获闸门（默认由 `extractCfg.enabled !== false` 推导；index 注入含会话档位的版本）
 * @param {(due: Array<object>) => Array<object>} [deps.filterDue] 可选：建单前的候选预过滤
 * @param {(msg: string) => void} [deps.log] 日志出口（默认 console.warn）
 * @returns {Promise<{extracted: number, evolved: boolean, report: any}>}
 *   `extracted` = 真正调用 `runExtraction` 的会话数（过了捕获闸门的）；
 *   `evolved` = 本轮是否到期并触发了 `runEvolutionFn`；
 *   `report` = `runEvolutionFn` 的返回值（未触发时为 null）。
 */
export async function runTickOnce(deps = {}) {
  const {
    store,
    live = new Map(),
    compactPending = new Set(),
    config = {},
    extractCfg = null,
    evolveCfg = null,
    reviewCfg = null,
    runtime = {},
    now = Date.now(),
    runExtraction = null,
    runEvolutionFn = runEvolution,
    sweepSuggestionsFn = sweepSuggestions,
    planAutoExtractFn = planAutoExtract,
    captureAllowed = null,
    filterDue = null,
    log = (msg) => console.warn(`[memory-core] ${msg}`),
  } = deps

  const safeLog = (msg) => {
    try {
      log(msg)
    } catch {
      /* 日志通道坏了不影响调度 */
    }
  }

  const ex = { ...EXTRACT_DEFAULTS, ...(config?.extract ?? {}), ...(extractCfg ?? {}) }
  const ev = { ...EVOLVE_DEFAULTS, ...(config?.evolve ?? {}), ...(evolveCfg ?? {}) }
  const rv = { ...(config?.review ?? {}), ...(reviewCfg ?? {}) }
  // 捕获闸门：生产 index 注入「全局 extract.enabled × 会话 capture 档位」的版本；
  // 直接调用 runTickOnce（测试/其它调用点）未注入时，至少由 extractCfg.enabled 推导，而不是恒放行（m10）。
  const canCapture = typeof captureAllowed === 'function' ? captureAllowed : () => ex.enabled !== false

  // compactPending 先快照再清空（m10）：auto=false 不跑提取，但陈旧会话 id 不能无限累积；
  // planAutoExtract/过滤抛错时同样已清空（本批压缩前标记被丢弃，下次压缩事件会重新入队）。
  const compactionIds = [...compactPending]
  try {
    compactPending.clear?.()
  } catch {
    /* 清空失败不影响本轮调度 */
  }

  let extracted = 0
  let evolved = false
  let report = null

  // ── ① 自动提取：只有 extract.auto !== false 才跑；extract.enabled/capture 仍逐会话过闸门 ──
  if (ex.auto !== false) {
    let due = []
    try {
      due = planAutoExtractFn({ store, live, config: ex, now })
      if (!Array.isArray(due)) due = []
      // 压缩前触发的会话优先（与旧 tick 一致）：已在 due 里就不重复追加
      for (const id of compactionIds) {
        if (!due.some((d) => d.sessionId === id)) due.push({ sessionId: id, reason: 'compaction' })
      }
      if (typeof filterDue === 'function') due = filterDue(due)
    } catch (error) {
      safeLog(`空闲提取规划失败（已忽略）：${error?.message ?? error}`)
      due = []
    }
    for (const item of due) {
      if (!canCapture(item.sessionId)) continue
      if (typeof runExtraction !== 'function') {
        safeLog('未注入 runExtraction，跳过本轮自动提取')
        break
      }
      try {
        await runExtraction(item.sessionId, { reason: item.reason, force: true })
        extracted += 1
      } catch (error) {
        // 单个会话提取失败不能阻断其它会话与后续 sweep/evolve
        safeLog(`空闲提取失败（已忽略）：${error?.message ?? error}`)
      }
    }
  }

  // ── ② 超期建议清扫：始终执行（不受 extract.auto / evolve.enabled 影响） ──
  try {
    const autoArchiveDays = rv.autoArchiveDays ?? config?.review?.autoArchiveDays ?? 14
    sweepSuggestionsFn({ store, autoArchiveDays, now })
  } catch (error) {
    safeLog(`超期建议清扫失败（已忽略）：${error?.message ?? error}`)
  }

  // ── ③ 演化巡演：始终按 enabled / interval 判定；传播 review 配置 ──
  if (ev.enabled !== false) {
    try {
      const interval = (ev.intervalMinutes ?? 30) * 60000
      const last = Number(store.getMeta('evolve_last_at', '0'))
      if (now - last >= interval) {
        // 先写水位再 await（与旧实现一致：巡演内部异常不会让每个 tick 重复触发）
        store.setMeta('evolve_last_at', String(now))
        evolved = true
        const route = deps.route !== undefined ? deps.route : safeJsonMeta(store, 'extract_last_route')
        report = await runEvolutionFn({
          store,
          llm: runtime?.llm ?? null,
          route,
          config: ev,
          review: rv,
          now,
          log: safeLog,
        })
      }
    } catch (error) {
      safeLog(`演化巡演失败（已忽略）：${error?.message ?? error}`)
    }
  }

  return { extracted, evolved, report }
}

export default runTickOnce
