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
import {
  apply,
  CONFIG_DEFAULTS,
  CONFIG_SCHEMA,
  validateConfig,
  extractItemToInput,
  REVIEW_DEFAULTS,
  runReview,
  approveReviewSuggestion,
  approveAbstractSuggestion,
  createAbstractSuggestion,
  runTickOnce,
  purifierSnapshot,
  archiveUnit,
  supersedeUnit,
  restoreUnit,
  validateNotWhen,
  validateCorrects,
  checkPortability,
  NOT_WHEN_MAX,
  rememberProjectCwd,
  sanitizeExtractedCorrects,
} from '../../lib/index.js'
import { REVIEW_GATE_SYSTEM, REVIEW_SYSTEM } from '../../lib/review-prompts.js'
import { deriveEntryId, projectHash } from '../../lib/paths.js'
import { setSessionMode } from '../../lib/session-modes.js'
import { Store } from '../../lib/store.js'

const QUERY = '我喝茶只喝哪种茶？'
const FACT = '茶只接受茉莉花茶，不喝咖啡因饮料。'

/** 最小假 ctx：`on` 收事件回调，`inject` 把 tools / systemPrompt 两条注入路径都接上。 */
function fakeCtx({ llm = undefined } = {}) {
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
    get: (name) => (name === 'tools' ? toolsCtx.tools : name === 'llm' ? llm : undefined),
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
function assemble(label, rawConfig = {}, { llm = undefined } = {}) {
  const file = join(mkdtempSync(join(tmpdir(), `memcore-${label}-`)), 'mem.db')
  seedFact(file)
  const fake = fakeCtx({ llm })
  apply(fake.ctx, { db: file, ...rawConfig })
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

/** 假评审 llm：gate → review；full → rewrite（只产 pending 建议，不改 units）。 */
function fakeReviewLlm(newContent = '规则：提交前必须跑全量测试，并写明影响范围与回滚方式。') {
  const calls = []
  const gate = JSON.stringify({ decision: 'review', reason: '可改写得更清晰' })
  const full = JSON.stringify({ verdict: 'rewrite', reason: '更清晰且完整', proposed: { content: newContent } })
  return {
    calls,
    stream(options) {
      calls.push(options)
      const text = options.system === REVIEW_GATE_SYSTEM ? gate : options.system === REVIEW_SYSTEM ? full : ''
      return (async function* () {
        if (!text) throw new Error('未知 system 提示词')
        yield { type: 'text-delta', text }
        yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 3, reasoningTokens: 0 } }
      })()
    },
  }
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

// ─────────────────────────────────────────────────────────────
// v0.0.30：导出面 / 配置形状 / 批准分派（记忆提纯 P0–P2）
// ─────────────────────────────────────────────────────────────

test('v0.0.30 版本与导出面：lifecycle 三函数、review 批准两函数、runReview/REVIEW_DEFAULTS、purifierSnapshot、writer 新校验与 runTickOnce', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.0.30')
  for (const [name, fn] of Object.entries({
    runTickOnce,
    archiveUnit,
    supersedeUnit,
    restoreUnit,
    runReview,
    approveReviewSuggestion,
    approveAbstractSuggestion,
    createAbstractSuggestion,
    purifierSnapshot,
    validateNotWhen,
    validateCorrects,
    checkPortability,
  })) {
    assert.equal(typeof fn, 'function', `${name} 应作为函数从 lib/index.js 导出`)
  }
  assert.equal(NOT_WHEN_MAX, 200)
  // lead 决定：review 默认开启（只产 pending 建议）；dailyBudget 默认 20
  assert.equal(REVIEW_DEFAULTS.enabled, true, 'REVIEW_DEFAULTS.enabled 默认 true')
  assert.equal(REVIEW_DEFAULTS.dryRun, true)
  assert.equal(REVIEW_DEFAULTS.dailyBudget, 20)
  assert.equal(REVIEW_DEFAULTS.batchSize, 8)
  assert.equal(REVIEW_DEFAULTS.staleDays, 30)
  assert.equal(validateNotWhen('不适用于临时调试').ok, true)
  assert.equal(validateNotWhen('x'.repeat(201)).ok, false)
  const port = checkPortability({ store: null, texts: { content: '普通规则' }, targetTrack: 'user', targetScope: 'global' })
  assert.equal(port.ok, true)
})

