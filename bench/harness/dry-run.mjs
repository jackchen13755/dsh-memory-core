#!/usr/bin/env node
/**
 * 离线冒烟：把「capture → 抽取 stub → recall → 注入 → 判分 stub → 报告」整条链路跑通。
 *
 * 它**不是**准确率基准，而是**接线体检**：
 *   - 真调 `lib/writer.js` 写入、`lib/recall.js` 检索、`lib/inject.js` 渲染（不是模拟）；
 *   - 走 `benchControl: true` 的 `lib/bench-control.js` 记账（T1 的真实消费方）；
 *   - A 组（记忆开）与 B 组（记忆关）同输入对照，出准确率 / 注入 token / 每场景耗时。
 * 抽取与判分是确定性 stub：**不调模型、不烧 token**；记忆库开在系统临时目录，**不碰 $DSH_HOME**。
 *
 * 用法：
 *   node bench/harness/dry-run.mjs                 # 默认场景库，输出 markdown 到 stdout
 *   node bench/harness/dry-run.mjs --out bench/out # 报告另存一份
 *   node bench/harness/dry-run.mjs --scenarios bench/scenarios
 *   node bench/harness/dry-run.mjs --break-capture # 负控：跳过写入，证明闸门能红（退出码 1）
 *
 * 退出码（脚本契约，别改语义）：
 *   0 = 管线通 + 闸门过；1 = 闸门不过（A 组没赢过 B 组 / B 组有注入 = 记忆关没关干净）；
 *   2 = 用法或场景文件不合格（报错里带 Fix）。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createBenchControl } from '../../lib/bench-control.js'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { InjectionLedger, renderRecallSection } from '../../lib/inject.js'
import { Recall } from '../../lib/recall.js'
import { Store } from '../../lib/store.js'
import { writeMemory } from '../../lib/writer.js'
import {
  BenchUsageError,
  defaultScenariosDir,
  extractFacts,
  injectTokens,
  judgeProbe,
  loadScenarios,
  memoryPayload,
  ms,
  pct,
  renderMarkdown,
} from './lib.mjs'

/**
 * 两臂的注入配置。**只差注入开关**，其余（预算/阈值）完全相同 ——
 * 对照组如果连检索参数都不同，比出来的差异就归因不到"记忆开关"上。
 */
const ARMS = {
  A: { label: '记忆开', recall: { threshold: 0, maxCards: 10, injectBudgetTokens: 6000, countInjections: false, firstTurnBoost: false } },
  B: { label: '记忆关', recall: { perTurn: false } },
}

const USAGE = `用法：node bench/harness/dry-run.mjs [选项]

  --scenarios <dir|file>  场景库（默认 bench/scenarios）
  --out <dir>             报告另存目录（默认只写系统临时目录）
  --break-capture         负控：跳过写入，用来证明闸门真的会红（预期退出码 1）
  -h, --help              显示本帮助

退出码：0 通过 / 1 闸门不过 / 2 用法或场景文件不合格`

function parseArgs(argv) {
  const opts = { scenarios: defaultScenariosDir(), out: null, breakCapture: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--break-capture') opts.breakCapture = true
    else if (arg === '--scenarios' || arg === '--out') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        throw new BenchUsageError(`${arg} 缺少值\n  Fix: ${arg} ${arg === '--out' ? '<目录>' : '<场景目录或 .json 文件>'}`)
      }
      if (arg === '--scenarios') opts.scenarios = value
      else opts.out = value
      i += 1
    } else {
      throw new BenchUsageError(`未知参数：${arg}\n  Fix: 跑 node bench/harness/dry-run.mjs --help 看可用选项`)
    }
  }
  return opts
}

/**
 * 跑一组（A 或 B）。
 *
 * 每个探题用**独立会话**：同一会话里第二次问同一件事会被注入账本的 `seen` 去重挡住，
 * 那测到的就不是检索能力而是"第二轮不重复推"。探题之间互不干扰才可比。
 */
