#!/usr/bin/env node
/**
 * 真跑入口（**骨架**：本轮不执行、不联网、不消耗 API 额度）。
 *
 * 为什么先交骨架：真跑要同时具备四件本仓目前没有的东西 ——
 *   ① 一个隔离的 bench profile（`dsh plugin --profile bench add <本仓>`）；
 *   ② 会话驱动（把场景消息真的喂给一个宿主 Agent，才能拿到 `systemPrompt.context` 注入后的应答）；
 *   ③ 抽取走真模型（本插件的 `extract.*` 会调 LLM，需要 provider/model 配置）；
 *   ④ LLM 判卷（dry-run 的确定性判据在真跑里不够用）。
 * 这四件都不是评测代码能自己解决的，缺一件就"能跑但数字没意义"。所以这一步只做**参数校验**：
 * 参数不全时说清缺什么、怎么补；参数齐全时打印将要花掉的调用量，然后**明确退出**（不假装跑过）。
 *
 * 用法：
 *   node bench/harness/live.mjs --help
 *   node bench/harness/live.mjs --provider deepseek-official --model deepseek-v4-flash --dry
 *   DSH_BENCH_API_KEY=... node bench/harness/live.mjs --provider <p> --model <m> --arm AB
 *
 * 退出码（脚本契约）：
 *   0 = 只做了计划输出（`--dry`）或 `--help`；
 *   2 = 参数/场景不合格（报错带 Fix）；
 *   3 = **缺 API key**：明确拒绝，不是"跑了一会儿才失败"；
 *   4 = 参数齐全但真跑通道尚未接线（本轮骨架的终态；报错列出还差哪几件）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { BenchUsageError, defaultScenariosDir, loadScenarios } from './lib.mjs'

const EXIT = { ok: 0, usage: 2, noKey: 3, notWired: 4 }

/** key 的读取位置（优先级从高到低；**绝不**从仓库内文件读，避免 key 进 git）。 */
const KEY_ENV = 'DSH_BENCH_API_KEY'
const DEFAULT_ENV_FILE = join(homedir(), '.config', 'memcore-bench', 'bench.env')
/**
 * env 文件里承载**模型配置**的两个键（`requireModel` 的 Fix 文案指的就是它们）。
 * 声明必须在 `USAGE` 之前：`USAGE` 是模块顶层模板字符串，引用 TDZ 里的 const 会在加载期抛
 * `Cannot access 'ENV_PROVIDER' before initialization`（整脚本起不来，比参数错更难查）。
 */
const ENV_PROVIDER = 'BENCH_PROVIDER'
const ENV_MODEL = 'BENCH_MODEL'

const USAGE = `用法：node bench/harness/live.mjs --provider <p> --model <m> [选项]

必需
  --provider <id>        被测模型 provider（如 deepseek-official）
  --model <id>           被测模型名（如 deepseek-v4-flash）

常用
  --arm <A|AB>           跑哪几组（默认 AB：A 记忆开 / B 记忆关）
  --judge-model <id>     判卷模型（默认同 --model）
  --scenarios <dir>      场景库（默认 bench/scenarios）
  --out <dir>            结果目录（默认 bench/results/live-<时间戳>）
  --env-file <path>      key 与模型配置文件（默认 ${DEFAULT_ENV_FILE}）
  --dry                  只做校验并打印计划，不执行
  -h, --help             本帮助

API key 只从环境变量 ${KEY_ENV} 或 --env-file 指向的文件读
（**不要**把它写进仓库里的任何文件）。未配置时会直接拒绝（退出码 3）。
--provider / --model 也可以省略，改用该文件里的 ${ENV_PROVIDER} / ${ENV_MODEL}（命令行优先）。

退出码：0 计划/帮助 · 2 参数或场景不合格 · 3 缺 key · 4 真跑通道未接线`

const KNOWN = new Set(['provider', 'model', 'judge-model', 'arm', 'scenarios', 'out', 'env-file', 'dry', 'help'])

