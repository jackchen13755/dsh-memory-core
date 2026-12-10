/**
 * T1：bench 控制服务（`lib/bench-control.js`）+ `lib/index.js` 的接线。
 *
 * 这一层为什么必须单测（而不是只靠 bench 跑通）：`benchControl` 是一个**只有评测才开**的
 * 开关，它的失败模式全是"静默"的 ——
 *   ① 关闭态没关干净 → 每个用户的生产会话都多付一份记账 + 多一个服务表面积；
 *   ② 开启态记错口径 → 报告里的"注入 token / 注入轮次"是假的，而且没人能从界面上看出来；
 *   ③ 只在单元层对、装配层没接上 → 又一个"函数写好了没人调"（本仓 §0.4 的老病）。
 * 所以这里既有纯函数边界，也有**真跑 apply()** 的装配级断言。
 *
 * 铁律：不碰真实库，一律 mkdtemp 临时库。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  BENCH_CONTROL_CONFIG_KEY,
  BENCH_CONTROL_SERVICE,
  INJECTION_TURN_CAP,
  createBenchControl,
  isBenchControlEnabled,
  registerBenchService,
} from '../../lib/bench-control.js'
import { COST_LEDGER_KEY, recordCost } from '../../lib/cost-ledger.js'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { apply } from '../../lib/index.js'
import { Store } from '../../lib/store.js'

/** 临时库（每个用例独立，绝不碰 $DSH_HOME）。 */
function tempDb(label = 'bench-ctl') {
  const dir = mkdtempSync(join(tmpdir(), `memcore-${label}-`))
  const file = join(dir, 'mem.db')
  const db = openDb(file)
  migrate(db)
  return { dir, file, db, store: new Store(db) }
}

/** 时钟桩：让 `at` 可断言（不用 sleep）。 */
function fixedClock(start = 1_700_000_000_000) {
  let now = start
  return () => now++
}

// ─────────────────────────────────────────────────────────────
// 一、开关边界：**fail-closed**（写错的开关不许生效）
// ─────────────────────────────────────────────────────────────

test('开关边界：只有 `benchControl === true` 才开；字符串/数字/对象/数组一律视为关闭', () => {
  assert.equal(isBenchControlEnabled({ benchControl: true }), true)
  // 真值但类型不对 → 必须关闭（配置里 'true' / 1 是最常见的拼错）
  for (const bad of [false, 'true', 'yes', 1, {}, [], null, undefined, 'TRUE']) {
    assert.equal(isBenchControlEnabled({ benchControl: bad }), false, `benchControl=${JSON.stringify(bad)} 不应开启`)
  }
  // 缺配置 / 空配置 / 非对象
  assert.equal(isBenchControlEnabled({}), false)
  assert.equal(isBenchControlEnabled(undefined), false)
  assert.equal(isBenchControlEnabled(null), false)
  assert.equal(isBenchControlEnabled('benchControl: true'), false)
  // 配置键名本身是契约：改名等于悄悄关掉（这里钉住）
  assert.equal(BENCH_CONTROL_CONFIG_KEY, 'benchControl')
})

test('关闭态：createBenchControl 返回 null（不是"开启但空转"），各方法因此不可达', () => {
  assert.equal(createBenchControl(), null)
  assert.equal(createBenchControl({ config: {} }), null)
  assert.equal(createBenchControl({ config: { benchControl: false } }), null)
  assert.equal(createBenchControl({ config: { benchControl: 'true' } }), null)
  // 关闭态下即使传了 store 也不许创建 —— 创建即意味着下游会开始记账
  const { dir, file, db, store } = tempDb('bench-off')
  try {
    assert.equal(createBenchControl({ store, config: { benchControl: false } }), null)
    // 证明"零留痕"：开关关闭时没有写任何 meta 键
    assert.equal(store.getMeta(COST_LEDGER_KEY, null), null, '关闭态不该写成本账')
    assert.equal(db.path ?? file, file)
  } finally {
    closeDb(db)
    void dir
  }
})