test('v0.0.30 配置形状：review 默认 7 键（enabled=true）且 schema 声明、验证器补齐默认', () => {
  assert.deepEqual(CONFIG_DEFAULTS.review, {
    enabled: true,
    dryRun: true,
    dailyBudget: 20,
    batchSize: 8,
    staleDays: 30,
    autoArchiveDays: 14,
    allowModelDecide: false,
  })
  assert.deepEqual(REVIEW_DEFAULTS, CONFIG_DEFAULTS.review, 'REVIEW_DEFAULTS 必须与 CONFIG_DEFAULTS.review 同为 7 键且默认值一致')
  assert.ok(CONFIG_SCHEMA.review && CONFIG_SCHEMA.review.fields, 'review 必须是已声明的第 6 组键')
  assert.deepEqual(Object.keys(CONFIG_SCHEMA.review.fields).sort(), Object.keys(CONFIG_DEFAULTS.review).sort())
  const warnings = []
  const { config } = validateConfig({}, { warn: (m) => warnings.push(m) })
  assert.deepEqual(warnings, [])
  assert.deepEqual(config.review, { ...CONFIG_DEFAULTS.review })
  const partial = validateConfig({ review: { enabled: false, dailyBudget: 0 } }, { warn: (m) => warnings.push(m) })
  assert.deepEqual(partial.warnings, [])
  assert.equal(partial.config.review.enabled, false)
  assert.equal(partial.config.review.dailyBudget, 0)
  assert.equal(partial.config.review.batchSize, CONFIG_DEFAULTS.review.batchSize, '缺省字段补齐')
  assert.equal(partial.config.review.allowModelDecide, false)
})

