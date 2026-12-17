/**
 * P0 tick 解耦（v0.0.30）验收：`lib/tick.js` 的 runTickOnce + tick → runEvolution → review 集成。
 *
 * 背景（旧实现的坑）：`lib/index.js` 的 60s setInterval 闭包第一行是
 * `if (extractCfg.auto === false) return` —— 关掉自动提取会连带停掉 sweepSuggestions 与 runEvolution。
 * 这里用可注入依赖的 runTickOnce 在**临时库**上钉住：
 *   - extract.auto=false / extract.enabled=false 只跳过提取，sweep 与 evolve 仍执行；
 *   - evolve.enabled=false 仍 sweep；interval 未到不重复；到期先写 evolve_last_at 再 await；
 *   - extract.auto=true 回归（due + captureAllowed 才提取；compaction 合并；capture off 不提取）；
 *   - 单步失败隔离（提取抛错不阻断 sweep/evolve；evolve 抛错不冒出 tick）；
 *   - 集成：假 llm + review.enabled=true → tick 触发 runEvolution → 出现 pending memory-review 建议、
 *     evolve_last_run 含 review 步、extract 未运行、units 不被自动修改（suggest-only）；
 *   - CLI `node bin/mem.js evolve --json` 不传 llm：退出码 0、review 步 skipped:'no-llm'、无建议。
 *
 * 铁律：不碰真实库（$DSH_HOME/memory-core/mem.db），一律 mkdtemp 临时库。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { closeDb, migrate, openDb } from '../lib/db.js'
import { EVOLVE_DEFAULTS } from '../lib/evolution.js'
import { EXTRACT_DEFAULTS } from '../lib/extract.js'
import { REVIEW_DEFAULTS } from '../lib/review.js'
import { REVIEW_GATE_SYSTEM, REVIEW_SYSTEM } from '../lib/review-prompts.js'
import { Store } from '../lib/store.js'
import { runTickOnce } from '../lib/tick.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const NOW = 1_700_000_000_000

function fixture(tag = 'tick') {
  const db = openDb(join(mkdtempSync(join(tmpdir(), `memcore-${tag}-`)), 'mem.db'))
  migrate(db)
  return { db, store: new Store(db) }
}

/** 构造一个满足 planAutoExtract「空闲」条件的活体会话（turns=5 ≥ minTurns=2，空闲 10 分钟 ≥ 3 分钟）。 */
function dueLive(now = NOW, id = 's-due') {
  return new Map([[id, { lastSeen: now - 10 * 60000, firstSeen: now - 10 * 60000, turns: 5, seq: 10 }]])
}

/** 与 index.js 的 captureAllowed 同构（全局 extract.enabled × 会话档位；这里会话档位全放行）。 */
const captureFromEnabled = (extractCfg) => () => extractCfg.enabled !== false

function baseReview(over = {}) {
  return { ...REVIEW_DEFAULTS, autoArchiveDays: 14, ...over }
}

// ─────────────────────────────────────────────────────────────
// 一、解耦：extract 开关不短路 sweep / evolve
// ─────────────────────────────────────────────────────────────

test('extract.auto=false 只跳过提取：sweep 与 evolve 仍执行（且把 review 配置传给 runEvolution）', async () => {
  const { db, store } = fixture('tick-auto-off')
  const calls = { extract: [], sweep: [], evolve: [] }
  const compact = new Set(['s-compact'])
  const reviewCfg = baseReview({ enabled: true, autoArchiveDays: 9 })
  const res = await runTickOnce({
    store,
    live: dueLive(),
    compactPending: compact,
    config: {},
    extractCfg: { ...EXTRACT_DEFAULTS, auto: false },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30 },
    reviewCfg,
    runtime: { llm: null },
    now: NOW,
    runExtraction: async (...args) => {
      calls.extract.push(args)
    },
    sweepSuggestionsFn: (args) => {
      calls.sweep.push(args)
    },
    runEvolutionFn: async (args) => {
      calls.evolve.push(args)
      return { at: 'fake', steps: [] }
    },
  })
  assert.equal(calls.extract.length, 0, 'extract.auto=false 不许调用 runExtraction')
  assert.equal(calls.sweep.length, 1, 'sweepSuggestions 必须仍被调用')
  assert.equal(calls.sweep[0].autoArchiveDays, 9, 'sweep 应取 reviewCfg.autoArchiveDays')
  assert.equal(calls.sweep[0].now, NOW)
  assert.equal(calls.evolve.length, 1, 'evolve 到期必须仍被调用')
  assert.deepEqual(calls.evolve[0].review, reviewCfg, 'runEvolutionFn 必须收到 review 配置')
  assert.equal(calls.evolve[0].now, NOW)
  assert.equal(calls.evolve[0].store, store)
  assert.equal(calls.evolve[0].llm, null)
  assert.equal(res.extracted, 0)
  assert.equal(res.evolved, true)
  assert.deepEqual(res.report, { at: 'fake', steps: [] })
  assert.equal(compact.size, 0, 'm10：extract.auto=false 也必须清空 compactPending，避免陈旧会话 id 累积')
  assert.equal(store.getMeta('evolve_last_at'), String(NOW), '到期先写 evolve_last_at')
  closeDb(db)
})

