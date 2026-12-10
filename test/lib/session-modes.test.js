/**
 * T2：会话级记忆开关（`lib/session-modes.js`）的全部边界。
 *
 * 这个模块的失败方向必须是**保持现状**：读不到 / 读坏了 / store 不可用 → `inherit`（= 改造前）。
 * 反过来说：如果任何一条边界写错，"这个会话别记"会变成"整个记忆静默失效"，
 * 或者更糟 —— 变成"以为关了其实还在记"。所以下面每条边界都是**双向**的：
 *   - 关掉时：`isCaptureDisabled` 必须为 true；
 *   - 没关（无记录 / inherit / 坏值）时：必须为 false，且读出来的档位逐维等于 inherit。
 *
 * 铁律：不碰真实库，一律 mkdtemp 临时库。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import {
  clearSessionMode,
  getSessionMode,
  isCaptureAllowed,
  isCaptureDisabled,
  isRecallDisabled,
  listSessionModes,
  metaKeyFor,
  normalizeSessionId,
  parseSessionMode,
  setSessionMode,
  SESSION_MODE_DIMS,
  SESSION_MODE_META_PREFIX,
  SESSION_MODE_VALUES,
} from '../../lib/session-modes.js'
import { apply } from '../../lib/index.js'
import { Store } from '../../lib/store.js'

function fixture(tag = 'sm') {
  const path = join(mkdtempSync(join(tmpdir(), `memcore-${tag}-`)), 'mem.db')
  const db = openDb(path)
  migrate(db)
  return { db, store: new Store(db), path }
}

const INHERIT = { capture: 'inherit', recall: 'inherit' }

// ─────────────────────────────────────────────────────────────
// 一、模块自述的契约（常量与纯函数）
// ─────────────────────────────────────────────────────────────

test('常量：两维 capture/recall，三档 on/off/inherit（inherit 必须存在）', () => {
  assert.deepEqual([...SESSION_MODE_DIMS], ['capture', 'recall'])
  assert.deepEqual([...SESSION_MODE_VALUES], ['on', 'off', 'inherit'])
  assert.equal(SESSION_MODE_META_PREFIX, 'session-mode:')
})

test('sessionId 归一：空串 / 空白 / undefined / null / 对象 → null；非空字符串与原样保留', () => {
  for (const bad of ['', '   ', '\n\t', undefined, null, {}, [], NaN, Symbol.iterator]) {
    assert.equal(normalizeSessionId(bad), null, `应判空：${String(bad)}`)
    assert.equal(metaKeyFor(bad), null, `空 id 不该生成 meta 键：${String(bad)}`)
  }
  assert.equal(normalizeSessionId(' s-1 '), 's-1')
  assert.equal(metaKeyFor('s-1'), 'session-mode:s-1')
  // 数字 id（宿主里 session id 一般是字符串，但别为这个抛错）
  assert.equal(metaKeyFor(42), 'session-mode:42')
})

test('parseSessionMode：裸档位 / 部分维度 / 未知值 / 坏形状 → 逐维合法，未知维度丢弃', () => {
  assert.deepEqual(parseSessionMode('off'), { capture: 'off', recall: 'off' })
  assert.deepEqual(parseSessionMode('{"capture":"on"}'), { capture: 'on', recall: 'inherit' })
  assert.deepEqual(parseSessionMode({ recall: 'off' }), { capture: 'inherit', recall: 'off' })
  assert.deepEqual(parseSessionMode({ capture: 'bogus', recall: 'on' }), { capture: 'inherit', recall: 'on' })
  assert.deepEqual(parseSessionMode({ capture: 1, extra: 'off' }), INHERIT)
  for (const bad of ['not-json', '{"capture":', 42, true, [], null, undefined, '']) {
    assert.deepEqual(parseSessionMode(bad), INHERIT, `坏值应回落 inherit：${String(bad)}`)
  }
})

// ─────────────────────────────────────────────────────────────
// 二、边界：无记录 / 'off' / 'inherit' / 未知字符串 / 空串 id / undefined
// ─────────────────────────────────────────────────────────────

test('无记录 = 继承全局 = 现状：两维 inherit，两个 gate 都放行', () => {
  const { db, store } = fixture('sm-none')
  assert.deepEqual(getSessionMode(store, 'never-set'), INHERIT)
  assert.equal(isCaptureDisabled(store, 'never-set'), false)
  assert.equal(isCaptureAllowed(store, 'never-set'), true)
  assert.equal(isRecallDisabled(store, 'never-set'), false)
  // 库里不许因为"读了一次"就长出一条记录
  assert.equal(store.getMeta('session-mode:never-set', null), null)
  closeDb(db)
})

test("'off'：两维同时 off、写穿立即可读、落库形状正确、两个 gate 都拦住", () => {
  const { db, store } = fixture('sm-off')
  const res = setSessionMode(store, 'private', 'off')
  assert.equal(res.ok, true)
  assert.deepEqual(res.mode, { capture: 'off', recall: 'off' })
  // 写穿：紧跟一次**新的**读取（不经缓存）必须看到
  assert.deepEqual(getSessionMode(store, 'private'), { capture: 'off', recall: 'off' })
  assert.equal(isCaptureDisabled(store, 'private'), true)
  assert.equal(isCaptureAllowed(store, 'private'), false)
  assert.equal(isRecallDisabled(store, 'private'), true)
  // 落库形状（meta K/V，不新增表）
  const raw = store.getMeta('session-mode:private', null)
  assert.deepEqual(JSON.parse(raw), { capture: 'off', recall: 'off' })
  // 会话隔离：别的会话不受影响
  assert.deepEqual(getSessionMode(store, 'other'), INHERIT)
  closeDb(db)
})

test("'on'：显式 on 与 inherit 在 gate 上等价（都不拦），但读出来能区分", () => {
  const { db, store } = fixture('sm-on')
  setSessionMode(store, 's', 'on')
  assert.deepEqual(getSessionMode(store, 's'), { capture: 'on', recall: 'on' })
  assert.equal(isCaptureDisabled(store, 's'), false)
  assert.equal(isRecallDisabled(store, 's'), false)
  closeDb(db)
})

test("'inherit'：把 off 改回 inherit 会**删掉记录**（回到「没有记录」，不是留一条 inherit）", () => {
  const { db, store } = fixture('sm-inherit')
  setSessionMode(store, 's', 'off')
  assert.notEqual(store.getMeta('session-mode:s', null), null)
  const res = setSessionMode(store, 's', 'inherit')
  assert.equal(res.ok, true)
  assert.equal(res.cleared, true)
  assert.deepEqual(res.mode, INHERIT)
  assert.equal(store.getMeta('session-mode:s', null), null, 'inherit 应删除该行（否则会攒一堆无意义行）')
  assert.deepEqual(getSessionMode(store, 's'), INHERIT)
  assert.equal(isCaptureDisabled(store, 's'), false)
  closeDb(db)
})

test('部分维度：只改 capture 时 recall 保持原值（合并语义，不误伤另一维）', () => {
  const { db, store } = fixture('sm-partial')
  setSessionMode(store, 's', { recall: 'off' })
  assert.deepEqual(getSessionMode(store, 's'), { capture: 'inherit', recall: 'off' })
  setSessionMode(store, 's', { capture: 'off' })
  assert.deepEqual(getSessionMode(store, 's'), { capture: 'off', recall: 'off' })
  setSessionMode(store, 's', { capture: 'on' })
  assert.deepEqual(getSessionMode(store, 's'), { capture: 'on', recall: 'off' })
  closeDb(db)
})

test('未知字符串 / 非法对象：拒绝写入（{ok:false} + reason），库与读出值都不变', () => {
  const { db, store } = fixture('sm-bad')
  setSessionMode(store, 's', { capture: 'off' })
  const before = store.getMeta('session-mode:s', null)
  for (const bad of ['maybe', 'OFF', 'true', '', '  ', null, undefined, 1, [], {}, { capture: 'nope' }, { recall: 1 }]) {
    const res = setSessionMode(store, 's', bad)
    assert.equal(res.ok, false, `应拒绝：${JSON.stringify(bad)}`)
    assert.equal(typeof res.reason, 'string')
    assert.ok(res.reason.length > 0)
  }
  assert.equal(store.getMeta('session-mode:s', null), before, '被拒绝的写入不得改动库')
  assert.deepEqual(getSessionMode(store, 's'), { capture: 'off', recall: 'inherit' })
  // 空对象不构成一次有效写入（"没给任何维度"）
  assert.equal(setSessionMode(store, 's', {}).ok, false)
  closeDb(db)
})

test('空 sessionId / undefined：读 = inherit、写 = 拒绝且不落库（不许出现"所有会话"的总开关行）', () => {
  const { db, store } = fixture('sm-emptyid')
  for (const bad of ['', '   ', undefined, null]) {
    assert.deepEqual(getSessionMode(store, bad), INHERIT)
    assert.equal(isCaptureDisabled(store, bad), false, '空 id 不得被判成 off（否则等于全局关掉）')
    const res = setSessionMode(store, bad, 'off')
    assert.equal(res.ok, false)
    assert.match(res.reason, /sessionId 为空\/非法/)
  }
  const rows = db.prepare("SELECT key FROM meta WHERE key LIKE 'session-mode:%'").all()
  assert.deepEqual(rows.map((r) => r.key), [], '空 id 的写入不得留下任何行')
  closeDb(db)
})

test('库里是坏值（非 JSON / 未知值 / 非字符串）：逐维回落 inherit，绝不抛', () => {
  const { db, store } = fixture('sm-corrupt')
  const corrupt = ['not-json', '{"capture":"bogus"}', '{"capture":123,"recall":"off"}', '[]', 'undefined', 'null']
  for (const value of corrupt) {
    store.setMeta('session-mode:bad', value)
    const mode = getSessionMode(store, 'bad') // 不抛是断言本身
    for (const dim of SESSION_MODE_DIMS) assert.ok(SESSION_MODE_VALUES.includes(mode[dim]), `坏值应被收敛：${value} → ${JSON.stringify(mode)}`)
  }
  // 裸档位字符串（人工塞进 meta）也认
  store.setMeta('session-mode:bare', 'off')
  assert.deepEqual(getSessionMode(store, 'bare'), { capture: 'off', recall: 'off' })
  closeDb(db)
})

test('store 不可用 / 缺方法 / 只读：一律按 inherit 或 ok:false 降级，绝不抛', () => {
  for (const store of [null, undefined, {}, { getMeta: () => { throw new Error('boom') } }]) {
    assert.deepEqual(getSessionMode(store, 's'), INHERIT)
    assert.equal(isCaptureDisabled(store, 's'), false)
    assert.equal(isRecallDisabled(store, 's'), false)
    assert.equal(setSessionMode(store, 's', 'off').ok, false)
    assert.equal(clearSessionMode(store, 's').ok, false)
    assert.deepEqual(listSessionModes(store), [])
  }
  // 只读句柄（写会抛）：set 必须返回 {ok:false}，而不是把异常抛给宿主
  const { db, store, path } = fixture('sm-readonly')
  setSessionMode(store, 's', 'off')
  closeDb(db)
  const readOnly = new Store(openDb(path), {})
  // 关掉写能力模拟只读（node:sqlite 的 readOnly 需要打开期指定，这里直接让 setMeta 抛）
  readOnly.setMeta = () => {
    throw new Error('attempt to write a readonly database')
  }
  const res = setSessionMode(readOnly, 's2', 'off')
  assert.equal(res.ok, false)
  assert.match(res.reason, /写入失败/)
  closeDb(readOnly.db)
})

test('持久化：重开库仍是 off（落 meta 而不是进程内内存）', () => {
  const { db, store, path } = fixture('sm-persist')
  setSessionMode(store, 's', 'off')
  closeDb(db)
  const db2 = openDb(path)
  const store2 = new Store(db2)
  assert.deepEqual(getSessionMode(store2, 's'), { capture: 'off', recall: 'off' })
  assert.equal(isCaptureDisabled(store2, 's'), true)
  closeDb(db2)
})

test('clearSessionMode：删记录回到 inherit；重复清空幂等', () => {
  const { db, store } = fixture('sm-clear')
  setSessionMode(store, 's', 'off')
  assert.equal(clearSessionMode(store, 's').ok, true)
  assert.equal(store.getMeta('session-mode:s', null), null)
  assert.equal(clearSessionMode(store, 's').ok, true)
  assert.deepEqual(getSessionMode(store, 's'), INHERIT)
  closeDb(db)
})

test('listSessionModes：只列"真的设过"的会话，坏行跳过，多会话互不串', () => {
  const { db, store } = fixture('sm-list')
  setSessionMode(store, 'a', 'off')
  setSessionMode(store, 'b', { recall: 'off' })
  setSessionMode(store, 'c', 'inherit') // 立即回 inherit → 不该出现在列表里
  store.setMeta('session-mode:corrupt', 'not-json') // 坏行跳过
  const rows = listSessionModes(store)
  assert.deepEqual(rows.map((r) => r.sessionId).sort(), ['a', 'b'])
  assert.deepEqual(rows.find((r) => r.sessionId === 'a'), { sessionId: 'a', capture: 'off', recall: 'off' })
  assert.deepEqual(rows.find((r) => r.sessionId === 'b'), { sessionId: 'b', capture: 'inherit', recall: 'off' })
  // limit 生效
  assert.equal(listSessionModes(store, { limit: 1 }).length, 1)
  closeDb(db)
})

// ─────────────────────────────────────────────────────────────
// 三、接线：捕获侧真的按档位 gate（否则就是这个仓库最擅长的那类假开关）
// ─────────────────────────────────────────────────────────────

/**
 * 装配级验证（不是 grep 源码，是**真跑 apply()**）：
 * 用一个最小假 ctx 装配整个插件，然后经宿主可用入口 `mem_extract` 打一次，
 * 看 capture=off 的会话是否被真正拦住、无记录的会话是否仍走"没新消息"那条老路。
 *
 * 为什么必须这一层：源码里有 `isCaptureDisabled(...)` 不等于它被接到**宿主真会调的那个入口**上
 * （本仓 §0.4 的病就是"函数写好了、没人调"）。这里连 12 个工具的注册一起验，顺带证明
 * T1 的配置归一没有把装配搞坏。
 */
