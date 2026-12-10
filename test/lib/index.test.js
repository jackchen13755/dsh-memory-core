/**
 * `lib/index.js` 的装配级回归（评审发现 F1 / F7）。
 *
 * F1（P2）：`capture: off` 曾把**按轮召回注入**一起关死。
 *   机理：`renderRecallSection` 的查询来源只有 `InjectionLedger.session().query`，
 *   而全仓唯一给它赋值的地方是 `state.ledger.noteUserMessage()`（`lib/inject.js:257-263`），
 *   旧实现把这个调用关在 capture 闸门里 → `capture:off` 的会话 `s.query` 恒为 null →
 *   注入以 `reason:'no-query'` 直接返回。这正好违反 `lib/session-modes.js:8-9`
 *   写明的「两维独立：别记但可以看」。
 *   判据（双向，缺一条都锁不住半扇门）：
 *     - `capture:off` + `recall:on` → 注入**照常发生**、且库里不新增 unit（不记）；
 *     - `capture:off` + `recall:off` → 不注入；
 *     - 无记录（inherit）→ 与改造前一致，注入发生（正向对照，防"整体失效静默通过"）。
 *
 * F7：注释/元数据漂移（四通道→五通道、引用不存在的 DESIGN.md §16）。
 *
 * 铁律：不碰真实库，一律 mkdtemp 临时库。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { apply } from '../../lib/index.js'
import { setSessionMode } from '../../lib/session-modes.js'
import { Store } from '../../lib/store.js'

const QUERY = '我喝茶只喝哪种茶？'
const FACT = '茶只接受茉莉花茶，不喝咖啡因饮料。'

/** 最小假 ctx：`on` 收事件回调，`inject` 把 tools / systemPrompt 两条注入路径都接上。 */
function fakeCtx() {
  const handlers = new Map()
  const segments = []
  const disposers = []
  const defs = []
  const toolsCtx = {
    get: () => undefined,
    tools: { register: (def) => { defs.push(def); return () => {} } },
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return d
    },
  }
  const ctx = {
    get: (name) => (name === 'tools' ? toolsCtx.tools : undefined),
    on: (name, cb) => handlers.set(name, cb),
    provide: () => () => {},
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
  return { ctx, handlers, segments, disposers, defs }
}

/** 种一条可被 QUERY 命中的事实（显式 id/时间 → 断言不依赖时钟）。 */
function seedFact(file) {
  const db = openDb(file)
  migrate(db)
  new Store(db).insertUnit({
    id: 'u-tea',
    track: 'memory',
    scope: 'global',
    kind: 'fact',
    content: FACT,
    createdAt: 1_600_000_000_000,
    importance: 0.6,
  })
  closeDb(db)
}

/** 装配一次；返回宿主入口（事件回调 + 段渲染）与库句柄。 */
function assemble(label) {
  const file = join(mkdtempSync(join(tmpdir(), `memcore-${label}-`)), 'mem.db')
  seedFact(file)
  const fake = fakeCtx()
  apply(fake.ctx, { db: file })
  const db = openDb(file) // 同一个库的第二个句柄：只用来写会话开关 / 数条数
  const disposeAll = () => {
    for (const dispose of fake.disposers) {
      try {
        dispose()
      } catch {
        /* 清理失败不影响断言 */
      }
    }
    closeDb(db)
  }
  return { ...fake, file, db, disposeAll }
}

/** 喂一条真人消息（宿主 `session/event` → user/message），再渲染召回段。 */
function turn(app, sessionId) {
  app.handlers.get('session/event')?.({ id: sessionId }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: QUERY }] } })
  const segment = app.segments.find((s) => s.name === 'memory-core:recall')
  assert.ok(segment, '召回段未注册')
  return segment.text({ agent: { session: { id: sessionId, header: { cwd: null } } } })
}