test('extract.auto=false + 真实 runEvolution：evolve_last_run 落库，extract 未运行', async () => {
  const { db, store } = fixture('tick-auto-off-real')
  const sweeps = []
  const extractCalls = []
  const res = await runTickOnce({
    store,
    live: dueLive(),
    extractCfg: { ...EXTRACT_DEFAULTS, auto: false },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30, artifactCwd: null },
    reviewCfg: baseReview({ enabled: false }),
    runtime: { llm: null },
    now: NOW,
    runExtraction: async (...args) => {
      extractCalls.push(args)
    },
    sweepSuggestionsFn: (args) => sweeps.push(args),
  })
  assert.equal(extractCalls.length, 0)
  assert.equal(sweeps.length, 1)
  assert.equal(res.extracted, 0)
  assert.equal(res.evolved, true)
  assert.ok(res.report && Array.isArray(res.report.steps), '真实 runEvolution 应返回 report')
  assert.ok(res.report.steps.some((s) => s.step === 'reinforce'), '真实演化步骤应执行')
  assert.ok(!res.report.steps.some((s) => s.step === 'review'), 'review.enabled=false 不产生 review 步')
  const lastRun = JSON.parse(store.getMeta('evolve_last_run'))
  assert.ok(lastRun.steps.some((s) => s.step === 'reinforce'), 'evolve_last_run 应已落库')
  assert.equal(store.getMeta('evolve_last_at'), String(NOW))
  closeDb(db)
})

test('extract.enabled=false 同理不影响 sweep 与 evolve（捕获闸门逐会话拒绝）', async () => {
  const { db, store } = fixture('tick-enabled-off')
  const extractCfg = { ...EXTRACT_DEFAULTS, enabled: false, auto: true }
  const extraction = []
  const sweeps = []
  const evolutions = []
  const res = await runTickOnce({
    store,
    live: dueLive(),
    extractCfg,
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30 },
    reviewCfg: baseReview({ enabled: false }),
    runtime: { llm: null },
    now: NOW,
    captureAllowed: captureFromEnabled(extractCfg),
    runExtraction: async (id, opts) => {
      extraction.push([id, opts])
    },
    sweepSuggestionsFn: (args) => sweeps.push(args),
    runEvolutionFn: async (args) => {
      evolutions.push(args)
      return { steps: [] }
    },
  })
  assert.equal(extraction.length, 0, 'extract.enabled=false 时 captureAllowed 拒绝，不得提取')
  assert.equal(res.extracted, 0)
  assert.equal(sweeps.length, 1, 'sweep 仍必须执行')
  assert.equal(evolutions.length, 1, 'evolve 仍必须执行')
  assert.equal(res.evolved, true)
  closeDb(db)
})

test('evolve.enabled=false：不跑 evolve，但 sweep 仍执行', async () => {
  const { db, store } = fixture('tick-evolve-off')
  let sweeps = 0
  let evolves = 0
  const res = await runTickOnce({
    store,
    live: new Map(),
    extractCfg: { ...EXTRACT_DEFAULTS, auto: false },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: false },
    reviewCfg: baseReview(),
    now: NOW,
    sweepSuggestionsFn: () => {
      sweeps += 1
    },
    runEvolutionFn: async () => {
      evolves += 1
      return { steps: [] }
    },
  })
  assert.equal(sweeps, 1, 'evolve 关闭不影响 sweepSuggestions')
  assert.equal(evolves, 0, 'evolve.enabled=false 不调用 runEvolution')
  assert.equal(res.evolved, false)
  assert.equal(res.report, null)
  assert.equal(store.getMeta('evolve_last_at', null), null, '不写 evolve_last_at')
  closeDb(db)
})