function parseArgs(argv) {
  const opts = { arm: 'AB', scenarios: defaultScenariosDir(), dry: false, help: false, envFile: DEFAULT_ENV_FILE }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
      continue
    }
    if (!arg.startsWith('--')) throw new BenchUsageError(`多余的位置参数：${arg}\n  Fix: 所有参数都用 --name value 形式，跑 --help 看清单`)
    const name = arg.slice(2)
    if (!KNOWN.has(name)) {
      const suggestion = name === 'key' || name === 'api-key' ? `\n  Fix: key 不通过命令行传（会进 shell 历史）；用环境变量 ${KEY_ENV} 或 --env-file <path>` : '\n  Fix: 跑 node bench/harness/live.mjs --help 看可用参数'
      throw new BenchUsageError(`未知参数：--${name}${suggestion}`)
    }
    if (name === 'dry') {
      opts.dry = true
      continue
    }
    if (name === 'help') {
      opts.help = true
      continue
    }
    const value = argv[i + 1]
    if (!value || value.startsWith('--')) {
      throw new BenchUsageError(`--${name} 缺少值\n  Fix: --${name} <${name === 'out' || name === 'scenarios' || name === 'env-file' ? '路径' : '值'}>`)
    }
    opts[name === 'judge-model' ? 'judgeModel' : name === 'env-file' ? 'envFile' : name] = value
    i += 1
  }
  return opts
}

/**
 * 读 env 文件（`KEY=value`；`#` 开头跳过；不做变量展开——展开会引入难以审计的隐式来源）。
 *
 * F5：这个文件**同时承载 key 与模型配置**。旧版只有 key 从它读，而缺 provider/model 时的
 * Fix 文案却让用户把 `BENCH_PROVIDER` / `BENCH_MODEL` 写进同一个文件 —— 照着做还是同样的错，
 * 那是最坏的一类报错（把用户指到一条不生效的修法上）。所以这里真的读出这两个键并在
 * `main()` 里作为命令行参数的缺省值（命令行优先，文件次之，两者都没有才报错）。
 */
function readEnvFile(file) {
  if (!file || !existsSync(file)) return {}
  const out = {}
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
  }
  return out
}

/** 缺什么就说什么、怎么补也一起说（"未配置"不是错误信息，是待办）。 */
function requireModel(opts) {
  const missing = []
  if (!opts.provider) missing.push('--provider <id>')
  if (!opts.model) missing.push('--model <id>')
  if (missing.length > 0) {
    // 提示里的第二条修法必须**真的生效**（F5）：`main()` 已经从这里给的 env 文件读这两个键
    const file = opts.envFile || DEFAULT_ENV_FILE
    throw new BenchUsageError(
      `缺少被测模型配置：${missing.join('、')}\n  Fix: node bench/harness/live.mjs --provider deepseek-official --model deepseek-v4-flash --dry\n       或写进 ${file}：${ENV_PROVIDER}=<provider> 与 ${ENV_MODEL}=<model>（命令行参数优先于该文件）`,
    )
  }
  if (opts.arm !== 'A' && opts.arm !== 'AB') {
    throw new BenchUsageError(`--arm 只支持 A / AB，收到「${opts.arm}」\n  Fix: --arm AB 做 A/B 对照；--arm A 只跑记忆开的一组`)
  }
  if (opts.out !== undefined) {
    if (typeof opts.out !== 'string' || !opts.out.trim()) throw new BenchUsageError('--out 必须是非空路径')
    if (isAbsolute(opts.out) && !opts.out.startsWith(homedir()) && !opts.out.includes('dsh-memory-core')) {
      // 只是提醒，不阻断：用户可能确实想写别处（沙箱策略由宿主负责）
      console.error(`[live] 注意：--out 指向仓库外（${opts.out}），确认沙箱允许写该目录`)
    }
  }
}