test('extractItemToInput 透传 notWhen 与 corrects（extract 产物字段名 corrects；缺省 null）', () => {
  const input = extractItemToInput(
    { content: '规则文本', track: 'memory', kind: 'rule', notWhen: '不适用于临时调试', corrects: 'u-old' },
    { sessionId: 's1', reason: 'idle' },
  )
  assert.equal(input.notWhen, '不适用于临时调试')
  assert.equal(input.corrects, 'u-old')
  assert.equal(input.occurredAt, null)
  assert.match(input.source, /^extract:s1#idle$/)
  const empty = extractItemToInput({ content: 'x' })
  assert.equal(empty.notWhen, null)
  assert.equal(empty.corrects, null)
  const viaAlias = extractItemToInput({ content: 'x', correctsId: 'u-2' })
  assert.equal(viaAlias.corrects, 'u-2', '兼容调用方直接给 correctsId')
})

test('approve 分派：runtime.approveSuggestion 把 memory-review 交给 approveReviewSuggestion（经 mem_review + allowModelDecide=true 端到端）', async () => {
  const app = assemble('approve-review', { review: { allowModelDecide: true } })
  try {
    const store = new Store(app.db)
    const llm = fakeReviewLlm('茶只接受茉莉花茶，不喝任何含咖啡因的饮料。')
    const reviewRes = await runReview({ store, llm, route: { provider: 'fake', model: 'fake-review' }, config: { ...REVIEW_DEFAULTS }, now: Date.now() })
    assert.equal(reviewRes.ok, true)
    assert.equal(reviewRes.suggested, 1, `评审应产生 1 条建议：${JSON.stringify(reviewRes)}`)
    const pending = store.listSuggestions({ status: 'pending' }).filter((s) => s.kind === 'memory-review')
    assert.equal(pending.length, 1)
    const sugId = pending[0].id
    // suggest-only：评审后源条未变
    assert.equal(store.getUnit('u-tea').content, FACT)

    const tool = app.defs.find((d) => d.name === 'mem_review')
    assert.ok(tool, 'mem_review 未注册')
    const res = await tool.execute({ action: 'approve', id: sugId }, { agent: { session: { id: 'sess-review' } } })
    assert.match(res.text, /^approve .* 完成$/, `批准应成功：${JSON.stringify(res)}`)
    const after = store.getUnit('u-tea')
    assert.equal(after.content, '茶只接受茉莉花茶，不喝任何含咖啡因的饮料。')
    assert.equal(Number(after.version), 2, 'rewrite 批准后 version++')
    const row = store.db.prepare('SELECT status, decided_by FROM suggestions WHERE id = ?').get(sugId)
    assert.equal(row.status, 'approved')
    const history = store.db.prepare('SELECT content FROM unit_history WHERE id = ?').all('u-tea')
    assert.ok(history.some((h) => h.content === FACT), '旧正文应进 unit_history')
  } finally {
    app.disposeAll()
  }
})

test('approve 分派：memory-abstract 交给 approveAbstractSuggestion（插 abstract + 源条 superseded + outbox）', async () => {
  const app = assemble('approve-abstract', { review: { allowModelDecide: true } })
  try {
    const store = new Store(app.db)
    const a = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '事实甲：提交前必须跑测试。' })
    const b = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '事实乙：提交信息必须写明影响范围。' })
    const made = createAbstractSuggestion({ store, sources: [a.id, b.id], content: '规则总则：提交前跑测试，提交信息写明影响范围。' })
    assert.equal(made.ok, true)
    assert.equal(made.created, 1, `应创建 1 条 memory-abstract 建议：${JSON.stringify(made)}`)
    const sugId = made.id
    assert.equal(store.getUnit(a.id).status, 'active', '建议制：创建建议不改源条')

    const tool = app.defs.find((d) => d.name === 'mem_review')
    const res = await tool.execute({ action: 'approve', id: sugId }, { agent: { session: { id: 'sess-abstract' } } })
    assert.match(res.text, /^approve .* 完成$/, `抽象批准应成功：${JSON.stringify(res)}`)
    const row = store.db.prepare('SELECT status FROM suggestions WHERE id = ?').get(sugId)
    assert.equal(row.status, 'approved')
    assert.equal(store.getUnit(a.id).status, 'superseded')
    assert.equal(store.getUnit(b.id).status, 'superseded')
    const abstracts = store.db.prepare("SELECT * FROM units WHERE kind = 'abstract'").all()
    assert.equal(abstracts.length, 1, '应插入 1 条 abstract')
    assert.equal(store.getUnit(a.id).superseded_by, abstracts[0].id)
    assert.match(store.getMeta('obsolete:outbox', '[]'), new RegExp(a.id), '源条退役应写 outbox 过时通告')
  } finally {
    app.disposeAll()
  }
})