test('装配级：真跑 apply() 后 mem_extract 对 capture=off 会话被拦、对无记录会话不误伤', async () => {
  const dbFile = join(mkdtempSync(join(tmpdir(), 'memcore-apply-')), 'mem.db')
  const handlers = new Map()
  const disposers = []
  const defs = []
  const toolsCtx = {
    get: () => undefined,
    tools: { register: (def) => { defs.push(def); return () => {} } },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
  }
  const ctx = {
    get: (name) => (name === 'tools' ? toolsCtx.tools : undefined),
    on: (name, cb) => handlers.set(name, cb),
    inject: (deps, cb) => { if (Array.isArray(deps) && deps.includes('tools')) return cb(toolsCtx) },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
  }
  // 故意带非法值 + 未声明键：验证"归一接线"在真实装配路径上生效且不炸
  apply(ctx, { db: dbFile, extract: { maxMessages: 'oops' }, recall: { decayConfidence: 9 }, review: { autoArchiveDays: 3 } })

  try {
    assert.equal(defs.length >= 12, true, `工具应全部注册，实际 ${defs.length}`)
    // 插件自己已经打开了同一个库（WAL 允许多句柄）：这里再开一个句柄只为了写开关
    const db = openDb(dbFile)
    setSessionMode(new Store(db), 'sess-off', 'off')
    const extractTool = defs.find((d) => d.name === 'mem_extract')
    assert.ok(extractTool, 'mem_extract 未注册')

    const off = await extractTool.execute({ sessionId: 'sess-off' }, { agent: { session: { id: 'sess-off' } } })
    assert.equal(off.ok, false)
    assert.match(off.reason, /capture=off/, `capture=off 必须被闸门拦住，实际理由：${off.reason}`)

    // 反向对照：无记录会话**不能**被这条新逻辑误伤 —— 它应当继续走到改造前那句"游标之后没有新消息"
    const inherit = await extractTool.execute({ sessionId: 'sess-plain' }, { agent: { session: { id: 'sess-plain' } } })
    assert.equal(inherit.ok, false)
    assert.doesNotMatch(inherit.reason, /capture=off/, '无记录会话不该被当 off 拦掉')
    assert.match(inherit.reason, /游标之后没有新消息/, `无记录会话应走老路径，实际：${inherit.reason}`)
    closeDb(db)
  } finally {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* 清理失败不影响断言 */
      }
    }
  }
})