/** 计划输出：让"将要花多少钱"在**执行前**可见。 */
function printPlan({ opts, loaded, keySource, keyMask }) {
  const sessions = loaded.reduce((n, { scenario }) => n + scenario.sessions.filter((s) => s.kind !== 'probe').length, 0)
  const messages = loaded.reduce((n, { scenario }) => n + scenario.sessions.reduce((m, s) => m + (s.messages?.length ?? 0), 0), 0)
  const probes = loaded.reduce((n, { scenario }) => n + scenario.probes.length, 0)
  const arms = opts.arm === 'AB' ? 2 : 1
  const captureCalls = sessions * arms
  const judgeCalls = probes * arms
  console.log('[live] 计划（本轮骨架：打印后退出，不执行）')
  console.log(`  场景：${loaded.map(({ scenario }) => `${scenario.id}(${scenario.family})`).join('、')}`)
  console.log(`  组：  ${opts.arm}（${arms} 组）`)
  console.log(`  模型：${opts.provider}/${opts.model}；判卷：${opts.judgeModel ? opts.judgeModel : `同被测`}`)
  console.log(`  预计调用：会话提取 ${captureCalls} 次（${sessions} 个教学会话 × ${arms} 组）+ 判卷 ${judgeCalls} 次（${probes} 题 × ${arms} 组）`)
  console.log(`  输入规模：${messages} 条场景消息（真跑还要加上宿主 system prompt 与注入段）`)
  console.log(`  凭据来源：${keySource}（${keyMask}）`)
  console.log(`  结果目录：${opts.out ?? `bench/results/live-<时间戳>`}`)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(USAGE)
    return EXIT.ok
  }
  /**
   * F5：env 文件先读，再校验模型配置 —— 顺序反了就会出现"放文件的修法还没生效就先报缺参数"。
   * 优先级：命令行 > env 文件；两者都没有才由 `requireModel` 报错并给出两条都能用的 Fix。
   */
  const fileEnv = readEnvFile(opts.envFile)
  if (!opts.provider && fileEnv[ENV_PROVIDER]) opts.provider = fileEnv[ENV_PROVIDER]
  if (!opts.model && fileEnv[ENV_MODEL]) opts.model = fileEnv[ENV_MODEL]
  // 模型配置先校验：场景装载会读盘，别让"参数错了"先付出 IO
  requireModel(opts)
  const loaded = loadScenarios(opts.scenarios)

  const key = process.env[KEY_ENV] || fileEnv[KEY_ENV] || fileEnv.BENCH_API_KEY
  const keySource = process.env[KEY_ENV] ? `环境变量 ${KEY_ENV}` : fileEnv[KEY_ENV] || fileEnv.BENCH_API_KEY ? `--env-file ${opts.envFile}` : null
  if (!key) {
    console.error(`✗ 缺少 API key：本次**不会**调用任何模型（也没有发起任何网络请求）。`)
    console.error(`  Fix: export ${KEY_ENV}=<your-key>            # 推荐：不落盘`)
    console.error(`       或 node bench/harness/live.mjs ... --env-file ${opts.envFile}（文件内容形如 ${KEY_ENV}=sk-...）`)
    console.error(`       只想先验证管线：node bench/harness/dry-run.mjs（离线、零 token）`)
    return EXIT.noKey
  }

  printPlan({ opts, loaded, keySource, keyMask: `${String(key).slice(0, 3)}***` })
  if (opts.dry) {
    console.log('[live] --dry：只做校验与计划输出，退出码 0。')
    return EXIT.ok
  }

  console.error('✗ 真跑通道尚未接线（本轮交付只到骨架）。还差四项，缺一项数字就没有意义：')
  console.error('  1) 隔离的 bench profile：dsh plugin --profile bench add <本仓路径>（A 组 dataDir 指向临时目录，B 组插件 disabled）')
  console.error('  2) 会话驱动：把场景消息真的喂给宿主 Agent，才能拿到 systemPrompt.context 注入后的应答（dry-run 直接读注入文本）')
  console.error('  3) 抽取接真模型：本插件 extract.* 会调 LLM，需要在 bench profile 里配 provider/model（默认关掉自动提取时数据不会进库）')
  console.error('  4) LLM 判卷：把 lib.mjs 的 judgeProbe 换成模型判卷（含 abstain 判据）')
  console.error('  现阶段请用：node bench/harness/dry-run.mjs（离线全链路，退出码 0/1 即管线健康度）')
  return EXIT.notWired
}

try {
  process.exitCode = main()
} catch (error) {
  if (error instanceof BenchUsageError) {
    console.error(`✗ ${error.message}`)
    process.exitCode = EXIT.usage
  } else {
    console.error(`✗ live 异常：${error?.message ?? error}`)
    console.error('  Fix: 先跑 node bench/harness/dry-run.mjs 确认场景库与插件本身没问题')
    process.exitCode = 5
  }
}
