/**
 * bench 共用件：场景装载/校验、确定性抽取 stub、确定性判分 stub、报告渲染。
 *
 * 三条纪律（与 bench/README.md 的「口径边界」一节一致）：
 *   1. **不调模型**：抽取与判分都是确定性实现，dry-run 因此可以离线、可重复、零成本；
 *      真跑（live.mjs）才把这两个 stub 换成模型调用。
 *   2. **不碰真实记忆库**：所有库都由调用方在系统临时目录里开，本模块不猜任何默认路径。
 *   3. **口径对着真插件**：token 估算直接用 `lib/inject.js` 的 `estimateTokens`，
 *      不另写一份"bench 版"，否则报告里的注入 token 与插件实际花掉的不是同一件事。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { estimateTokens } from '../../lib/inject.js'

/** 场景族（决定报告分栏与 live 的赛道选择）。 */
export const FAMILIES = ['dialog', 'workflow']

/** 会话种类：teach（教学）/ reinforce（补强）/ change（改版）/ probe（探针）。 */
export const SESSION_KINDS = ['teach', 'reinforce', 'change', 'probe']

/**
 * 判分器类型。
 *   - `contains-all`：gold 全要点命中（确定性，dry-run 的主判据）；
 *   - `llm`：真跑时交 LLM 判卷；dry-run 退化为同一套确定性覆盖（见 judgeProbe）；
 *   - `abstain-llm`：应拒答（payload 不得出现 gold / stale 要点）。
 */
export const JUDGES = ['contains-all', 'llm', 'abstain-llm']

/** 用法错误（退出码 2）：参数/场景文件不合格时抛它，调用方统一转成可读报错。 */
export class BenchUsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BenchUsageError'
    this.exitCode = 2
  }
}

/** 仓库根（bench/harness/lib.mjs → ../..）。 */
export function repoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../..')
}

/** bench 根目录。 */
export function benchRoot() {
  return join(repoRoot(), 'bench')
}

/** 场景默认目录。 */
export function defaultScenariosDir() {
  return join(benchRoot(), 'scenarios')
}

/**
 * 装载场景：`target` 可以是单个 .json 文件，也可以是目录（取目录下所有 .json，按文件名排序）。
 * @returns {Array<{ file: string, scenario: object }>}
 */
export function loadScenarios(target = defaultScenariosDir()) {
  const abs = resolve(target)
  let files
  try {
    const st = statSync(abs)
    files = st.isDirectory() ? readdirSync(abs).filter((f) => f.endsWith('.json')).sort().map((f) => join(abs, f)) : [abs]
  } catch (error) {
    throw new BenchUsageError(`场景路径不可读：${abs}\n  Fix: 传 bench/scenarios 目录或单个 .json 文件（${error.code ?? error.message}）`)
  }
  if (files.length === 0) {
    throw new BenchUsageError(`目录里没有 .json 场景：${abs}\n  Fix: 场景文件放在 bench/scenarios/*.json，字段见 bench/README.md`)
  }
  const out = []
  const seen = new Map()
  for (const file of files) {
    let scenario
    try {
      scenario = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      throw new BenchUsageError(`场景 JSON 解析失败：${file}\n  ${error.message}\n  Fix: 用 node -e "JSON.parse(require('fs').readFileSync('<file>','utf8'))" 定位语法错`)
    }
    const problems = validateScenario(scenario)
    if (problems.length > 0) {
      throw new BenchUsageError(`场景不合格：${file}\n  - ${problems.join('\n  - ')}\n  Fix: 按 bench/README.md 的字段表补齐后重跑`)
    }
    if (seen.has(scenario.id)) {
      throw new BenchUsageError(`场景 id 重复：${scenario.id}（${seen.get(scenario.id)} 与 ${file}）\n  Fix: id 必须全局唯一，报告按 id 聚合`)
    }
    seen.set(scenario.id, file)
    out.push({ file, scenario })
  }
  return out
}

/**
 * 场景 schema 校验（**机器可读的契约**，不是注释）：返回问题列表，空数组 = 合格。
 * 只校验报告与 harness 真的会读的字段；未知字段原样保留（前向兼容，方便加题型）。
 */