test('服务注册：拿不到 ctx.provide 时返回 null（最小假 ctx 装配不会崩）', () => {
  const surface = createBenchControl({ config: { benchControl: true } })
  assert.ok(surface, '开启态应能创建控制面')
  assert.equal(registerBenchService(undefined, surface), null)
  assert.equal(registerBenchService({}, surface), null)
  assert.equal(registerBenchService({ provide: 'not-a-function' }, surface), null)
  assert.equal(registerBenchService({ provide: () => {} }, null), null, 'surface 为空不得注册')
  // 正常路径：返回注销函数
  const calls = []
  const dispose = registerBenchService({ provide: (name, value) => { calls.push([name, value]); return () => calls.push(['disposed']) } }, surface)
  assert.equal(typeof dispose, 'function')
  assert.deepEqual(calls.map(([n]) => n), [BENCH_CONTROL_SERVICE])
  assert.equal(calls[0][1], surface)
  dispose()
  assert.deepEqual(calls.at(-1), ['disposed'])
  // 宿主重复装配（already provided 抛错）→ 吞掉并返回 null，绝不让插件加载失败
  assert.equal(registerBenchService({ provide: () => { throw new Error('already provided') } }, surface), null)
})

test('服务名是消费方契约：改名等于 bench 侧读不到（这里钉住字面量）', () => {
  assert.equal(BENCH_CONTROL_SERVICE, 'memory-core-bench')
})

// ─────────────────────────────────────────────────────────────
// 二、记账语义：轮次 / 注入轮 / 注入字符 / 段级最后观测
// ─────────────────────────────────────────────────────────────

test('记账：同一轮多段合并、重复渲染覆盖不累加、空段不算注入', () => {
  const bench = createBenchControl({ config: { benchControl: true }, now: fixedClock() })
  assert.ok(bench)

  // 轮 1：常驻段 10 字 + 骨架段空 + 召回段 30 字
  bench.recordSegment('memory-core:resident', { sessionId: 's1', turn: 1 }, 'a'.repeat(10))
  bench.recordSegment('memory-core:skeleton', { sessionId: 's1', turn: 1 }, '')
  bench.recordSegment('memory-core:recall', { sessionId: 's1', turn: 1 }, 'b'.repeat(30))
  // 同一轮宿主再组装一次（多步 tool 调用）：字数必须覆盖，不能翻倍
  bench.recordSegment('memory-core:resident', { sessionId: 's1', turn: 1 }, 'a'.repeat(10))
  bench.recordSegment('memory-core:recall', { sessionId: 's1', turn: 1 }, 'b'.repeat(30))

  const one = bench.getRecallInjections()
  assert.equal(one.turns, 1, '同一轮的多次组装只能算 1 轮')
  assert.equal(one.injectedTurns, 1)
  assert.equal(one.injectedChars, 40, '10 + 30，重复渲染不得累加')
  assert.equal(one.totalChars, 40)
  assert.equal(one.droppedTurns, 0)
  assert.deepEqual(Object.keys(one.lastSegments).sort(), ['memory-core:recall', 'memory-core:resident', 'memory-core:skeleton'])
  assert.deepEqual(one.lastSegments['memory-core:recall'], { chars: 30, injected: true, at: one.lastSegments['memory-core:recall'].at, sessionId: 's1', turn: 1 })
  assert.equal(one.lastSegments['memory-core:skeleton'].injected, false)

  // 轮 2：只有空段 → 计入 turns，不计入 injectedTurns
  bench.recordSegment('memory-core:resident', { sessionId: 's1', turn: 2 }, '')
  const two = bench.getRecallInjections()
  assert.equal(two.turns, 2)
  assert.equal(two.injectedTurns, 1)
  assert.equal(two.injectedChars, 40, '空轮不给注入字符做加法')

  // 轮 3：另一会话的同号轮次是**不同轮**（会话隔离）
  bench.recordSegment('memory-core:recall', { sessionId: 's2', turn: 1 }, 'c'.repeat(5))
  const three = bench.getRecallInjections()
  assert.equal(three.turns, 3, 's1|1 / s1|2 / s2|1 是三轮')
  assert.equal(three.injectedTurns, 2)
  assert.equal(three.injectedChars, 45)
})