// ─────────────────────────────────────────────────────────────
// 二、interval / 顺序 / 失败隔离
// ─────────────────────────────────────────────────────────────

test('evolve interval：未到不重复；到期先写 evolve_last_at 再 await；满 interval 再跑', async () => {
  const { db, store } = fixture('tick-interval')
  const calls = []
  const lastAtDuringCall = []
  const evolveCfg = { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30 }
  const deps = (now) => ({
    store,
    live: new Map(),
    extractCfg: { ...EXTRACT_DEFAULTS, auto: false },
    evolveCfg,
    reviewCfg: baseReview({ enabled: false }),
    now,
    sweepSuggestionsFn: () => {},
    runEvolutionFn: async (args) => {
      calls.push(args)
      lastAtDuringCall.push(store.getMeta('evolve_last_at', null))
      return { at: String(now), steps: [] }
    },
  })
  const r1 = await runTickOnce(deps(NOW))
  assert.equal(r1.evolved, true)
  assert.equal(calls.length, 1)
  assert.equal(lastAtDuringCall[0], String(NOW), '必须先写 evolve_last_at 再 await runEvolutionFn')

  const r2 = await runTickOnce(deps(NOW + 10 * 60000))
  assert.equal(r2.evolved, false, '距上次 10 分钟 < 30 分钟，不应重复演化')
  assert.equal(calls.length, 1)
  assert.equal(store.getMeta('evolve_last_at'), String(NOW), '未到 interval 不改水位')

  const r3 = await runTickOnce(deps(NOW + 30 * 60000))
  assert.equal(r3.evolved, true, '满 30 分钟应再次演化')
  assert.equal(calls.length, 2)
  assert.equal(lastAtDuringCall[1], String(NOW + 30 * 60000))
  closeDb(db)
})

test('单步失败隔离：extract 抛错仍 sweep+evolve；evolve 抛错不冒出 tick；规划抛错仍 sweep', async () => {
  const { db, store } = fixture('tick-isolation')
  let sweeps = 0
  const logs = []
  const r1 = await runTickOnce({
    store,
    live: dueLive(),
    extractCfg: { ...EXTRACT_DEFAULTS, auto: true },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30 },
    reviewCfg: baseReview({ enabled: false }),
    now: NOW,
    runExtraction: async () => {
      throw new Error('boom-extract')
    },
    sweepSuggestionsFn: () => {
      sweeps += 1
    },
    runEvolutionFn: async () => ({ at: 'ok', steps: [{ step: 'reinforce', ok: true }] }),
    log: (m) => logs.push(String(m)),
  })
  assert.equal(r1.extracted, 0, '提取失败不计入 extracted')
  assert.equal(sweeps, 1, '提取失败不阻断 sweep')
  assert.equal(r1.evolved, true, '提取失败不阻断 evolve')
  assert.ok(logs.some((m) => m.includes('boom-extract')), '提取失败应记日志')

  // 规划本身抛错：仍 sweep + evolve
  const r2 = await runTickOnce({
    store,
    live: dueLive(),
    extractCfg: { ...EXTRACT_DEFAULTS, auto: true },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30 },
    reviewCfg: baseReview({ enabled: false }),
    now: NOW + 31 * 60000,
    runExtraction: async () => ({}),
    planAutoExtractFn: () => {
      throw new Error('boom-plan')
    },
    sweepSuggestionsFn: () => {
      sweeps += 1
    },
    runEvolutionFn: async () => ({ at: 'ok2', steps: [] }),
    log: (m) => logs.push(String(m)),
  })
  assert.equal(r2.extracted, 0)
  assert.equal(sweeps, 2)
  assert.equal(r2.evolved, true)

  // evolve 抛错：不冒出 tick，sweep 已执行
  const r3 = await runTickOnce({
    store,
    live: new Map(),
    extractCfg: { ...EXTRACT_DEFAULTS, auto: false },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30 },
    reviewCfg: baseReview({ enabled: false }),
    now: NOW + 62 * 60000,
    sweepSuggestionsFn: () => {
      sweeps += 1
    },
    runEvolutionFn: async () => {
      throw new Error('boom-evolve')
    },
    log: (m) => logs.push(String(m)),
  })
  assert.equal(r3.evolved, true)
  assert.equal(r3.report, null)
  assert.equal(sweeps, 3)
  assert.ok(logs.some((m) => m.includes('boom-evolve')), 'evolve 失败应记日志')
  closeDb(db)
})