test('接线：index.js 的捕获入口/压缩前/空闲巡演/手动提取四处都过了 capture 闸门', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../../lib/index.js', import.meta.url), 'utf8')
  // ① 唯一闸门函数存在，且同时看全局开关与会话档位
  assert.match(src, /const captureAllowed = \(sessionId\) => extractCfg\.enabled !== false && !isCaptureDisabled\(state\.store, sessionId\)/)
  // ② 捕获入口（session/event → user/message）按档位 gate
  const userMsg = src.slice(src.indexOf("if (event.type === 'user/message')"))
  assert.match(userMsg.slice(0, 600), /if \(!isCaptureDisabled\(state\.store, id\)\)/, 'user/message 必须被档位 gate')
  // ③ 压缩前即刻提取
  assert.match(src, /extractCfg\.onCompaction !== false && !isCaptureDisabled\(state\.store, id\)/)
  // ④ 手动/定时提取统一入口
  assert.match(src, /if \(sessionId && !captureAllowed\(sessionId\)\)/)
  // ⑤ 空闲巡演建单前剔除
  assert.match(src, /if \(!captureAllowed\(item\.sessionId\)\) continue/)
  // ⑥ 给队友留的转调口（tools/api 不必各自 import 新模块）
  assert.match(src, /sessionMode: \{/)
})