test('记账边界：非字符串文本 / 缺会话 id / 非数字轮次都不崩，且口径可解释', () => {
  const bench = createBenchControl({ config: { benchControl: true } })
  // 非字符串文本按 0 字算（null/undefined/对象/数字都不是"注入了内容"）
  for (const text of [null, undefined, 42, {}, []]) {
    assert.equal(bench.recordSegment('memory-core:recall', { sessionId: 's', turn: 1 }, text), true)
  }
  assert.equal(bench.getRecallInjections().injectedChars, 0)
  // 缺会话 id + 缺轮次 → 归并到 anon|0，仍然是一轮（不是每段一轮）
  bench.recordSegment('memory-core:resident', {}, 'x')
  bench.recordSegment('memory-core:recall', {}, 'y')
  const snap = bench.getRecallInjections()
  assert.equal(snap.turns, 2, '上面的 s|1 + 这里的 anon|0')
  assert.equal(snap.injectedTurns, 1)
  assert.equal(snap.lastSegments['memory-core:recall'].sessionId, null)
  // 段名非法一律拒记（防止把空名当一段塞进 lastSegments）
  assert.equal(bench.recordSegment('', { sessionId: 's', turn: 9 }, 'z'), false)
  assert.equal(bench.recordSegment(null, { sessionId: 's', turn: 9 }, 'z'), false)
})

test('reset：清空轮次表与段级观测，但**不动**持久化成本账本', () => {
  const { dir, db, store } = tempDb('bench-reset')
  try {
    recordCost(store, { layer: 'extract', input_chars: 100, output_tokens: 7 })
    const bench = createBenchControl({ store, config: { benchControl: true } })
    bench.recordSegment('memory-core:recall', { sessionId: 's', turn: 1 }, 'hello')
    assert.equal(bench.getRecallInjections().turns, 1)
    bench.reset()
    const after = bench.getRecallInjections()
    assert.deepEqual({ turns: after.turns, injectedTurns: after.injectedTurns, injectedChars: after.injectedChars, droppedTurns: after.droppedTurns }, { turns: 0, injectedTurns: 0, injectedChars: 0, droppedTurns: 0 })
    assert.deepEqual(after.lastSegments, {})
    // 成本账本是持久化旁路数据：reset 后仍然读得到（否则"这次跑了多少 token"会被评测自己抹掉）
    assert.equal(bench.getDistillUsage().runs, 1)
  } finally {
    closeDb(db)
    void dir
  }
})

test('轮次表有上限：超出丢最旧并计入 droppedTurns（可观测，不静默截断）', () => {
  const bench = createBenchControl({ config: { benchControl: true } })
  for (let i = 0; i < INJECTION_TURN_CAP + 3; i += 1) {
    bench.recordSegment('memory-core:recall', { sessionId: 'big', turn: i }, 'x')
  }
  const snap = bench.getRecallInjections()
  assert.equal(snap.turns, INJECTION_TURN_CAP)
  assert.equal(snap.droppedTurns, 3)
})

// ─────────────────────────────────────────────────────────────
// 三、getDistillUsage：**复用** cost-ledger.summary（不另算口径）
// ─────────────────────────────────────────────────────────────