// ─────────────────────────────────────────────────────────────
// 三、extract.auto=true 回归
// ─────────────────────────────────────────────────────────────

test('extract.auto=true 回归：due + captureAllowed 才提取；compactPending 合并且清空；capture off 不提取', async () => {
  const { db, store } = fixture('tick-auto-on')
  const calls = []
  const compact = new Set(['s-due', 's-compact'])
  const res = await runTickOnce({
    store,
    live: dueLive(),
    compactPending: compact,
    extractCfg: { ...EXTRACT_DEFAULTS, auto: true, enabled: true },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: false },
    reviewCfg: baseReview(),
    now: NOW,
    captureAllowed: () => true,
    runExtraction: async (id, opts) => {
      calls.push({ id, opts })
      return { ok: true }
    },
    sweepSuggestionsFn: () => {},
    runEvolutionFn: async () => {
      throw new Error('evolve.enabled=false 不应调用')
    },
  })
  assert.equal(compact.size, 0, 'compactPending 应被清空')
  assert.equal(calls.length, 2)
  const due = calls.find((c) => c.id === 's-due')
  assert.deepEqual(due.opts, { reason: 'idle', force: true }, '已在 due 的会话不重复追加 compaction')
  const comp = calls.find((c) => c.id === 's-compact')
  assert.deepEqual(comp.opts, { reason: 'compaction', force: true }, '压缩前触发的会话应并入并优先执行')
  assert.equal(res.extracted, 2)
  assert.equal(res.evolved, false, 'evolve.enabled=false 不跑 evolve')

  // capture off（会话级）：候选被剔除，不调用 runExtraction，但 sweep/evolve 照常
  let swept = 0
  let evolved = 0
  const blocked = []
  const r2 = await runTickOnce({
    store,
    live: dueLive(NOW, 's-capture-off'),
    extractCfg: { ...EXTRACT_DEFAULTS, auto: true, enabled: true },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30 },
    reviewCfg: baseReview({ enabled: false }),
    now: NOW,
    captureAllowed: (id) => id !== 's-capture-off',
    runExtraction: async (id, opts) => {
      blocked.push([id, opts])
    },
    sweepSuggestionsFn: () => {
      swept += 1
    },
    runEvolutionFn: async () => {
      evolved += 1
      return { steps: [] }
    },
  })
  assert.equal(blocked.length, 0, 'capture=off 的会话不得被提取')
  assert.equal(r2.extracted, 0)
  assert.equal(swept, 1, 'capture=off 不影响 sweep')
  assert.equal(evolved, 1, 'capture=off 不影响 evolve')
  closeDb(db)
})

test('m10：planAutoExtract 抛错时同样清空 compactPending，且不阻断 sweep / evolve', async () => {
  const { db, store } = fixture('tick-plan-throw-compact')
  const compact = new Set(['s-stale-1', 's-stale-2'])
  let sweeps = 0
  let evolved = 0
  const logs = []
  const res = await runTickOnce({
    store,
    live: new Map(),
    compactPending: compact,
    extractCfg: { ...EXTRACT_DEFAULTS, auto: true, enabled: true },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30 },
    reviewCfg: baseReview({ enabled: false }),
    now: NOW,
    planAutoExtractFn: () => {
      throw new Error('boom-plan-compact')
    },
    runExtraction: async () => {
      throw new Error('规划抛错时不应调用提取')
    },
    sweepSuggestionsFn: () => {
      sweeps += 1
    },
    runEvolutionFn: async () => {
      evolved += 1
      return { steps: [] }
    },
    log: (m) => logs.push(String(m)),
  })
  assert.equal(compact.size, 0, '规划抛错分支也必须清空 compactPending')
  assert.equal(res.extracted, 0)
  assert.equal(res.evolved, true)
  assert.equal(sweeps, 1)
  assert.equal(evolved, 1)
  assert.ok(logs.some((m) => m.includes('boom-plan-compact')))
  closeDb(db)
})

