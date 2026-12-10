/**
 * `bench/harness/dry-run.mjs` 的报告口径回归（评审发现 F2）。
 *
 * F2（P2）：逐场景表里的 `turns` / `injectedTurns` 曾是 `bench.getRecallInjections()` 的
 * **整个 arm 累积值**（控制面按 `会话|轮次` 聚合、从不清零），于是从第二个场景起就把"到目前为止
 * 全部轮次"当成"本场景轮次"（实测 dialog-food 报 6、workflow-release 报 8 = 全部 8 轮）。
 * 旁边的 `ms` 早就是每场景增量 —— 同一张表里两个口径不一致，读的人必然被误导。
 *
 * 判据（可机器验证，且旧实现必红）：
 *   - 每个探题都是一个**独立会话**，所以每场景的 `turns` 必须恰等于它自己的 `probes`；
 *   - 各场景增量之和 = arm 的累积值（差出来就说明有场景外的注入，或口径又混了）；
 *   - 累积值仍然单列在 `arm.injections` 与 `aggregate` 里（不是被删掉）。
 *
 * 这里真跑脚本（不是读源码断言）：报告是**产物**，只有跑出来的数字才算证据。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ROOT = new URL('../../../', import.meta.url).pathname
const SCRIPT = join(ROOT, 'bench/harness/dry-run.mjs')

/** 跑一次 dry-run，返回 { status, report|null, stdout, stderr }。 */
function run(argv = []) {
  const outDir = join(mkdtempSync(join(tmpdir(), 'memcore-dryrun-test-')), 'out')
  const res = spawnSync(process.execPath, [SCRIPT, '--out', outDir, ...argv], { cwd: ROOT, encoding: 'utf8' })
  let report = null
  try {
    report = JSON.parse(readFileSync(join(outDir, 'report.json'), 'utf8'))
  } catch {
    report = null // 闸门不过时也给报告，但拿不到就如实回 null
  }
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', report }
}

test('F2：逐场景 turns/injectedTurns 是本场景增量，累积值另列', () => {
  const { status, report, stderr } = run()
  assert.equal(status, 0, `dry-run 必须通过，stderr：${stderr.slice(-400)}`)
  assert.ok(report, '拿不到 report.json')

  for (const arm of report.arms) {
    for (const sc of arm.scenarios) {
      assert.equal(
        sc.turns,
        sc.probes,
        `场景 ${sc.id}（${arm.arm}）的 turns 必须是本场景增量（每探题一个独立会话 = 一轮）：实际 ${sc.turns}，题数 ${sc.probes}`,
      )
      assert.ok(sc.injectedTurns <= sc.turns, `场景 ${sc.id}（${arm.arm}）的注入轮次不可能超过求值轮次`)
    }
    // 增量之和 = 臂级累积（场景之外没有注入 → 两个口径必须对得上）
    const sumTurns = arm.scenarios.reduce((n, sc) => n + sc.turns, 0)
    const sumInjected = arm.scenarios.reduce((n, sc) => n + sc.injectedTurns, 0)
    assert.equal(arm.aggregate.turns, sumTurns, '聚合值必须是各场景增量之和（单列）')
    assert.equal(arm.aggregate.injectedTurns, sumInjected)
    assert.equal(sumTurns, arm.injections.turns, '各场景增量之和应等于控制面的臂级累积值')
    assert.equal(sumInjected, arm.injections.injectedTurns)
  }

  // 反面对照：B 组（记忆关）各场景注入轮次必须全为 0，但求值轮次照常计数
  const b = report.arms.find((arm) => arm.arm === 'B')
  assert.ok(b.scenarios.every((sc) => sc.injectedTurns === 0 && sc.turns === sc.probes))
})

test('F2 负控：--break-capture 仍必须让闸门红（退出码 1，不是静默通过）', () => {
  const out = run(['--break-capture'])
  assert.equal(out.status, 1, `--break-capture 的退出码必须是 1，实际 ${out.status}`)
  assert.match(out.stdout, /FAIL/, '报告里要写明闸门不过')
})

/** 顺带钉住"脚本契约"那条：正常跑不能是 0 以外的码（防有人把闸门改成永远绿）。 */
test('F2：正常跑退出码 0，且报告里的闸门结论是 PASS', () => {
  const { status, report } = run()
  assert.equal(status, 0)
  assert.equal(report.gate.pass, true, `闸门结论：${JSON.stringify(report.gate)}`)
})
