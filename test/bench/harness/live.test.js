/**
 * `bench/harness/live.mjs` 的失败出口回归（评审发现 F5）。
 *
 * F5（P3）：缺 `--provider` / `--model` 时的 Fix 让用户把 `BENCH_PROVIDER` / `BENCH_MODEL` 写进
 * `--env-file` 指向的文件，可 `readEnvFile()` 当时**只被用来读 API key**，没人取这两个键 ——
 * 照着提示做还是同样的错。本批的硬规矩是「每条失败出口必须给能用的 Fix」，所以这里把
 * "照着 Fix 做，问题真的消失"写成机器判据（不是读源码断言）。
 *
 * 为什么用 `HOME` 沙箱而不是 `--env-file <不存在的路径>`：Node 自身也认 `--env-file`，
 * 路径不存在时它会在脚本启动前就以退出码 9 失败（`node: <file>: not found`），
 * 那样测到的就不是本脚本的失败出口了。把 `HOME` 指向临时目录，默认路径
 * `$HOME/.config/memcore-bench/bench.env` 就是"未配置"，与真实用户的首次使用一致。
 *
 * 铁律：不真调模型。全程带 `--dry`，key 用假值（只走参数校验与计划输出）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ROOT = new URL('../../../', import.meta.url).pathname
const SCRIPT = join(ROOT, 'bench/harness/live.mjs')
/** 假的 key：本用例全程 `--dry`，一个网络请求都不会发出。 */
const FAKE_KEY = 'sk-test-not-a-real-key'

/** 造一个干净的假 HOME，返回 { home, envFile }；envFile 是脚本的默认读取位置。 */
function sandboxHome(lines = null) {
  const home = mkdtempSync(join(tmpdir(), 'memcore-live-home-'))
  const envFile = join(home, '.config', 'memcore-bench', 'bench.env')
  if (lines) {
    mkdirSync(join(home, '.config', 'memcore-bench'), { recursive: true })
    writeFileSync(envFile, `${lines.join('\n')}\n`)
  }
  return { home, envFile }
}

function run(argv = [], home) {
  const res = spawnSync(process.execPath, [SCRIPT, ...argv], {
    cwd: ROOT,
    encoding: 'utf8',
    // HOME 换掉 → 默认 env 文件落在沙箱里；顺便清掉真实环境可能带着的 key
    env: { ...process.env, HOME: home, DSH_BENCH_API_KEY: '' },
  })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

test('F5：缺 provider/model 时的 Fix 点名 BENCH_PROVIDER / BENCH_MODEL（否则修法不可用）', () => {
  const { home, envFile } = sandboxHome()
  const out = run([], home)
  assert.equal(out.status, 2, `缺参数必须是用法错误（退出码 2），实际 ${out.status}；stderr：${out.stderr.slice(-300)}`)
  assert.match(out.stderr, /--provider/)
  assert.match(out.stderr, /BENCH_PROVIDER/)
  assert.match(out.stderr, /BENCH_MODEL/)
  assert.ok(out.stderr.includes(envFile), `Fix 要给出确切文件路径，期望含 ${envFile}`)
})

test('F5：照着 Fix 把两个键写进它指的那个文件 → 同一个调用直接通过（修法真的有效）', () => {
  const { home, envFile } = sandboxHome([`DSH_BENCH_API_KEY=${FAKE_KEY}`, 'BENCH_PROVIDER=env-provider', 'BENCH_MODEL=env-model'])
  // 故意的：不传 --provider/--model/--env-file，完全依赖 Fix 里说的那个文件
  const out = run(['--dry'], home)
  assert.equal(out.status, 0, `按 Fix 配好 ${envFile} 之后必须能跑（--dry），实际 ${out.status}；stderr：${out.stderr.slice(-400)}`)
  assert.match(out.stdout, /env-provider\/env-model/, `计划里的模型必须来自 env 文件，实际：${out.stdout.slice(0, 400)}`)
})

test('F5：命令行参数优先于 env 文件（两处都写时不静默取文件）', () => {
  const { home } = sandboxHome([`DSH_BENCH_API_KEY=${FAKE_KEY}`, 'BENCH_PROVIDER=env-provider', 'BENCH_MODEL=env-model'])
  const out = run(['--provider', 'cli-provider', '--model', 'cli-model', '--dry'], home)
  assert.equal(out.status, 0, `stderr：${out.stderr.slice(-400)}`)
  assert.match(out.stdout, /cli-provider\/cli-model/)
  assert.doesNotMatch(out.stdout, /env-provider\/env-model/)
})

test('F5：只补一个键时，缺的那个仍然照实报（不给"全都好了"的错觉）', () => {
  const { home } = sandboxHome([`DSH_BENCH_API_KEY=${FAKE_KEY}`, 'BENCH_PROVIDER=env-provider'])
  const out = run(['--dry'], home)
  assert.equal(out.status, 2, '只写 provider 时仍然是用法错误')
  assert.match(out.stderr, /--model/)
  assert.doesNotMatch(out.stderr, /缺少被测模型配置：--provider/, 'provider 已由文件补上，不该再报缺')
})