test('v0.0.30 接线源码：index 对 memory-review / memory-abstract 分派批准；setInterval 只做 runTickOnce 薄包装并传 reviewCfg', () => {
  const src = readFileSync(new URL('../../lib/index.js', import.meta.url), 'utf8')
  assert.match(src, /row\.kind === 'memory-review'[\s\S]{0,400}approveReviewSuggestion\(/)
  assert.match(src, /row\.kind === 'memory-abstract'[\s\S]{0,400}approveAbstractSuggestion\(/)
  assert.match(src, /state\.reviewCfg = \{ \.\.\.REVIEW_DEFAULTS, \.\.\.\(config\.review \?\? \{\}\) \}/)
  assert.match(src, /await runTickOnce\(\{/, 'setInterval 只做 runTickOnce 的薄包装')
  assert.match(src, /reviewCfg: state\.reviewCfg/)
})

// ─────────────────────────────────────────────────────────────
// 复审整改（B1 / m11）
// ─────────────────────────────────────────────────────────────

test('B1：正常会话跟踪首次 flush 即把 cwd 写入 projects 表（hash=projectHash(cwd)），可移植性门禁才能反查来源路径', () => {
  const app = assemble('b1-project-cwd')
  try {
    const cwd = '/tmp/memcore-runtime-project-cwd-7a1f'
    const handler = app.handlers.get('session/event')
    assert.ok(handler, 'session/event 未订阅')
    // 模拟宿主推来带 cwd 的正常会话事件（首次 flush：state4.flushedAt 缺失 → 立即落库）
    handler(
      { id: 'sess-b1', header: { cwd } },
      { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: '记住：本项目部署脚本放在 deploy 目录。' }] } },
    )
    const row = app.db.prepare('SELECT hash, cwd FROM projects WHERE hash = ?').get(projectHash(cwd))
    assert.ok(row, 'projects 表应有该会话 cwd 的反查行（正常运行时不再为空）')
    assert.equal(row.cwd, cwd)
    assert.equal(row.hash, projectHash(cwd))
    const sess = app.db.prepare('SELECT scope FROM sessions WHERE id = ?').get('sess-b1')
    assert.equal(sess?.scope, `project:${projectHash(cwd)}`, 'sessions.scope 仍按原口径写入')
    // helper 边界：空/非字符串不写、不抛；幂等 upsert
    assert.equal(rememberProjectCwd(new Store(app.db), ''), false)
    assert.equal(rememberProjectCwd(new Store(app.db), null), false)
    assert.equal(rememberProjectCwd(new Store(app.db), cwd), true)
    assert.equal(
      Number(app.db.prepare('SELECT COUNT(*) AS n FROM projects WHERE hash = ?').get(projectHash(cwd)).n),
      1,
      '同 cwd 重复写入应 upsert 为 1 行',
    )
    // 运行时没有手工 putProject 也能量到来源路径：checkPortability 经 scope 反查命中
    const blocked = checkPortability({
      store: new Store(app.db),
      texts: { content: `本项目部署脚本固定在 ${cwd}/deploy 目录执行。` },
      sourceScope: `project:${projectHash(cwd)}`,
      targetTrack: 'memory',
      targetScope: 'global',
    })
    assert.equal(blocked.ok, false, '正常会话路径下同项目路径提级/写入应被门禁拦截')
  } finally {
    app.disposeAll()
  }
})

test('m11：sanitizeExtractedCorrects 对不存在 / 非 active / 自指 / 合法目标的降级与保留', () => {
  const app = assemble('m11-sanitize')
  try {
    const store = new Store(app.db)
    const content = '规则：以后所有提交都必须走 review 分支并跑全量测试。'
    const base = { content, track: 'memory', kind: 'rule' }
    // 不存在
    const ghost = sanitizeExtractedCorrects(store, { ...base, corrects: 'ghost-id-000' })
    assert.equal(ghost.corrects, null)
    assert.equal(ghost.correctsId, null)
    assert.equal(ghost.content, content, '其余字段必须保留')
    assert.equal(ghost.track, 'memory')
    assert.equal(ghost.kind, 'rule')
    // 非 active（archived）
    const archived = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '已归档的旧事实，用于校验 corrects 降级。' })
    const arch = archiveUnit({ store, id: archived.id, reason: 'test', source: 'user' })
    assert.equal(arch.ok, true)
    const toArchived = sanitizeExtractedCorrects(store, { ...base, corrects: archived.id })
    assert.equal(toArchived.corrects, null, '目标是 archived 时必须降级为 null')
    // 自指（corrects 等于本条内容将派生的 unit id）
    const selfId = deriveEntryId('memory', 'global', content)
    const self = sanitizeExtractedCorrects(store, { ...base, corrects: selfId })
    assert.equal(self.corrects, null, '自指必须降级为 null')
    // 合法 active 目标：保留
    const good = sanitizeExtractedCorrects(store, { ...base, corrects: 'u-tea' })
    assert.equal(good.corrects, 'u-tea')
    assert.equal(good.correctsId, 'u-tea')
    // 坏类型 / 非法格式：降级
    assert.equal(sanitizeExtractedCorrects(store, { ...base, corrects: 123 }).corrects, null)
    assert.equal(sanitizeExtractedCorrects(store, { ...base, corrects: 'bad id!' }).corrects, null)
    // 空 / 缺省：归一为 null
    assert.equal(sanitizeExtractedCorrects(store, { ...base }).corrects, null)
    assert.equal(sanitizeExtractedCorrects(store, { ...base, corrects: '' }).corrects, null)
  } finally {
    app.disposeAll()
  }
})