test('成本汇总：与 lib/cost-ledger.js 的 summary 同口径（空库给空形态而非 null）', () => {
  const { dir, db, store } = tempDb('bench-cost')
  try {
    const bench = createBenchControl({ store, config: { benchControl: true } })
    const empty = bench.getDistillUsage()
    assert.equal(empty.runs, 0, '没记过账也要给结构，不能 null（null 与 0 是两件事）')
    assert.deepEqual(empty.unknown, { output_tokens: 0, reasoning_tokens: 0, input_chars: 0 })

    recordCost(store, { layer: 'extract', input_chars: 500, output_tokens: 12, reasoning_tokens: 3 })
    recordCost(store, { layer: 'abstract', input_chars: 120, output_tokens: null })
    const snap = bench.getDistillUsage()
    assert.equal(snap.runs, 2)
    assert.equal(snap.input_chars, 620)
    assert.equal(snap.output_tokens, 12)
    assert.equal(snap.reasoning_tokens, 3)
    assert.equal(snap.unknown.output_tokens, 1, '第二行 output_tokens 缺失 → 计入 unknown')
    assert.deepEqual(Object.keys(snap.byLayer).sort(), ['abstract', 'extract'])
  } finally {
    closeDb(db)
    void dir
  }
})

// ─────────────────────────────────────────────────────────────
// 四、装配级：真跑 apply()（关不关都验）
// ─────────────────────────────────────────────────────────────

/** 最小假 ctx：与 test/lib/session-modes.test.js 同款，额外记录 provide 与 systemPrompt 段。 */
function fakeCtx() {
  const handlers = new Map()
  const disposers = []
  const services = new Map()
  const segments = []
  const toolsCtx = {
    get: () => undefined,
    tools: { register: () => () => {} },
    effect: (fn) => {
      const d = typeof fn === 'function' ? fn() : undefined
      if (typeof d === 'function') disposers.push(d)
      return d
    },
  }
  const ctx = {
    get: (name) => (name === 'tools' ? toolsCtx.tools : undefined),
    on: (name, cb) => handlers.set(name, cb),
    provide: (name, value) => {
      services.set(name, value)
      return () => services.delete(name)
    },
    inject: (deps, cb) => {
      if (Array.isArray(deps) && deps.includes('tools')) cb(toolsCtx)
      if (Array.isArray(deps) && deps.includes('systemPrompt')) {
        cb({ systemPrompt: { context: (seg) => segments.push(seg) } })
      }
    },
    effect: (fn) => {
      const d = typeof fn === 'function' ? fn() : undefined
      if (typeof d === 'function') disposers.push(d)
      return d
    },
  }
  return { ctx, handlers, disposers, services, segments }
}

/** 在 apply 之前把两条同族事实种进库里（显式 id / 显式时间 → 两臂渲染可逐字节比较）。 */
function seedFacts(file) {
  const db = openDb(file)
  migrate(db)
  const store = new Store(db)
  store.insertUnit({ id: 'u-noodle', track: 'memory', scope: 'global', kind: 'fact', content: '饮食：北方人，面食为主，米饭偶尔吃。', createdAt: 1_600_000_000_000, importance: 0.6 })
  store.insertUnit({ id: 'u-tea', track: 'memory', scope: 'global', kind: 'fact', content: '茶只接受茉莉花茶，不喝咖啡因饮料。', createdAt: 1_600_000_001_000, importance: 0.6 })
  closeDb(db)
}

/** 装配一次，返回宿主可用的段回调与注入账本读口。 */
function assemble({ benchControl, label }) {
  const { dir, file } = (() => {
    const d = mkdtempSync(join(tmpdir(), `memcore-${label}-`))
    return { dir: d, file: join(d, 'mem.db') }
  })()
  seedFacts(file)
  const fake = fakeCtx()
  apply(fake.ctx, benchControl === undefined ? { db: file } : { db: file, benchControl })
  return { ...fake, dir, file }
}

function disposeAll(fake) {
  for (const dispose of fake.disposers) {
    try {
      dispose()
    } catch {
      /* 清理失败不影响断言 */
    }
  }
}