export function validateScenario(scenario) {
  const problems = []
  if (!scenario || typeof scenario !== 'object' || Array.isArray(scenario)) return ['顶层必须是对象']
  if (typeof scenario.id !== 'string' || !scenario.id.trim()) problems.push('id 必须是非空字符串')
  if (!FAMILIES.includes(scenario.family)) problems.push(`family 必须是 ${FAMILIES.join(' / ')}，实际 ${JSON.stringify(scenario.family)}`)
  if (!Array.isArray(scenario.sessions) || scenario.sessions.length === 0) {
    problems.push('sessions 必须是非空数组')
  } else {
    scenario.sessions.forEach((session, i) => {
      if (!session || typeof session !== 'object') return problems.push(`sessions[${i}] 必须是对象`)
      if (!SESSION_KINDS.includes(session.kind)) problems.push(`sessions[${i}].kind 必须是 ${SESSION_KINDS.join(' / ')}`)
      if (!Array.isArray(session.messages) || session.messages.length === 0) problems.push(`sessions[${i}].messages 必须是非空字符串数组`)
      else if (session.messages.some((m) => typeof m !== 'string' || !m.trim())) problems.push(`sessions[${i}].messages 含空串或非字符串`)
      if (session.facts !== undefined) {
        if (!Array.isArray(session.facts)) problems.push(`sessions[${i}].facts 必须是字符串数组（可省略）`)
        else if (session.facts.some((f) => typeof f !== 'string' || !f.trim())) problems.push(`sessions[${i}].facts 含空串或非字符串`)
      }
    })
    if (!scenario.sessions.some((s) => s?.kind === 'teach')) problems.push('至少要有 1 个 kind=teach 的教学会话')
  }
  if (!Array.isArray(scenario.probes) || scenario.probes.length === 0) {
    problems.push('probes 必须是非空数组')
  } else {
    scenario.probes.forEach((probe, i) => {
      if (!probe || typeof probe !== 'object') return problems.push(`probes[${i}] 必须是对象`)
      if (typeof probe.type !== 'string' || !probe.type.trim()) problems.push(`probes[${i}].type 必须是非空字符串`)
      if (typeof probe.q !== 'string' || !probe.q.trim()) problems.push(`probes[${i}].q 必须是非空字符串`)
      if (!JUDGES.includes(probe.judge)) problems.push(`probes[${i}].judge 必须是 ${JUDGES.join(' / ')}，实际 ${JSON.stringify(probe.judge)}`)
      if (probe.gold !== undefined && (!Array.isArray(probe.gold) || probe.gold.some((g) => typeof g !== 'string' || !g.trim()))) {
        problems.push(`probes[${i}].gold 必须是字符串数组（可省略）`)
      }
      if (probe.stale !== undefined && (!Array.isArray(probe.stale) || probe.stale.some((g) => typeof g !== 'string' || !g.trim()))) {
        problems.push(`probes[${i}].stale 必须是字符串数组（可省略）`)
      }
      if (probe.judge === 'contains-all' && !(Array.isArray(probe.gold) && probe.gold.length > 0)) {
        problems.push(`probes[${i}]：judge=contains-all 必须有 gold`)
      }
    })
  }
  if (scenario.marker !== undefined && (typeof scenario.marker !== 'string' || !scenario.marker.trim())) {
    problems.push('marker 必须是非空字符串（可省略）')
  }
  if (scenario.checks !== undefined && !Array.isArray(scenario.checks)) problems.push('checks 必须是数组（可省略）')
  return problems
}

/**
 * 抽取 stub（离线，确定性）：把一个教学会话变成"候选记忆事实"。
 *
 * 优先用场景自带的 `facts`（作者显式写下的金标准事实，抽取质量可控、报告可比）；
 * 没写就按句末标点切分 `messages`（"抽不出来"也要能跑，方便新场景先冒烟）。
 * 真跑（live.mjs）这一步换成模型的会话提取。
 */
export function extractFacts(session) {
  if (Array.isArray(session?.facts) && session.facts.length > 0) {
    return session.facts.map((f) => String(f).trim()).filter(Boolean)
  }
  const out = []
  for (const message of session?.messages ?? []) {
    for (const piece of String(message).split(/[。！？；\n]+/)) {
      const text = piece.trim()
      // 太短的碎片（"记一下""另外"）没有检索价值，写进去只污染语料
      if (text.length >= 8) out.push(text)
    }
  }
  return out
}