function runArm(arm, loaded, tempRoot, { breakCapture }) {
  const dir = join(tempRoot, `arm-${arm}`)
  mkdirSync(dir, { recursive: true })
  const db = openDb(join(dir, 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const recall = new Recall(store, {})
  // 控制面按 arm 独立：注入账与成本账都只反映本组
  const bench = createBenchControl({ store, config: { benchControl: true } })
  // persistSeen: false —— bench 是离线跑，不必往临时库里写"已注入过"的水位
  const ledger = new InjectionLedger({ store, persistSeen: false })
  const started = performance.now()

  const scenarios = []
  let capturedFacts = 0
  const captureProblems = []

  for (const { scenario } of loaded) {
    const scenarioStart = performance.now()
    const sessionId = `bench:${arm}:${scenario.id}`
    /**
     * F2：`getRecallInjections()` 返回的是**整个 arm 的累积值**（控制面按 `会话|轮次` 聚合，
     * 从不清零）。旧实现在场景循环里直接读它当"本场景的 turns/injectedTurns"，
     * 于是第二个场景开始报的是累积数（实测 dialog-food 报 6、workflow-release 报 8 = 全部 8 轮）。
     * 这里取前后快照之差，与旁边 `ms` 的算法保持同一口径：**每个场景只报自己的增量**；
     * 累积值仍然单列在 `aggregate` 与臂级 `injections` 里。
     */
    const injectionsBefore = bench.getRecallInjections()

    // ① capture + 抽取 stub（A 组才写；B 组 = 记忆关，什么都不写）
    if (arm === 'A' && !breakCapture) {
      for (const session of scenario.sessions) {
        if (session.kind === 'probe') continue // 探针会话是"提问"，不是教学素材
        for (const fact of extractFacts(session)) {
          const res = writeMemory({
            store,
            recall,
            input: { content: fact, track: 'memory', scope: 'global', kind: 'fact' },
            origin: 'bench:stub',
            force: true,
          })
          if (res.status === 'written') capturedFacts += 1
          else captureProblems.push(`${scenario.id}: ${res.status} ${String(res.reason ?? '').slice(0, 40)}`)
        }
      }
    }

    // ② recall + 注入（真渲染）+ 判分 stub
    const probeResults = []
    for (const [index, probe] of scenario.probes.entries()) {
      const probeSession = `${sessionId}:probe:${index}`
      ledger.noteUserMessage(probeSession, probe.q)
      const turn = ledger.session(probeSession)?.turns ?? 1
      const res = renderRecallSection({
        store,
        recall,
        ledger,
        sessionId: probeSession,
        cwd: null,
        config: { recall: ARMS[arm].recall },
      })
      // T1 的真实消费点：把这次渲染记进 bench 控制服务（口径与 index.js 的钩子一致）
      bench.recordSegment('memory-core:recall', { sessionId: probeSession, turn }, res.text)
      const payload = memoryPayload(res.text)
      const judged = judgeProbe(probe, payload)
      probeResults.push({
        type: probe.type,
        judge: probe.judge,
        q: probe.q,
        pass: judged.pass,
        covered: judged.covered,
        total: judged.total,
        reason: judged.reason,
        injectTokens: injectTokens(res.text),
        chars: res.text.length,
        cards: res.cards ?? 0,
      })
    }

    const passed = probeResults.filter((p) => p.pass).length
    const injectionsAfter = bench.getRecallInjections()
    scenarios.push({
      id: scenario.id,
      family: scenario.family,
      probes: probeResults.length,
      passed,
      covered: probeResults.reduce((n, p) => n + p.covered, 0),
      coveredTotal: probeResults.reduce((n, p) => n + p.total, 0),
      injectTokens: probeResults.reduce((n, p) => n + p.injectTokens, 0),
      injectChars: probeResults.reduce((n, p) => n + p.chars, 0),
      // 每场景耗时只到今天为止的**本场景增量**（不是全 run 累计，否则后面的场景永远更慢）
      ms: performance.now() - scenarioStart,
      // 同理：轮次也只报**本场景增量**（前后快照之差），臂级累积值见 aggregate 与 arm.injections
      turns: injectionsAfter.turns - injectionsBefore.turns,
      injectedTurns: injectionsAfter.injectedTurns - injectionsBefore.injectedTurns,
      probeResults,
    })
  }

  const injections = bench.getRecallInjections()
  const distillUsage = bench.getDistillUsage()
  const aggregate = {
    probes: scenarios.reduce((n, s) => n + s.probes, 0),
    passed: scenarios.reduce((n, s) => n + s.passed, 0),
    covered: scenarios.reduce((n, s) => n + s.covered, 0),
    coveredTotal: scenarios.reduce((n, s) => n + s.coveredTotal, 0),
    injectTokens: scenarios.reduce((n, s) => n + s.injectTokens, 0),
    injectChars: scenarios.reduce((n, s) => n + s.injectChars, 0),
    ms: performance.now() - started,
    /**
     * 轮次的两个口径**分开放**（F2）：`turns` / `injectedTurns` 是各场景增量之和
     * （正常就等于臂级累积值，差出来就说明有场景外的注入）；臂级控制面账另有
     * `arm.injections`（控制面原值，含 `droppedTurns` 等），两者不互相顶替。
     */
    turns: scenarios.reduce((n, s) => n + s.turns, 0),
    injectedTurns: scenarios.reduce((n, s) => n + s.injectedTurns, 0),
    capturedFacts: 0,
  }
  if (arm === 'A') aggregate.capturedFacts = capturedFacts

  closeDb(db)
  return {
    arm,
    label: ARMS[arm].label,
    capturedFacts: arm === 'A' ? capturedFacts : 0,
    captureProblems,
    scenarios,
    aggregate,
    // 段级账只留摘要（lastSegments 的 at 是时间戳，进 JSON 会让报告每次都不同）
    injections: { turns: injections.turns, injectedTurns: injections.injectedTurns, injectedChars: injections.injectedChars, totalChars: injections.totalChars, droppedTurns: injections.droppedTurns, lastSegments: Object.fromEntries(Object.entries(injections.lastSegments).map(([k, v]) => [k, { chars: v.chars, injected: v.injected }])) },
    distillUsage: { runs: distillUsage.runs, input_chars: distillUsage.input_chars, output_tokens: distillUsage.output_tokens, unknown: distillUsage.unknown },
  }
}

/** 闸门判定：**必须能红**（`--break-capture` 就是它的负控）。 */
function decideGate(arms) {
  const a = arms.find((x) => x.arm === 'A')
  const b = arms.find((x) => x.arm === 'B')
  if (!a || !b) return { pass: false, reason: 'A/B 两组缺一，无法判定' }
  if (a.aggregate.probes === 0) return { pass: false, reason: '没有任何探题，管线等于没跑' }
  if (a.aggregate.injectTokens === 0) {
    return { pass: false, reason: 'A 组注入 0 token：召回/注入链路没产生任何记忆卡片（查 capture 是否真的写入，或 recall 是否命中）' }
  }
  if (b.aggregate.injectTokens !== 0) {
    return { pass: false, reason: `B 组（记忆关）注入了 ${b.aggregate.injectTokens} token：记忆关没关干净，A/B 差异不可归因` }
  }
  if (a.aggregate.passed <= b.aggregate.passed) {
    return {
      pass: false,
      reason: `A 组通过 ${a.aggregate.passed} 题 ≤ B 组 ${b.aggregate.passed} 题：记忆没有带来任何正确性增益（先看 A 组注入是否为空）`,
    }
  }
  return {
    pass: true,
    reason: `A 组 ${a.aggregate.passed}/${a.aggregate.probes}（${pct(a.aggregate.passed, a.aggregate.probes)}）严格优于 B 组 ${b.aggregate.passed}/${b.aggregate.probes}，且 A 组注入了 ${a.aggregate.injectTokens} token、B 组 0 token`,
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(USAGE)
    return 0
  }
  const loaded = loadScenarios(opts.scenarios)
  const tempRoot = join(tmpdir(), `memcore-bench-dry-${Date.now()}-${process.pid}`)
  mkdirSync(tempRoot, { recursive: true })

  const arms = [runArm('A', loaded, tempRoot, opts), runArm('B', loaded, tempRoot, opts)]
  const gate = decideGate(arms)
  const report = {
    runId: `dry-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    at: new Date().toISOString(),
    scenarios: loaded.map(({ scenario }) => ({ id: scenario.id, family: scenario.family, probes: scenario.probes.length })),
    tempRoot,
    negativeControl: opts.breakCapture,
    arms,
    gate,
  }
  const markdown = renderMarkdown(report)

  const reportJson = join(tempRoot, 'report.json')
  const reportMd = join(tempRoot, 'report.md')
  writeFileSync(reportJson, `${JSON.stringify(report, null, 2)}\n`)
  writeFileSync(reportMd, markdown)
  if (opts.out) {
    const outDir = resolve(opts.out)
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
    writeFileSync(join(outDir, 'report.md'), markdown)
  }

  process.stdout.write(`${markdown}\n`)
  console.log(`报告：${reportMd}`)
  console.log(`数据：${reportJson}`)
  if (opts.out) console.log(`另存：${resolve(opts.out)}`)
  if (opts.breakCapture) console.log('（本次是 --break-capture 负控：闸门应当为 FAIL 且退出码 1）')

  // 退出码是脚本契约：闸门不过就是 1，绝不用 0 假装跑过
  return gate.pass ? 0 : 1
}

try {
  process.exitCode = main()
} catch (error) {
  if (error instanceof BenchUsageError) {
    console.error(`✗ ${error.message}`)
    process.exitCode = error.exitCode
  } else {
    console.error(`✗ dry-run 异常：${error?.message ?? error}`)
    console.error('  Fix: 先跑 node --test test/ 确认插件自身没坏；再用 --scenarios 指向单场景文件定位')
    process.exitCode = 3
  }
}