test('m10：未注入 captureAllowed 时默认由 extractCfg.enabled 推导（enabled=false 不放行，enabled=true 放行）', async () => {
  const { db, store } = fixture('tick-default-capture')
  const calls = []
  const common = {
    store,
    live: dueLive(),
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: false },
    reviewCfg: baseReview({ enabled: false }),
    now: NOW,
    runExtraction: async (id, opts) => {
      calls.push([id, opts])
    },
    sweepSuggestionsFn: () => {},
    runEvolutionFn: async () => {
      throw new Error('evolve.enabled=false 不应调用')
    },
  }
  // 不传 captureAllowed，extractCfg.enabled=false：默认闸门必须拒绝（不是恒放行）
  const off = await runTickOnce({ ...common, extractCfg: { ...EXTRACT_DEFAULTS, auto: true, enabled: false } })
  assert.equal(calls.length, 0, 'enabled=false 且未注入 captureAllowed 时默认闸门必须拒绝提取')
  assert.equal(off.extracted, 0)
  // 不传 captureAllowed，extractCfg.enabled=true：默认放行并提取（正向对照）
  calls.length = 0
  const on = await runTickOnce({ ...common, extractCfg: { ...EXTRACT_DEFAULTS, auto: true, enabled: true } })
  assert.equal(calls.length, 1, 'enabled=true 默认闸门应放行')
  assert.equal(on.extracted, 1)
  closeDb(db)
})

// ─────────────────────────────────────────────────────────────
// 四、集成：tick → runEvolution → review（假 llm）
// ─────────────────────────────────────────────────────────────