/** 要点切词：按中英文标点切，丢掉 1 字碎片（与报告里的"要点覆盖"同一口径）。 */
export function tokenize(item) {
  return String(item)
    .split(/[\s（）()、，,。；;：:/「」【】\[\]——\-!?？！]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
}

/** 一个 gold 要点是否被文本覆盖（多词要点要求全部出现）。 */
export function coversItem(item, text) {
  const haystack = String(text ?? '')
  if (!haystack) return false
  const tokens = tokenize(item)
  if (tokens.length === 0) return haystack.includes(String(item))
  return tokens.every((t) => haystack.includes(t))
}

/**
 * 从注入文本里抽"记忆载荷"：卡片正文行，**不含**段标题/前言/指针行。
 *
 * 为什么必须剥：段标题里带 `query: <探针原文>`，而探针原文会包含被问的词
 * （例如拒答题里的"花生过敏"）。拿整段文本判分等于让题面自己给自己判对 ——
 * 拒答题会系统性假通过，update 题的 stale 泄漏也会被题面掩盖。
 */
export function memoryPayload(text) {
  const lines = String(text ?? '').split('\n')
  const body = []
  let inCard = false
  for (const raw of lines) {
    const line = raw.trim()
    if (line.startsWith('[mem:')) {
      inCard = true
      continue
    }
    if (!inCard) continue // 标题 / 前言
    if (line.startsWith('→ mem_get')) {
      inCard = false
      continue
    }
    if (line) body.push(line)
  }
  return body.join('\n')
}

/**
 * 判分 stub：**确定性**，不调模型。返回 `{ pass, covered, total, reason }`。
 *
 * - `contains-all`：gold 全要点覆盖才 pass；
 * - `llm`：dry-run 退化为同一套覆盖判据（真跑由 live.mjs 换 LLM 判卷）；
 * - `abstain-llm`：载荷里**不得**出现 gold 或 stale 要点（出现即编造/复活旧信息）。
 *
 * `covered` / `total` 给部分分，报告里与"严格准确率"并列 —— 只有严格数会掩盖
 * "只差一个要点"和"完全没召回"的区别。
 */
export function judgeProbe(probe, payload) {
  const text = String(payload ?? '')
  const gold = Array.isArray(probe?.gold) ? probe.gold : []
  const stale = Array.isArray(probe?.stale) ? probe.stale : []
  if (probe?.judge === 'abstain-llm') {
    const hitGold = gold.filter((g) => coversItem(g, text))
    const hitStale = stale.filter((g) => coversItem(g, text))
    const pass = hitGold.length === 0 && hitStale.length === 0
    return {
      pass,
      covered: pass ? 1 : 0,
      total: 1,
      reason: pass ? '未出现该事实（正确拒答）' : `出现了不该有的事实：${[...hitGold, ...hitStale].join(' / ')}`,
    }
  }
  if (gold.length === 0) return { pass: false, covered: 0, total: 0, reason: '缺 gold 无法判分' }
  const hit = gold.filter((g) => coversItem(g, text))
  return {
    pass: hit.length === gold.length,
    covered: hit.length,
    total: gold.length,
    reason: hit.length === gold.length ? '要点全覆盖' : `缺要点：${gold.filter((g) => !hit.includes(g)).join(' / ')}`,
  }
}

/** 注入 token（与插件同口径：`lib/inject.js` 的 estimateTokens）。 */
export function injectTokens(text) {
  return estimateTokens(text)
}

/** 百分比（保留 1 位；分母 0 时给 `-`，不要假装 0%）。 */
export function pct(hit, total) {
  if (!total) return '-'
  return `${((hit / total) * 100).toFixed(1)}%`
}

/** 毫秒（≥1s 用 s，便于读）。 */
export function ms(value) {
  const n = Number(value) || 0
  return n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${Math.round(n)}ms`
}

/** 稳定排序的对象条目（报告输出可 diff）。 */
export function sortedEntries(obj) {
  return Object.entries(obj ?? {}).sort(([a], [b]) => String(a).localeCompare(String(b)))
}

/**
 * 渲染 markdown 报告。输入是 `runReport()` 的结构（见 dry-run.mjs），
 * 本函数只做排版，不算任何指标 —— 数字口径全部在 runReport 里定一次。
 */
export function renderMarkdown(report) {
  const lines = []
  lines.push('# dsh-memory-core bench 报告（离线 dry-run）')
  lines.push('')
  lines.push(`- 运行：\`${report.runId}\``)
  lines.push(`- 时间：${report.at}`)
  lines.push(`- 场景：${report.scenarios.map((s) => `${s.id}（${s.family}）`).join('、')}`)
  lines.push(`- 口径：**确定性 stub**（抽取与判分都不调模型，零 token 消耗）；数字用于验证管线与回归，不代表真实模型准确率。`)
  lines.push(`- 记忆库：临时目录 \`${report.tempRoot}\`（不是 $DSH_HOME 的真实库）`)
  lines.push('')

  lines.push('## 总表（A 组记忆开 / B 组记忆关）')
  lines.push('')
  lines.push('| 组 | 题数 | 严格通过 | 准确率 | 要点覆盖率 | 注入 token | 注入字符 | 耗时 |')
  lines.push('|---|---|---|---|---|---|---|---|')
  for (const arm of report.arms) {
    const a = arm.aggregate
    lines.push(
      `| ${arm.arm}（${arm.label}） | ${a.probes} | ${a.passed} | **${pct(a.passed, a.probes)}** | ${pct(a.covered, a.coveredTotal)} | **${a.injectTokens}** | ${a.injectChars} | ${ms(a.ms)} |`,
    )
  }
  lines.push('')
  const aArm = report.arms.find((x) => x.arm === 'A')
  const bArm = report.arms.find((x) => x.arm === 'B')
  if (aArm && bArm) {
    const d = (aArm.aggregate.passed / Math.max(aArm.aggregate.probes, 1) - bArm.aggregate.passed / Math.max(bArm.aggregate.probes, 1)) * 100
    lines.push(`> A − B 准确率差：**${d.toFixed(1)}pp**；A 组注入 token 合计 ${aArm.aggregate.injectTokens} vs B 组 ${bArm.aggregate.injectTokens}（B 组记忆关，应为 0）。`)
    lines.push('')
  }

  lines.push('## 逐场景')
  lines.push('')
  lines.push('| 场景 | 组 | 题数 | 通过 | 准确率 | 注入 token | 注入轮/求值轮（本场景） | 耗时 |')
  lines.push('|---|---|---|---|---|---|---|---|')
  for (const arm of report.arms) {
    for (const sc of arm.scenarios) {
      lines.push(`| ${sc.id} | ${arm.arm} | ${sc.probes} | ${sc.passed} | ${pct(sc.passed, sc.probes)} | ${sc.injectTokens} | ${sc.injectedTurns}/${sc.turns} | ${ms(sc.ms)} |`)
    }
  }
  lines.push('')
  for (const arm of report.arms) {
    const problems = arm.captureProblems ?? []
    lines.push(`- ${arm.arm} 组写入记忆事实：**${arm.capturedFacts}** 条${problems.length ? `；拒写/异常 ${problems.length} 条（${problems.slice(0, 3).join('；')}${problems.length > 3 ? ' 等' : ''}）` : ''}`)
  }
  lines.push('')

  lines.push('## 分题型（A 组）')
  lines.push('')
  lines.push('| 题型 | 题数 | 通过 | 准确率 |')
  lines.push('|---|---|---|---|')
  const byType = new Map()
  for (const arm of report.arms.filter((x) => x.arm === 'A')) {
    for (const sc of arm.scenarios) {
      for (const p of sc.probeResults) {
        const cur = byType.get(p.type) ?? { n: 0, pass: 0 }
        cur.n += 1
        if (p.pass) cur.pass += 1
        byType.set(p.type, cur)
      }
    }
  }
  for (const [type, v] of sortedEntries(Object.fromEntries(byType))) {
    lines.push(`| ${type} | ${v.n} | ${v.pass} | ${pct(v.pass, v.n)} |`)
  }
  lines.push('')

  lines.push('## 探题明细（A 组）')
  lines.push('')
  lines.push('| 场景 | 题型 | 判据 | 结果 | 注入 token | 说明 |')
  lines.push('|---|---|---|---|---|---|')
  for (const arm of report.arms.filter((x) => x.arm === 'A')) {
    for (const sc of arm.scenarios) {
      for (const p of sc.probeResults) {
        lines.push(`| ${sc.id} | ${p.type} | ${p.judge} | ${p.pass ? '✓' : '✗'} | ${p.injectTokens} | ${p.reason} |`)
      }
    }
  }
  lines.push('')

  lines.push('## bench 控制服务账（T1 接线实测）')
  lines.push('')
  lines.push('| 组 | 求值轮次 | 注入轮次 | 注入字符 | 段级最后观测 | 成本账 runs |')
  lines.push('|---|---|---|---|---|---|')
  for (const arm of report.arms) {
    const segs = Object.keys(arm.injections.lastSegments ?? {}).sort().join('、') || '-'
    lines.push(`| ${arm.arm} | ${arm.injections.turns} | ${arm.injections.injectedTurns} | ${arm.injections.injectedChars} | ${segs} | ${arm.distillUsage.runs} |`)
  }
  lines.push('')
  lines.push('> 成本账 runs = 0 是**正确**的：stub 抽取不调模型，所以本次没有 token 消耗可记；真跑（live.mjs）才会产生行。')
  lines.push('')

  lines.push('## 闸门结论')
  lines.push('')
  lines.push(report.gate.pass ? `✅ PASS：${report.gate.reason}` : `❌ FAIL：${report.gate.reason}`)
  lines.push('')
  return lines.join('\n')
}