test('m11：抽取 LLM 给了不存在的 corrects id 时，item 仍入队生成 pending suggestion，corrects 为空且正文完整', async () => {
  const cwd = '/tmp/memcore-extract-invalid-corrects'
  const ghostContent = '规则：每次提交前必须跑全量测试并写明影响范围。'
  const validContent = '偏好：回答优先给结论，再给证据。'
  const extractionJson = JSON.stringify({
    items: [
      { content: ghostContent, track: 'memory', kind: 'rule', corrects: 'ghost-id-0000', notWhen: '仅适用于临时调试' },
      { content: validContent, track: 'memory', kind: 'preference', corrects: 'u-tea' },
    ],
    skills: [],
  })
  const llmCalls = []
  const llm = {
    stream(options) {
      llmCalls.push(options)
      return (async function* () {
        yield { type: 'text-delta', text: extractionJson }
        yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 10, reasoningTokens: 0 } }
      })()
    },
  }
  const app = assemble('m11-extract', {}, { llm })
  try {
    const store = new Store(app.db)
    store.setMeta('extract_last_route', JSON.stringify({ provider: 'fake', model: 'fake-extract' }))
    const messages = [
      { role: 'user', text: '记住：每次提交前必须跑全量测试并写明影响范围，这条请长期保留。' },
      { role: 'assistant', text: '好的，我已经记录这条规则，并会在后续每次提交前遵守。' },
      { role: 'user', text: '还有回答时请优先给结论再给证据，之前那条旧结论作废，以这条为准。' },
      { role: 'assistant', text: '明白，我会按新的偏好与规则执行。' },
    ]
    const subject = {
      id: 'sess-extract-m11',
      header: { cwd },
      ownEvents: () =>
        messages.map((m, i) => ({
          type: i % 2 === 0 ? 'user/message' : 'assistant/message',
          seq: i + 1,
          data:
            i % 2 === 0
              ? { role: 'user', content: [{ type: 'text', text: m.text }] }
              : { message: { content: [{ type: 'text', text: m.text }] } },
        })),
    }
    app.handlers.get('session/event')?.(subject, {
      type: 'user/message',
      seq: 1,
      data: { role: 'user', content: [{ type: 'text', text: messages[0].text }] },
    })
    const extractTool = app.defs.find((d) => d.name === 'mem_extract')
    assert.ok(extractTool, 'mem_extract 未注册')
    const res = await extractTool.execute({ sessionId: 'sess-extract-m11' }, { agent: { session: { id: 'sess-extract-m11' } } })
    assert.equal(res.ok, true, `提取应成功：${JSON.stringify(res)}`)
    assert.equal(llmCalls.length, 1, '应调用一次假抽取 llm')
    const pending = store.listSuggestions({ status: 'pending' }).filter((s) => s.kind === 'memory')
    assert.equal(pending.length, 2, `两条抽取 item 都应生成 pending suggestion：${JSON.stringify(pending)}`)
    const payloads = pending.map((r) => JSON.parse(r.payload))
    const ghostPayload = payloads.find((p) => p.content === ghostContent)
    assert.ok(ghostPayload, '非法 corrects 的 item 仍必须保留正文并入队（不得整条被 rejected 丢掉）')
    assert.ok(
      ghostPayload.correctsId === undefined || ghostPayload.correctsId === null,
      `非法 corrects 必须降级为空：${JSON.stringify(ghostPayload.correctsId)}`,
    )
    assert.equal(ghostPayload.notWhen, '仅适用于临时调试', '其余字段（notWhen 等）应保留')
    const validPayload = payloads.find((p) => p.content === validContent)
    assert.ok(validPayload)
    assert.equal(validPayload.correctsId, 'u-tea', '合法 active 目标的 corrects 应保留')
    // 提取路径也维护 projects 表
    assert.ok(app.db.prepare('SELECT cwd FROM projects WHERE hash = ?').get(projectHash(cwd)), 'extractNow 也应维护 projects 表')
  } finally {
    app.disposeAll()
  }
})