const unitCount = (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM units').get().n)

test('F1：capture=off + recall=on 仍按轮注入，且库里不新增 unit（两维独立）', () => {
  const app = assemble('f1-decouple')
  try {
    const store = new Store(app.db)
    // 只关 capture，recall 显式保持 on（= lib/session-modes.js 说的「别记但可以看」）
    assert.equal(setSessionMode(store, 'sess-private', { capture: 'off', recall: 'on' }).ok, true)

    const before = unitCount(app.db)
    const text = turn(app, 'sess-private')
    const after = unitCount(app.db)

    assert.ok(text.includes('茉莉花茶'), `capture=off 不应关死注入，实际渲染：${JSON.stringify(text.slice(0, 160))}`)
    assert.equal(after, before, 'capture=off 期间不许落库（注入不是写入）')
  } finally {
    app.disposeAll()
  }
})

test('F1：capture=off + recall=off 时确实不注入（关掉 recall 这一维才该静默）', () => {
  const app = assemble('f1-both-off')
  try {
    const store = new Store(app.db)
    assert.equal(setSessionMode(store, 'sess-dark', { capture: 'off', recall: 'off' }).ok, true)
    const text = turn(app, 'sess-dark')
    assert.equal(text, '', `两维都 off 时召回段必须是空串，实际：${JSON.stringify(text.slice(0, 160))}`)
  } finally {
    app.disposeAll()
  }
})

test('F1 正向对照：无记录（inherit）与 capture=on 都正常注入（防「整体失效」静默通过）', () => {
  const app = assemble('f1-inherit')
  try {
    const store = new Store(app.db)
    const plain = turn(app, 'sess-plain')
    assert.ok(plain.includes('茉莉花茶'), `无记录会话必须注入，实际：${JSON.stringify(plain.slice(0, 160))}`)

    assert.equal(setSessionMode(store, 'sess-on', { capture: 'on', recall: 'on' }).ok, true)
    const on = turn(app, 'sess-on')
    assert.ok(on.includes('茉莉花茶'), `capture=on 会话必须注入，实际：${JSON.stringify(on.slice(0, 160))}`)
  } finally {
    app.disposeAll()
  }
})

test('F1：capture=off 只关"记" —— 提取入口仍被拦住（解耦不许顺手把捕获面放开）', async () => {
  const app = assemble('f1-capture-still-gated')
  try {
    const store = new Store(app.db)
    setSessionMode(store, 'sess-private', { capture: 'off', recall: 'on' })
    // 注入照常（上面三条已断言），但 mem_extract 这条捕获入口必须仍然拒绝
    turn(app, 'sess-private')
    const extractTool = app.defs.find((d) => d.name === 'mem_extract')
    assert.ok(extractTool, 'mem_extract 未注册')
    const res = await extractTool.execute({ sessionId: 'sess-private' }, { agent: { session: { id: 'sess-private' } } })
    assert.equal(res.ok, false)
    assert.match(res.reason, /capture=off/, `capture 维度不能被 F1 的解耦顺手放开，实际：${res.reason}`)
    assert.equal(unitCount(app.db), 1, '注入与拒提取都不该长出新 unit')
  } finally {
    app.disposeAll()
  }
})

// ─────────────────────────────────────────────────────────────
// F7：注释/元数据漂移
// ─────────────────────────────────────────────────────────────

test('F7：检索通道数在 package.json 与配置说明里都是 5（与 lib/recall.js 的 channels 同源）', async () => {
  const { readFileSync: read } = await import('node:fs')
  const root = new URL('../../', import.meta.url)
  const pkg = JSON.parse(read(new URL('package.json', root), 'utf8'))
  const src = read(new URL('lib/index.js', root), 'utf8')
  const recallSrc = read(new URL('lib/recall.js', root), 'utf8')

  const block = /channels:\s*\{([\s\S]*?)\n  \},/.exec(recallSrc)
  assert.ok(block, 'lib/recall.js 里找不到 channels 块，判据要跟着代码改')
  const channels = (block[1].match(/^    [a-z]+:/gm) ?? []).length
  assert.equal(channels, 5, `代码里实际是 ${channels} 条通道`)

  assert.match(pkg.description, /五通道检索/, `package.json 的 description 要与代码同源：${pkg.description}`)
  assert.doesNotMatch(pkg.description, /四通道检索/)
  assert.match(src, /note: '五通道召回'/)
  assert.doesNotMatch(src, /四通道召回/)
})

test('F7：lib/index.js 不再把不存在的 DESIGN.md §16 当设计载体，改指真实载体', () => {
  const src = readFileSync(new URL('../../lib/index.js', import.meta.url), 'utf8')
  // 判据是"引用形式"（`见 DESIGN.md …`），不是"提到过该文件名"：
  // 注释里保留一句"历史上引用过的 DESIGN.md 不存在，别再照它找"是有价值的，不该被这条拦住。
  assert.doesNotMatch(src, /见\s*`?DESIGN\.md/, 'DESIGN.md 在仓库与 git 全历史里都不存在，不能继续当作设计载体引用')
  // 指向真实载体：README（现状权威）+ docs/（设计理由与对账）
  assert.match(src, /`README\.md`/)
  assert.match(src, /`docs\/`/)
})