test('集成：tick 触发真实 runEvolution → review 产生 pending memory-review 建议；evolve_last_run 含 review；extract 未运行；units 不变', async () => {
  const { db, store } = fixture('tick-review-integration')
  const NOW2 = Date.now()
  const inserted = store.insertUnit({
    id: 'u-review-smoke',
    track: 'memory',
    scope: 'global',
    kind: 'rule',
    content: '规则：提交前必须跑全量测试，并在提交信息里写明影响范围。',
    createdAt: NOW2 - 60000,
  })
  const unit = store.getUnit(inserted.id)
  store.setMeta('extract_last_route', JSON.stringify({ provider: 'fake', model: 'fake-model' }))
  const llmCalls = []
  const gateAnswer = JSON.stringify({ decision: 'review', reason: '可改写得更清晰' })
  const fullAnswer = JSON.stringify({
    verdict: 'rewrite',
    reason: '补充回滚方式，更完整',
    proposed: { content: '规则：提交前必须跑全量测试，并在提交信息里写明影响范围与回滚方式。' },
  })
  const fakeLlm = {
    stream(options) {
      llmCalls.push(options)
      const text = options.system === REVIEW_GATE_SYSTEM ? gateAnswer : options.system === REVIEW_SYSTEM ? fullAnswer : ''
      assert.ok(text, '假 llm 收到未知 system 提示词')
      return (async function* () {
        for (let i = 0; i < text.length; i += 30) yield { type: 'text-delta', text: text.slice(i, i + 30) }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 0 } }
      })()
    },
  }
  const extractCalls = []
  const res = await runTickOnce({
    store,
    live: dueLive(NOW2),
    extractCfg: { ...EXTRACT_DEFAULTS, auto: false, enabled: true },
    evolveCfg: { ...EVOLVE_DEFAULTS, enabled: true, intervalMinutes: 30, artifactCwd: null },
    // 默认配置：review.enabled=true / dryRun=true / dailyBudget=20 / batchSize=8 / staleDays=30
    reviewCfg: baseReview({ ...REVIEW_DEFAULTS, allowModelDecide: false }),
    runtime: { llm: fakeLlm },
    now: NOW2,
    runExtraction: async (...args) => {
      extractCalls.push(args)
    },
    sweepSuggestionsFn: () => {},
  })
  assert.equal(extractCalls.length, 0, 'extract.auto=false，不得运行提取')
  assert.equal(res.extracted, 0)
  assert.equal(res.evolved, true)
  assert.ok(res.report, '应得到 runEvolution 报告')
  const reviewStep = res.report.steps.find((s) => s.step === 'review')
  assert.ok(reviewStep, `report 应含 review 步：${JSON.stringify(res.report.steps.map((s) => s.step))}`)
  assert.equal(reviewStep.ok, true)
  assert.equal(reviewStep.mode, 'suggest-only')
  assert.equal(reviewStep.gateCalls, 1)
  assert.equal(reviewStep.fullCalls, 1)
  assert.equal(reviewStep.suggested, 1)
  assert.equal(llmCalls.length, 2, 'gate + full 各一次调用')

  // evolve_last_run 落库且含 review 步
  const lastRun = JSON.parse(store.getMeta('evolve_last_run'))
  const recordedReview = lastRun.steps.find((s) => s.step === 'review')
  assert.ok(recordedReview, 'evolve_last_run 应含 review 步')
  assert.equal(recordedReview.ok, true)
  assert.equal(recordedReview.mode, 'suggest-only')

  // 出现 pending memory-review 建议；units 内容/版本/状态不变（任何模式都不自动改 units）
  const pending = store.listSuggestions({ status: 'pending' }).filter((s) => s.kind === 'memory-review')
  assert.equal(pending.length, 1, `应有 1 条 pending memory-review 建议，实际 ${pending.length}`)
  const payload = JSON.parse(pending[0].payload)
  assert.equal(payload.verdict, 'rewrite')
  assert.equal(payload.unitId, unit.id)
  assert.equal(payload.baseVersion, 1)
  assert.equal(payload.baseHash, unit.content_hash)
  assert.equal(payload.proposed.content, '规则：提交前必须跑全量测试，并在提交信息里写明影响范围与回滚方式。')
  const after = store.getUnit(unit.id)
  assert.equal(after.content, unit.content, 'suggest-only：源条正文不得被自动改写')
  assert.equal(Number(after.version), 1)
  assert.equal(after.status, 'active')

  // 预算/成本账本：两次调用按 review:gate / review:full 记账
  const ledger = JSON.parse(store.getMeta('cost:ledger', '[]'))
  assert.ok(ledger.some((row) => row.layer === 'review:gate'), 'cost-ledger 应记 review:gate')
  assert.ok(ledger.some((row) => row.layer === 'review:full'), 'cost-ledger 应记 review:full')

  // 日预算：review:day 记 2 次 calls
  const day = JSON.parse(store.getMeta('review:day', '{}'))
  assert.equal(day.calls, 2)
  closeDb(db)
})

// ─────────────────────────────────────────────────────────────
// 五、CLI：evolve 不传 llm
// ─────────────────────────────────────────────────────────────

test('CLI evolve 不传 llm：退出码 0，review 步 skipped:"no-llm"，不产生建议/不写评审状态', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'memcore-cli-evolve-')), 'mem.db')
  const run = spawnSync(process.execPath, ['bin/mem.js', 'evolve', '--json', '--db', file], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(run.status, 0, `CLI evolve 应退出 0；stderr=${run.stderr}`)
  let report
  try {
    report = JSON.parse(run.stdout)
  } catch (error) {
    assert.fail(`CLI --json 输出不是合法 JSON：${run.stdout.slice(0, 400)} (${error.message})`)
  }
  const reviewStep = report.steps.find((s) => s.step === 'review')
  assert.ok(reviewStep, '默认 review.enabled=true 时 report 应有 review 步')
  assert.equal(reviewStep.ok, true)
  assert.equal(reviewStep.skipped, 'no-llm', '无 llm 时必须明确 skipped:"no-llm"，不调用模型')
  // 不写建议/评审状态
  const db = openDb(file)
  migrate(db)
  const store = new Store(db)
  assert.equal(store.listSuggestions({ status: 'pending' }).length, 0, '无 llm 不应产生任何建议')
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM review_state').get().n), 0, '无 llm 不应写 review_state')
  assert.equal(store.getMeta('review:day', null), null, '无 llm 不应消耗评审预算')
  closeDb(db)
})