test('装配级：未开启时**不注册服务**、不改变段输出（与开启态逐字节一致）', () => {
  const off = assemble({ label: 'bench-assemble-off' })
  const on = assemble({ benchControl: true, label: 'bench-assemble-on' })
  try {
    assert.equal(off.services.has(BENCH_CONTROL_SERVICE), false, '默认不得注册 bench 服务（零表面积）')
    assert.equal(on.services.has(BENCH_CONTROL_SERVICE), true, 'benchControl:true 必须注册')

    const segmentOf = (fake, name) => {
      const seg = fake.segments.find((s) => s.name === name)
      assert.ok(seg, `未注册段 ${name}`)
      return seg
    }
    const residentCtx = { agent: { session: { id: 'sess-eq', header: { cwd: null } } } }
    const feed = (fake) => fake.handlers.get('session/event')?.({ id: 'sess-eq' }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '我喝茶只喝哪种茶？' }] } })
    // 先喂一次真人消息（宿主 `session/event` → 注入账本 query），两个段都在同一轮里渲染
    feed(off)
    feed(on)

    // 常驻段：两臂输出必须逐字节一致（包装层只记账，不改渲染）
    const offResident = segmentOf(off, 'memory-core:resident').text(residentCtx)
    const onResident = segmentOf(on, 'memory-core:resident').text(residentCtx)
    assert.equal(offResident, onResident)
    assert.ok(offResident.length > 0, '种过的事实必须出现在常驻段，否则这条对照没有判别力')

    const recallCtx = { agent: { session: { id: 'sess-eq', header: { cwd: null } } } }
    const offRecall = segmentOf(off, 'memory-core:recall').text(recallCtx)
    const onRecall = segmentOf(on, 'memory-core:recall').text(recallCtx)
    assert.equal(offRecall, onRecall, '包装层不得改变召回段输出')
    assert.ok(offRecall.includes('茉莉花茶'), `召回段应命中种下去的事实，实际：${offRecall.slice(0, 120)}`)

    // 开启态：真实渲染被记账（关闭态没有服务可读，这正是"零开销"的表现）
    const svc = on.services.get(BENCH_CONTROL_SERVICE)
    const snap = svc.getRecallInjections()
    assert.equal(snap.turns, 1, '两个段在同一轮里 → 1 轮')
    assert.equal(snap.injectedTurns, 1)
    assert.ok(snap.injectedChars > 0, '注入了内容，字符数必须 > 0')
    assert.ok(snap.injectedChars >= onRecall.length, '注入字符至少覆盖召回段正文')
    assert.deepEqual(Object.keys(snap.lastSegments).sort(), ['memory-core:recall', 'memory-core:resident'])

    // 成本汇总在装配态也可读（本插件从不调真模型 → 空形态）
    assert.equal(svc.getDistillUsage().runs, 0)
  } finally {
    disposeAll(off)
    disposeAll(on)
  }
})

test('装配级：开启态下新的一轮重新计一轮（轮次来自 InjectionLedger 的真实轮数）', () => {
  const on = assemble({ benchControl: true, label: 'bench-turns' })
  try {
    const svc = on.services.get(BENCH_CONTROL_SERVICE)
    const handler = on.handlers.get('session/event')
    const resident = on.segments.find((s) => s.name === 'memory-core:resident')
    const ctx1 = { agent: { session: { id: 'sess-t', header: { cwd: null } } } }

    // 第 1 轮
    handler({ id: 'sess-t' }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '我喝茶只喝哪种茶？' }] } })
    resident.text(ctx1)
    assert.equal(svc.getRecallInjections().turns, 1)

    // 第 2 轮（同会话，轮数 +1 → 新的一轮账）
    handler({ id: 'sess-t' }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '那我早餐吃什么？' }] } })
    resident.text(ctx1)
    assert.equal(svc.getRecallInjections().turns, 2)

    // reset 后可重新计数（A/B 对照切换前归零用）
    svc.reset()
    assert.equal(svc.getRecallInjections().turns, 0)
    resident.text(ctx1)
    assert.equal(svc.getRecallInjections().turns, 1)
  } finally {
    disposeAll(on)
  }
})
