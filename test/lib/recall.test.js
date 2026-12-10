/**
 * 召回侧的四组回归（lib/recall.js + lib/tools.js）：
 *
 *   T1 语料截断：语料按 `ORDER BY rowid LIMIT maxDocs` 建 → 取的是**最早**的 maxDocs 条，
 *      超过上限后新记忆永远进不了 C2/C3（BM25 语料）；且 truncated 只进 degraded，无人消费。
 *   T2 mem_diag 的 graph 通道曾是硬编码 `[]`，而真实图通道是实现的 → 诊断工具在说谎。
 *   T3 as_of / include_expired / follow_supersede；三个 flag 与时间点必须进语料缓存键，
 *      否则一次 as_of 查询会污染默认语料（静默返回过期集合，比慢更坏）。
 *   T4 边界输入：空串 / undefined / 非法日期 / 未来 / 1970 之前 / 无过期条目 / 悬空后继 / 两两组合。
 *
 * 断言口径：不只"不崩"，还要"结果集符合声明语义"——每条用例都写明语义再断言。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { CORPUS_VARIANT_CAP, parseAsOf, Recall } from '../../lib/recall.js'
import { clearSessionMode, setSessionMode } from '../../lib/session-modes.js'
import { upsertNodes } from '../../lib/skeleton.js'
import { Store } from '../../lib/store.js'
import { buildTools } from '../../lib/tools.js'

const DAY = 86400000
/** 固定历史时刻，避免用例依赖"现在几点"。 */
const T0 = 1_600_000_000_000 // 2020-09-13
const T_EDIT = T0 + 100 * DAY
const T_ARCHIVE = T0 + 200 * DAY

function fixture({ units = [], config = {} } = {}) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-recall4-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  for (const unit of units) seed(store, unit)
  const recall = new Recall(store, config)
  return { db, store, recall, done: () => closeDb(db) }
}

function seed(
  store,
  {
    id,
    content,
    track = 'memory',
    scope = 'global',
    kind = 'fact',
    meta = null,
    importance = 0.5,
    status = 'active',
    createdAt = T0,
    occurredAt = null,
    pinned = 0,
    updatedAt = null,
  },
) {
  const res = store.insertUnit({ id, track, scope, kind, content, meta, createdAt, importance, status })
  assert.ok(res.id, `插入失败：${content}`)
  store.db
    .prepare('UPDATE units SET importance = ?, occurred_at = ?, pinned = ?, updated_at = COALESCE(?, updated_at) WHERE id = ?')
    .run(importance, occurredAt, pinned, updatedAt, res.id)
  return res.id
}

/** 绕过 store 直插（20000 条走 insertUnit 太慢）；tokens 预置，FTS 不建（本文件不需要词法通道）。 */
function bulkInsert(db, count, { prefix = 'bulk', status = 'active', baseTs = T0 } = {}) {
  const stmt = db.prepare(
    `INSERT INTO units (id, track, scope, kind, content, tokens, content_hash, meta, day, ord, source_file,
                        created_at, updated_at, git_branch, importance, pinned, status, origin, lamport)
     VALUES (?, 'memory', 'global', 'fact', ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL, 0.5, 0, ?, 'import', 0)`,
  )
  db.exec('BEGIN')
  for (let i = 0; i < count; i += 1) {
    const id = `${prefix}-${i}`
    const content = `${prefix} unit number ${i}`
    stmt.run(id, content, `${prefix}tok${i}`, `hash-${id}`, baseTs + i, baseTs + i, status)
  }
  db.exec('COMMIT')
}

/** 工具输出必须全部在 output.schema 里声明过：宿主按 additionalProperties:false 校验，漏一个就整条 invalid output。 */
function assertDeclaredOutput(tool, value) {
  const props = tool.output?.schema?.properties ?? {}
  for (const key of Object.keys(value)) {
    assert.ok(Object.hasOwn(props, key), `${tool.name} 返回了未声明的字段 ${key}（宿主会判 invalid output）`)
  }
}

const toolOf = (store, recall, name) => buildTools({ store, recall, host: {}, config: {} }).find((t) => t.name === name)

// ───────────────────────────── T1：语料截断 ─────────────────────────────

test('T1：空库不崩，且如实报 0 条语料 / 未截断', () => {
  const { recall, done } = fixture()
  const res = recall.search({ query: 'zulu', log: false })
  assert.deepEqual(res.hits, [])
  assert.equal(res.corpusTruncated, false)
  assert.equal(res.corpusDocs, 0)
  assert.equal(res.corpusLimit, 20000)
  // 未截断时 degraded 里不该出现截断告警（否则告警会因为"永远都在"而被无视）
  assert.equal(res.degraded.some((d) => d.includes('语料超过')), false)
  done()
})

test('T1：恰好等于上限不算截断', () => {
  const { db, recall, done } = fixture({ config: { maxCorpusDocs: 5, coldStartUnits: 0 } })
  bulkInsert(db, 5)
  const res = recall.search({ query: 'bulk', log: false })
  assert.equal(res.corpusTruncated, false)
  assert.equal(res.corpusDocs, 5)
  assert.equal(recall.corpus.ensure().docs.size, 5)
  done()
})

test('T1：超限时最新写入的条目必进语料（改造前 ORDER BY rowid 取的是最早 N 条）', () => {
  const { db, store, recall, done } = fixture({ config: { maxCorpusDocs: 10, coldStartUnits: 0 } })
  for (let i = 0; i < 10; i += 1) {
    seed(store, { id: `old-${i}`, content: `旧条目 number${i} 常规内容`, createdAt: T0 + i })
  }
  // 关键：这条的 occurred/created 被设成极早（排序键最旧），只有"按 rowid 保留最新写入"才救得回来。
  // 改造前的 `ORDER BY rowid LIMIT 10` 一定把它挤出去；改造后它必须进语料并且可检索。
  const newcomer = seed(store, { id: 'newcomer', content: 'zuluq 刚写下的新记忆', createdAt: 1 })
  const corpus = recall.corpusFor({}).ensure()
  assert.equal(corpus.truncated, true)
  assert.equal(corpus.docs.size, 10)
  assert.ok(corpus.docs.has(newcomer), '最新写入的条目必须无条件进语料')
  assert.ok(!corpus.docs.has('old-0'), '被淘汰的是最旧且不重要的一端')
  const res = recall.search({ query: 'zuluq', log: false })
  assert.equal(res.corpusTruncated, true)
  assert.equal(res.hits[0]?.id, newcomer, '新记忆必须能被检索到（这是 T1 的真 bug）')
  assert.ok(res.degraded.some((d) => d.includes('语料超过')), 'degraded 仍保留人话告警')
  done()
})

test('T1：20000 条不截断；20001 条时截断且新条目仍可检索（真实上限，不用缩小配置）', () => {
  const { db, store, recall, done } = fixture({ config: { coldStartUnits: 0 } })
  bulkInsert(db, 20000)
  const exact = recall.corpusFor({}).ensure()
  assert.equal(exact.docs.size, 20000, '恰好 20000 条必须全量进语料')
  assert.equal(exact.truncated, false)

  const newcomer = seed(store, { id: 'zulu-newest', content: 'needlehead 第两万零一条', createdAt: T0 + 100000 })
  const over = recall.corpusFor({}).ensure()
  assert.equal(over.truncated, true, '20001 条必须报截断')
  assert.equal(over.docs.size, 20000)
  assert.ok(over.docs.has(newcomer), '第 20001 条（最新写入）必须进语料')
  assert.equal(over.docs.has('bulk-0'), false, '最旧的一条被淘汰')

  const res = recall.search({ query: 'needlehead', log: false })
  assert.equal(res.hits[0]?.id, newcomer)
  assert.equal(res.corpusTruncated, true)
  assert.equal(res.corpusDocs, 20000)
  done()
})

test('T1：大量 archived 混入时既不占语料名额、也不被检索到', () => {
  const { db, recall, done } = fixture({ config: { maxCorpusDocs: 20000, coldStartUnits: 0 } })
  bulkInsert(db, 15000, { prefix: 'gone', status: 'archived' })
  bulkInsert(db, 5000, { prefix: 'live' })
  const corpus = recall.corpusFor({}).ensure()
  assert.equal(corpus.docs.size, 5000, 'archived 不占名额：15000 条归档不该把 active 挤掉')
  assert.equal(corpus.truncated, false, '15000 归档 + 5000 active 没超过上限')
  assert.equal(corpus.docs.has('gone-0'), false)
  assert.equal(recall.search({ query: 'gonetok0', log: false }).hits.length, 0, '默认不检索过期条目')
  done()
})

test('T1：mem_search 消费 truncated —— 结构化字段 + 文本告警都出现', async () => {
  const { db, store, recall, done } = fixture({ config: { maxCorpusDocs: 5, coldStartUnits: 0 } })
  bulkInsert(db, 5)
  seed(store, { id: 'n1', content: 'zuluq 最新一条', createdAt: T0 + 99 })
  const memSearch = toolOf(store, recall, 'mem_search')
  const out = await memSearch.execute({ query: 'zuluq' }, {})
  assertDeclaredOutput(memSearch, out)
  assert.equal(out.corpusTruncated, true)
  assert.equal(out.corpusDocs, 5)
  assert.match(out.text, /语料已截断/, '模型可见的文本里也要有，否则注入侧仍然"无人消费"')
  assert.equal(out.hits[0]?.id, 'n1')
  done()
})

// ───────────────────────────── T2：mem_diag 的 graph 通道 ─────────────────────────────

function graphFixture() {
  // 图通道要 ≥ minEdges 条边：给一条 association 边，并把阈值调到 1
  const ctx = fixture({
    units: [
      { id: 'seed', content: 'alpha zulu 关联种子条目' },
      { id: 'linked', content: 'bravo 完全不含查询词的邻居' },
      { id: 'other', content: 'charlie 无关内容' },
    ],
    config: { coldStartUnits: 0, channels: { graph: { enabled: true, weight: 0.6, minEdges: 1, seedCount: 8 } } },
  })
  ctx.db.prepare("INSERT INTO edges (from_id, to_id, kind, weight) VALUES ('seed', 'linked', 'association', 1)").run()
  return ctx
}

test('T2：diag 输出真实 graph 榜（改造前恒为空数组，等于说谎）', () => {
  const { recall, done } = graphFixture()
  const diag = recall.diag('alpha zulu', { scopes: 'all', limit: 6 })
  assert.ok(Array.isArray(diag.channels.graph), 'graph 必须是数组')
  assert.ok(diag.channels.graphEdges > 0, '边数要能被核对')
  assert.equal(diag.channels.graphSkipped, null)
  assert.ok(
    diag.channels.graph.some((h) => h.id === 'linked'),
    `图通道必须补出"词面没命中但强关联"的邻居，实际 ${JSON.stringify(diag.channels.graph)}`,
  )
  const linked = diag.channels.graph.find((h) => h.id === 'linked')
  assert.match(String(linked.reason), /PPR 关联/, '每条图命中都要带 lane 溯源')
  assert.match(diag.formatter(), /── graph ──/)
  assert.match(diag.formatter(), /PPR 关联/)
  done()
})

test('T2：diag 的 lane 溯源与跳过原因都在（不静默吞掉跳过）', () => {
  const { recall, done } = graphFixture()
  const diag = recall.diag('alpha zulu', { scopes: 'all', limit: 6 })
  for (const lane of ['lexical', 'sparse', 'granularity', 'graph', 'temporal']) {
    assert.ok(Object.hasOwn(diag.channels, lane), `缺通道 ${lane}`)
  }
  // temporal 没有时间表达 → 必须给跳过原因，而不是"0 条"让人以为没命中
  assert.ok(diag.channels.temporalSkipped, '时序通道的跳过原因必须可见')
  // 融合命中的 lane 溯源：每条命中都能说清走了哪几条通道
  assert.ok(diag.lanes.length > 0)
  for (const item of diag.lanes) assert.ok(Array.isArray(item.lanes) && item.lanes.length > 0)
  assert.match(diag.formatter(), /语料 \d+\/\d+ 条/)
  done()
})

test('T2：图通道禁用 / 边不足时 diag 如实报原因，而不是空数组', () => {
  const disabled = fixture({ config: { coldStartUnits: 0, channels: { graph: { enabled: false, weight: 0.6 } } } })
  const d1 = disabled.recall.diag('alpha', { limit: 4 })
  assert.deepEqual(d1.channels.graph, [])
  assert.match(String(d1.channels.graphSkipped), /disabled/)
  disabled.done()

  // 边不足：默认 minEdges=20，只有 0 条边
  const thin = graphFixture()
  // mergeConfig 对每个通道是**整块替换**（不是深合并）：只给 minEdges 会把 enabled 丢掉，
  // 那不是我们要测的分支（那会变成"disabled"），所以这里给全字段
  thin.recall.reconfigure({ channels: { graph: { enabled: true, weight: 0.6, minEdges: 20 } } })
  const d2 = thin.recall.diag('alpha zulu', { limit: 4 })
  assert.deepEqual(d2.channels.graph, [])
  assert.match(String(d2.channels.graphSkipped), /关联边不足/, '真实原因必须说清，否则会被误判成"图通道没实现"')
  thin.done()
})

// ───────────────────────────── T3：时间旅行 ─────────────────────────────

/** 把一条记忆改成 archived 并补上 changes 记录（与 lib/evolution.js:377 同一形状）。 */
function archiveWithLog(db, store, id, at = T_ARCHIVE) {
  db.prepare("UPDATE units SET status = 'archived', updated_at = ? WHERE id = ?").run(at, id)
  db.prepare("INSERT INTO changes (entity, entity_id, op, payload, device, lamport, at) VALUES ('unit', ?, 'status', ?, 'test', 0, ?)").run(
    id,
    JSON.stringify({ status: 'archived', reason: 'decay' }),
    at,
  )
  return store.getUnit(id)
}

test('T3：include_expired=false（默认）不返回过期条目，true 才返回', () => {
  const { db, store, recall, done } = fixture({ units: [{ id: 'live', content: 'zuluq 现役条目' }], config: { coldStartUnits: 0 } })
  seed(store, { id: 'dead', content: 'zuluq 已归档条目' })
  archiveWithLog(db, store, 'dead')

  const off = recall.search({ query: 'zuluq', log: false })
  assert.deepEqual(off.hits.map((h) => h.id), ['live'])
  assert.equal(off.includeExpired, false)

  const on = recall.search({ query: 'zuluq', includeExpired: true, log: false })
  assert.deepEqual(new Set(on.hits.map((h) => h.id)), new Set(['live', 'dead']))
  assert.equal(on.includeExpired, true)
  assert.equal(on.corpusDocs, 2)
  done()
})

test('T3：as_of 走状态维度（那时 active → 现在 archived 仍能返回）', () => {
  const { db, store, recall, done } = fixture({ config: { coldStartUnits: 0 } })
  seed(store, { id: 'gone', content: 'zuluq 后来被归档的条目' })
  archiveWithLog(db, store, 'gone')

  // as_of 早于归档时刻 → 当时它成立
  const before = recall.search({ query: 'zuluq', asOf: T_ARCHIVE - DAY, log: false })
  assert.deepEqual(before.hits.map((h) => h.id), ['gone'])
  assert.equal(before.asOf, T_ARCHIVE - DAY)

  // as_of 晚于归档时刻且不含过期 → 不成立
  assert.deepEqual(recall.search({ query: 'zuluq', asOf: T_ARCHIVE + DAY, log: false }).hits, [])

  // as_of 晚于归档时刻但含过期 → 返回（它是"过期条目"，不是"当时成立"）
  assert.deepEqual(recall.search({ query: 'zuluq', asOf: T_ARCHIVE + DAY, includeExpired: true, log: false }).hits.map((h) => h.id), ['gone'])
  done()
})

test('T3：as_of 走内容维度（unit_history.edited_at）—— 返回当时的正文', () => {
  const { db, store, recall, done } = fixture({ config: { coldStartUnits: 0 } })
  const id = seed(store, { id: 'edited', content: 'zuluq 旧正文第一版', createdAt: T0 })
  assert.ok(store.updateUnit(id, { content: 'zuluq 新正文第二版' }).ok)
  // updateUnit 用 Date.now() 记 edited_at；把这次编辑钉到 T_EDIT，用例才不依赖机器时钟
  db.prepare('UPDATE unit_history SET edited_at = ? WHERE id = ? AND version = 1').run(T_EDIT, id)

  const past = recall.search({ query: 'zuluq', asOf: T_EDIT - DAY, log: false })
  assert.equal(past.hits[0]?.id, id)
  assert.equal(past.hits[0]?.content, 'zuluq 旧正文第一版', 'as_of 必须拿回**当时**的正文')

  const now = recall.search({ query: 'zuluq', asOf: T_EDIT + DAY, log: false })
  assert.equal(now.hits[0]?.content, 'zuluq 新正文第二版')

  // 未指定 as_of 仍是最新正文（默认路径不变）
  assert.equal(recall.search({ query: 'zuluq', log: false }).hits[0]?.content, 'zuluq 新正文第二版')
  done()
})

test('T3：follow_supersede 改取 active 后继（逐跳，带来源标注）', () => {
  const { db, store, recall, done } = fixture({ config: { coldStartUnits: 0, channels: { graph: { enabled: false } } } })
  seed(store, { id: 'v1', content: 'zuluq 旧结论：先做 A 方案' })
  seed(store, { id: 'v2', content: 'zuluq 中间结论：先做 B 方案' })
  seed(store, { id: 'v3', content: 'zuluq 最新结论：先做 C 方案' })
  db.prepare("UPDATE units SET status = 'superseded', superseded_by = 'v2' WHERE id = 'v1'").run()
  db.prepare("UPDATE units SET status = 'superseded', superseded_by = 'v3' WHERE id = 'v2'").run()

  const plain = recall.search({ query: 'zuluq', includeExpired: true, log: false })
  assert.ok(plain.hits.some((h) => h.id === 'v1'), 'follow=false 时原样返回被取代的条目')

  const followed = recall.search({ query: 'zuluq', includeExpired: true, followSupersede: true, log: false })
  const redirected = followed.hits.find((h) => h.id === 'v3')
  assert.ok(redirected, `必须改取 active 后继，实际 ${JSON.stringify(followed.hits.map((h) => h.id))}`)
  assert.equal(redirected.supersededFrom, 'v1', '要标注是从哪条改过来的')
  assert.deepEqual(redirected.supersededChain, ['v1', 'v2'], '两跳链要留全')
  assert.match(redirected.content, /C 方案/, '正文必须换成后继的')
  assert.equal(followed.hits.some((h) => h.id === 'v1'), false, '同一后继只出现一次（去重）')
  done()
})

test('T3：三个 flag 与 as_of 时间点都在语料缓存键里（否则静默返回过期语料）', () => {
  const { db, store, recall, done } = fixture({ units: [{ id: 'live', content: 'zuluq 现役' }], config: { coldStartUnits: 0 } })
  seed(store, { id: 'dead', content: 'zuluq 归档' })
  archiveWithLog(db, store, 'dead')

  const ids = (res) => res.hits.map((h) => h.id).sort()
  // 顺序刻意打乱：先默认、再含过期、再 as_of、再默认 —— 任何一次污染都会在这里露出来
  assert.deepEqual(ids(recall.search({ query: 'zuluq', log: false })), ['live'])
  assert.deepEqual(ids(recall.search({ query: 'zuluq', includeExpired: true, log: false })), ['dead', 'live'])
  assert.deepEqual(ids(recall.search({ query: 'zuluq', asOf: T_ARCHIVE - DAY, log: false })), ['dead', 'live'])
  assert.deepEqual(ids(recall.search({ query: 'zuluq', log: false })), ['live'], '默认变体不能被前面两次查询污染')
  assert.deepEqual(ids(recall.search({ query: 'zuluq', asOf: T0 - DAY, log: false })), [], 'as_of 早于创建时刻 → 空')

  // 变体必须是不同实例、各自独立缓存
  const base = recall.corpusFor({})
  assert.notEqual(recall.corpusFor({ includeExpired: true }), base)
  assert.notEqual(recall.corpusFor({ asOf: T0 }), base)
  assert.notEqual(recall.corpusFor({ asOf: T0 }), recall.corpusFor({ asOf: T0 + 1 }))
  assert.equal(recall.corpusFor({ asOf: T0 }), recall.corpusFor({ asOf: T0 }), '同一变体要复用缓存')
  assert.equal(recall.corpus, base, 'this.corpus 仍是默认变体（既有调用方的契约）')
  assert.equal(recall.corpus.variantKey, 'active|now')
  done()
})

test('T3：mem_search 透传三参数，schema 声明 additionalProperties:false 且输出字段已声明', async () => {
  const { db, store, recall, done } = fixture({ units: [{ id: 'live', content: 'zuluq 现役' }], config: { coldStartUnits: 0 } })
  seed(store, { id: 'dead', content: 'zuluq 归档' })
  archiveWithLog(db, store, 'dead')
  const memSearch = toolOf(store, recall, 'mem_search')

  assert.equal(memSearch.parameters.additionalProperties, false)
  for (const name of ['as_of', 'include_expired', 'follow_supersede']) {
    assert.ok(memSearch.parameters.properties[name], `缺参数 ${name}`)
    assert.ok(String(memSearch.parameters.properties[name].description).length > 10, `${name} 的描述要写清语义`)
  }

  const base = await memSearch.execute({ query: 'zuluq' }, {})
  assertDeclaredOutput(memSearch, base)
  assert.equal(base.window, 'as_of=未指定 · include_expired=false · follow_supersede=false')

  const on = await memSearch.execute({ query: 'zuluq', include_expired: true, as_of: String(T_ARCHIVE - DAY) }, {})
  assertDeclaredOutput(memSearch, on)
  assert.match(on.window, new RegExp(`as_of=${T_ARCHIVE - DAY}`))
  assert.match(on.window, /include_expired=true/)
  assert.deepEqual(new Set(on.hits.map((h) => h.id)), new Set(['live', 'dead']))
  done()
})

// ───────────────────────────── T4：边界输入 ─────────────────────────────

test('T4：parseAsOf 的边界（空串 / undefined / 非法 / 未来 / 1970 之前）', () => {
  assert.deepEqual(parseAsOf(undefined), { at: null, note: null })
  assert.deepEqual(parseAsOf(null), { at: null, note: null })
  assert.deepEqual(parseAsOf(''), { at: null, note: null }, '空串 = 未指定，不是 1970')
  assert.deepEqual(parseAsOf('   '), { at: null, note: null })
  // 纯数字串按 epoch 毫秒解释（'2026' 不是年份 —— 不猜）
  assert.deepEqual(parseAsOf(0), { at: 0, note: null })
  assert.deepEqual(parseAsOf('1700000000000'), { at: 1700000000000, note: null })
  assert.deepEqual(parseAsOf('2026'), { at: 2026, note: null })
  // ISO 日期取"那一天结束时"（闭区间右端）
  const endOfDay = parseAsOf('2026-01-01').at
  assert.ok(endOfDay > Date.parse('2026-01-01T00:00:00'))
  assert.equal(new Date(endOfDay).getHours(), 23)
  assert.equal(new Date(endOfDay).getMinutes(), 59)
  // 1970 之前合法（语义 = 那时还没有记忆，结果为空，不是报错）
  assert.equal(parseAsOf('1969-06-01').at < 0, true)
  assert.equal(parseAsOf(-86400000).at, -86400000)
  // 非法的四种：不抛、不猜，给 note
  for (const bad of ['not-a-date', '2026-13-45', '2026-02-30', Number.NaN, {}]) {
    const parsed = parseAsOf(bad)
    assert.equal(parsed.at, null, `${JSON.stringify(bad)} 必须按未指定处理`)
    assert.ok(parsed.note, `${JSON.stringify(bad)} 必须给 note`)
  }
  // [] 经 String() 变成空串 ⇒ 与"未指定"同义（不是非法值，不需要 note）
  assert.deepEqual(parseAsOf([]), { at: null, note: null })
})

test('T4：as_of 空串 / undefined / 非法值与"不传"完全等价（结果集不变）', () => {
  const { recall, done } = fixture({ units: [{ id: 'a', content: 'zuluq 条目一' }, { id: 'b', content: 'zuluq 条目二' }], config: { coldStartUnits: 0 } })
  const base = recall.search({ query: 'zuluq', log: false }).hits.map((h) => h.id)
  for (const value of ['', '   ', undefined, null]) {
    const res = recall.search({ query: 'zuluq', asOf: value, log: false })
    assert.deepEqual(res.hits.map((h) => h.id), base, `as_of=${JSON.stringify(value)} 应与不传等价`)
    assert.equal(res.asOf, null)
    assert.equal(res.asOfNote, null)
  }
  for (const bad of ['not-a-date', '2026-13-45']) {
    const res = recall.search({ query: 'zuluq', asOf: bad, log: false })
    assert.deepEqual(res.hits.map((h) => h.id), base, `非法 as_of=${bad} 应按未指定处理（结果不变）`)
    assert.equal(res.asOf, null)
    assert.match(res.asOfNote, /按未指定处理/)
  }
  done()
})

test('T4：as_of 未来时间 = 全部成立；1970 之前 = 空集，都不崩', () => {
  const { recall, done } = fixture({ units: [{ id: 'a', content: 'zuluq 未来也还在' }], config: { coldStartUnits: 0 } })
  const futureTs = Date.now() + 365 * DAY
  const future = recall.search({ query: 'zuluq', asOf: futureTs, log: false })
  assert.deepEqual(future.hits.map((h) => h.id), ['a'], '未来时间点上条目仍然成立')
  assert.equal(future.asOf, Math.trunc(futureTs))

  const ancient = recall.search({ query: 'zuluq', asOf: '1969-06-01', log: false })
  assert.deepEqual(ancient.hits, [], '1970 之前还没有任何记忆 → 空集')
  assert.equal(ancient.corpusDocs, 0)
  assert.equal(ancient.asOfNote, null, '1970 之前是合法输入，不该被记成解析失败')

  assert.deepEqual(recall.search({ query: 'zuluq', asOf: -86400000, log: false }).hits, [])
  done()
})

test('T4：include_expired=true 但库内没有过期条目 → 正常工作、不崩、不报假告警', () => {
  const { recall, done } = fixture({ units: [{ id: 'a', content: 'zuluq 唯一一条' }], config: { coldStartUnits: 0 } })
  const res = recall.search({ query: 'zuluq', includeExpired: true, log: false })
  assert.deepEqual(res.hits.map((h) => h.id), ['a'])
  assert.equal(res.corpusDocs, 1)
  assert.equal(res.includeExpired, true)
  assert.equal(res.corpusVariant, 'all|now')
  assert.deepEqual(recall.search({ query: '完全不存在的词', includeExpired: true, log: false }).hits, [])
  done()
})

test('T4：follow_supersede=true 但后继悬空 / 指向自己 / 成环 → 原样保留，不崩不死循环', () => {
  const { db, store, recall, done } = fixture({ config: { coldStartUnits: 0, channels: { graph: { enabled: false } } } })
  seed(store, { id: 'dangling', content: 'zuluq 后继不存在' })
  seed(store, { id: 'selfref', content: 'zuluq 后继指向自己' })
  seed(store, { id: 'ring-a', content: 'zuluq 环 A' })
  seed(store, { id: 'ring-b', content: 'zuluq 环 B' })
  db.prepare("UPDATE units SET status = 'superseded', superseded_by = 'missing-id' WHERE id = 'dangling'").run()
  db.prepare("UPDATE units SET status = 'superseded', superseded_by = 'selfref' WHERE id = 'selfref'").run()
  db.prepare("UPDATE units SET status = 'superseded', superseded_by = 'ring-b' WHERE id = 'ring-a'").run()
  db.prepare("UPDATE units SET status = 'superseded', superseded_by = 'ring-a' WHERE id = 'ring-b'").run()

  const res = recall.search({ query: 'zuluq', includeExpired: true, followSupersede: true, log: false })
  const byId = new Map(res.hits.map((h) => [h.id, h]))
  for (const id of ['dangling', 'selfref', 'ring-a', 'ring-b']) {
    assert.ok(byId.has(id), `${id} 必须原样保留（不能返回一个指不到正文的卡片）`)
    assert.equal(byId.get(id).supersededFrom, null)
    assert.equal(byId.get(id).supersedeDangling, true, `${id} 要标 supersedeDangling 让人知道后继断了`)
  }
  done()
})

test('T4：三个 flag 两两组合成 8 种都不崩，且结果集符合各自语义', () => {
  const { db, store, recall, done } = fixture({ config: { coldStartUnits: 0, channels: { graph: { enabled: false } } } })
  seed(store, { id: 'active', content: 'zuluq 现役' })
  seed(store, { id: 'old', content: 'zuluq 被取代的旧版' })
  seed(store, { id: 'next', content: 'zuluq 后继新版' })
  seed(store, { id: 'gone', content: 'zuluq 已归档' })
  db.prepare("UPDATE units SET status = 'superseded', superseded_by = 'next' WHERE id = 'old'").run()
  archiveWithLog(db, store, 'gone')

  const cases = []
  for (const expired of [false, true]) {
    for (const follow of [false, true]) {
      for (const asOf of [null, T_ARCHIVE - DAY, T_ARCHIVE + DAY, 'not-a-date', '']) {
        cases.push({ expired, follow, asOf })
      }
    }
  }
  for (const c of cases) {
    const res = recall.search({ query: 'zuluq', includeExpired: c.expired, followSupersede: c.follow, asOf: c.asOf, log: false })
    const ids = res.hits.map((h) => h.id)
    const label = `include_expired=${c.expired} follow=${c.follow} as_of=${JSON.stringify(c.asOf)}`
    assert.ok(Array.isArray(ids), label)
    // 语义断言：不含过期 ⇒ 一切非 active 条目都不该出现
    if (!c.expired && (c.asOf === null || c.asOf === '' || c.asOf === 'not-a-date')) {
      assert.equal(ids.includes('gone'), false, `${label}：归档条目不得出现`)
      assert.equal(ids.includes('old'), false, `${label}：被取代条目不得出现`)
      assert.ok(ids.includes('active'), `${label}：现役条目必须在`)
    }
    // 含过期且不 follow ⇒ 旧版原样在榜
    if (c.expired && !c.follow && (c.asOf === null || c.asOf === '' || c.asOf === 'not-a-date')) {
      assert.ok(ids.includes('old'), `${label}：不 follow 时旧版原样返回`)
    }
    // 含过期且 follow ⇒ 旧版被换成后继，且不重复
    if (c.expired && c.follow && (c.asOf === null || c.asOf === '' || c.asOf === 'not-a-date')) {
      assert.equal(ids.includes('old'), false, `${label}：follow 后不该再出现旧 id`)
      assert.ok(ids.includes('next'), `${label}：必须出现后继`)
      assert.equal(new Set(ids).size, ids.length, `${label}：命中不许重复`)
    }
    // as_of 早于归档 ⇒ 归档条目当时成立
    if (c.asOf === T_ARCHIVE - DAY) assert.ok(ids.includes('gone'), `${label}：那时它还成立`)
  }
  done()
})

// ───────────────────────────── mem_recall 的时间旅行（骨架节点维度） ─────────────────────────────

function recallFixture() {
  const ctx = fixture()
  const memRecall = toolOf(ctx.store, ctx.recall, 'mem_recall')
  return { ...ctx, memRecall }
}

const nodeSession = (id) => ({ id, header: { id, cwd: '/tmp/proj' }, ownEvents: () => [] })

test('T4：mem_recall 的 as_of / include_expired 在自己数据模型上成立，边界不崩', async () => {
  const { db, store, memRecall, done } = recallFixture()
  upsertNodes(store, {
    sessionId: 's1',
    nodes: [
      { kind: 'constraint', content: '不要改 package.json，锁文件原样。', hash: 'h1', pin: 1 },
      { kind: 'decision', content: '决定用 anchor 而不是摘要。', hash: 'h2' },
    ],
  })
  db.prepare('UPDATE nodes SET created_at = ?').run(T0 - DAY)
  // 第二条被裁剪（status=pruned）
  db.prepare("UPDATE nodes SET status = 'pruned', updated_at = ? WHERE content_hash = 'h2'").run(T_ARCHIVE)
  const exec = { agent: { session: nodeSession('s1') } }

  assert.equal(memRecall.parameters.additionalProperties, false)
  for (const name of ['as_of', 'include_expired']) assert.ok(memRecall.parameters.properties[name], `缺参数 ${name}`)

  const base = await memRecall.execute({ query: 'package.json' }, exec)
  assertDeclaredOutput(memRecall, base)
  assert.match(base.text, /package\.json/)

  // pruned 节点默认不返回，include_expired=true 才返回
  const off = await memRecall.execute({ query: 'anchor 摘要' }, exec)
  assert.equal(off.hits, 0, '默认不含被裁剪的节点')
  const on = await memRecall.execute({ query: 'anchor 摘要', include_expired: true }, exec)
  assert.ok(on.hits >= 1, 'include_expired=true 时被裁剪的节点必须可见')
  assert.match(on.text, /include_expired=true/)

  // as_of 早于节点创建 → 空；之后 → 有
  const before = await memRecall.execute({ query: 'package.json', as_of: String(T0 - 10 * DAY) }, exec)
  assert.equal(before.hits, 0, 'as_of 早于创建时刻 → 那时还没有这个节点')
  assert.match(before.text, /时间旅行 as_of=/)
  const after = await memRecall.execute({ query: 'package.json', as_of: String(T0 + DAY) }, exec)
  assert.ok(after.hits >= 1)

  // 边界：空串 / 非法 / undefined 都不崩且等价于不传
  for (const asOf of ['', 'not-a-date', undefined]) {
    const res = await memRecall.execute({ query: 'package.json', as_of: asOf }, exec)
    assertDeclaredOutput(memRecall, res)
    assert.equal(res.hits, base.hits, `as_of=${JSON.stringify(asOf)} 应与不传等价`)
  }
  // 非法值要如实回显"按未指定处理"，否则调用方分不清"没命中"和"时间窗滤掉了"
  assert.match((await memRecall.execute({ query: 'package.json', as_of: 'not-a-date' }, exec)).text, /按未指定处理/)
  done()
})

// ───────────────────────────── 防御契约（曾真实炸过的形状） ─────────────────────────────

test('evaluateEvidence 允许只传 3 个参数：缺 corpus 时回落默认变体，不因 null 崩', () => {
  // 回归：改造中 `evaluateEvidence(query, hits, channels, corpus = null)` 直接用了
  // `corpus.docs`，而既有单测/调用方只传 3 个参数 → TypeError: Cannot read properties of null (reading 'docs')。
  // 这条用例钉住"可选形参必须是真可选"，同时覆盖显式传变体语料的路径。
  const { recall, done } = fixture({ units: [{ id: 'a', content: 'zuluq 判据条目' }] })
  const hit = { id: 'a', rank: 1, score: 1, channels: { lexical: { rank: 1, score: 1 } } }
  const channels = { lexical: { list: [{ id: 'a', rank: 1, score: 1 }] } }
  assert.equal(recall.evaluateEvidence('zuluq', [hit], channels).inject, true, '3 参数调用必须可用')
  assert.equal(recall.evaluateEvidence('zuluq', [hit], channels, recall.corpusFor({})).inject, true)
  assert.equal(recall.evaluateEvidence('zuluq', [hit], channels, recall.corpusFor({ includeExpired: true })).inject, true)
  done()
})

// ───────────────────────────── 会话级召回闸门（session-modes: recall） ─────────────────────────────

test('recall=off：三个召回入口都返回明确说明，而不是静默空集', async () => {
  const { store, recall, done } = fixture({ units: [{ id: 'a', content: 'zuluq 条目' }], config: { coldStartUnits: 0 } })
  upsertNodes(store, { sessionId: 's-off', nodes: [{ kind: 'constraint', content: 'zuluq 约束内容', hash: 'h-off', pin: 1 }] })
  assert.equal(setSessionMode(store, 's-off', { recall: 'off' }).ok, true)

  const memSearch = toolOf(store, recall, 'mem_search')
  const memRecall = toolOf(store, recall, 'mem_recall')
  const memDiag = toolOf(store, recall, 'mem_diag')
  const exec = { agent: { session: nodeSession('s-off') } }

  const search = await memSearch.execute({ query: 'zuluq' }, exec)
  assertDeclaredOutput(memSearch, search)
  assert.deepEqual(search.hits, [], '关闭时不检索')
  assert.match(search.text, /记忆召回已被关闭/, '必须说清"关闭"而不是留一个空结果')
  assert.match(search.text, /不代表没有相关记忆/, '要明确区分"关闭"与"没有相关记忆"')

  const recallOut = await memRecall.execute({ query: 'zuluq 约束内容' }, exec)
  assertDeclaredOutput(memRecall, recallOut)
  assert.equal(recallOut.hits, 0)
  assert.match(recallOut.text, /记忆召回已被关闭/)

  const diagOut = await memDiag.execute({ query: 'zuluq' }, exec)
  assertDeclaredOutput(memDiag, diagOut)
  assert.match(diagOut.text, /记忆召回已被关闭/)

  // 同一库、别的会话不受影响（闸门是会话级，不是全局）
  const other = await memSearch.execute({ query: 'zuluq' }, { agent: { session: nodeSession('s-normal') } })
  assert.equal(other.hits.length, 1)

  // inherit / on / 只关 capture 都不拦（缺省行为与改造前一致）
  assert.equal(setSessionMode(store, 's-inherit', { recall: 'inherit' }).ok, true)
  assert.equal((await memSearch.execute({ query: 'zuluq' }, { agent: { session: nodeSession('s-inherit') } })).hits.length, 1)
  assert.equal(setSessionMode(store, 's-on', { recall: 'on' }).ok, true)
  assert.equal((await memSearch.execute({ query: 'zuluq' }, { agent: { session: nodeSession('s-on') } })).hits.length, 1)
  assert.equal(setSessionMode(store, 's-cap', { capture: 'off' }).ok, true)
  assert.equal(
    (await memSearch.execute({ query: 'zuluq' }, { agent: { session: nodeSession('s-cap') } })).hits.length,
    1,
    'capture 与 recall 两维独立：只关捕获不该拦住召回',
  )

  // 清除后恢复
  assert.equal(clearSessionMode(store, 's-off').ok, true)
  assert.equal((await memSearch.execute({ query: 'zuluq' }, exec)).hits.length, 1, '清除开关后召回恢复')
  done()
})

test('recall 闸门读不到 store / 非字符串 sessionId 时按放行降级（失效方向必须是记忆照常工作）', async () => {
  const { store, recall, done } = fixture({ units: [{ id: 'a', content: 'zuluq 条目' }], config: { coldStartUnits: 0 } })
  const memSearch = toolOf(store, recall, 'mem_search')
  for (const sid of [null, undefined, 0, '', '   ', {}]) {
    const out = await memSearch.execute({ query: 'zuluq' }, { agent: { session: { id: sid } } })
    assert.ok(out.hits.length >= 1, `sessionId=${JSON.stringify(sid)} 必须放行`)
  }
  // 缺整个 exec 也不崩（工具可以被无会话上下文调用）
  assert.ok((await memSearch.execute({ query: 'zuluq' })).hits.length >= 1)
  done()
})

// ───────────────── F3：语料变体缓存必须有上界（评审 P2）─────────────────

test('F3：连续 N 个不同 as_of 后变体缓存条目数 ≤ CORPUS_VARIANT_CAP，默认变体不受影响', () => {
  const { store, recall, done } = fixture({ units: [{ id: 'live', content: 'zuluq 现役' }], config: { coldStartUnits: 0 } })
  const base = recall.corpus
  assert.equal(base.variantKey, 'active|now')

  // 每个不同时间戳一份 Corpus（含 tf/ents/statusAtMap/historyMap），没有任何上界就是无界增长
  for (let i = 0; i < CORPUS_VARIANT_CAP * 4; i += 1) recall.corpusFor({ asOf: T0 + i })
  assert.ok(
    recall.corpora.size <= CORPUS_VARIANT_CAP,
    `变体缓存必须被压到 ${CORPUS_VARIANT_CAP} 条以内，实际 ${recall.corpora.size}`,
  )

  // 默认变体：同一实例、内容与行为都不因淘汰而改变（既有调用方的契约）
  assert.equal(recall.corpusFor({}), base, '默认变体必须还是同一个实例')
  assert.equal(recall.corpus, base)
  assert.equal(base.variantKey, 'active|now')
  assert.deepEqual(recall.search({ query: 'zuluq', log: false }).hits.map((h) => h.id), ['live'])
  done()
})

test('F3：淘汰按 LRU —— 刚用过的变体留下、最久未用的被丢（只丢缓存，不丢正确性）', () => {
  const { store, recall, done } = fixture({ units: [{ id: 'live', content: 'zuluq 现役' }], config: { coldStartUnits: 0 } })
  const cap = CORPUS_VARIANT_CAP
  const touched = recall.corpusFor({ asOf: T0 })
  const untouched = recall.corpusFor({ asOf: T0 + 1 })
  // 填到正好 cap 条（含默认变体）→ 还不该有任何淘汰
  for (let i = 2; i <= cap - 2; i += 1) recall.corpusFor({ asOf: T0 + i })
  assert.equal(recall.corpora.size, cap, '填满到 cap 条时不该提前淘汰')
  // 碰一下 touched：把它挪到队尾（= 最近使用）
  assert.equal(recall.corpusFor({ asOf: T0 }), touched, '同一变体必须复用缓存')
  // 再插一条 → 挤掉队首那几个（队首是 untouched，因为 touched 刚被挪到队尾）
  recall.corpusFor({ asOf: T0 + 999 })
  assert.equal(recall.corpora.size, cap)
  assert.equal(recall.corpusFor({ asOf: T0 }), touched, '最近用过的变体不许被淘汰')
  assert.notEqual(recall.corpusFor({ asOf: T0 + 1 }), untouched, '最久未用的变体应被淘汰后重建（正确性不受影响）')
  // 淘汰的只是缓存条目：重建出来的变体语义正确
  assert.deepEqual(recall.search({ query: 'zuluq', asOf: T0 + 1, log: false }).hits.map((h) => h.id), ['live'])
  assert.equal(recall.corpusFor({}), recall.corpus, '默认变体永远在缓存里')
  done()
})

// ──────────────── F6：follow_supersede 必须能独立生效（评审 P3）───────────────

test('F6：follow_supersede 单独为 true 就换到后继（不再依赖 include_expired）', () => {
  const { db, store, recall, done } = fixture({ config: { coldStartUnits: 0, channels: { graph: { enabled: false } } } })
  // 查询词只出现在**被取代**的那条正文里 —— 默认语料（active-only）根本看不到它，
  // 于是"单独开 follow 能否给出后继"就是这条修复的唯一判据（旧实现两边都是空集）。
  seed(store, { id: 'v1', content: 'wugua 旧结论：先做 A 方案' })
  seed(store, { id: 'v2', content: '最新结论：先做 C 方案' })
  seed(store, { id: 'arch', content: 'wugua 已归档的旧笔记' })
  db.prepare("UPDATE units SET status = 'superseded', superseded_by = 'v2' WHERE id = 'v1'").run()
  db.prepare("UPDATE units SET status = 'archived' WHERE id = 'arch'").run()

  const plain = recall.search({ query: 'wugua', log: false })
  assert.equal(plain.hits.length, 0, '默认语料 active-only：被取代/归档的条目都不该出现')

  const followed = recall.search({ query: 'wugua', followSupersede: true, log: false })
  const ids = followed.hits.map((h) => h.id)
  assert.deepEqual(ids, ['v2'], `单独开 follow 必须经旧条目找到 active 后继，实际 ${JSON.stringify(ids)}`)
  const v2 = followed.hits[0]
  assert.equal(v2.supersededFrom, 'v1', '要标注是从哪条改过来的')
  assert.match(v2.content, /C 方案/, '返回的必须是后继的正文')
  assert.deepEqual(ids.includes('v1'), false, '被取代的条目不许再以原文露面')
  assert.deepEqual(ids.includes('arch'), false, '内部扩语料不许把 archived 条目漏出来（include_expired=false 的承诺）')
  assert.deepEqual(followed.hits.map((h) => h.rank), [1], '过滤后 rank 必须从 1 连续')

  // 显式 include_expired=true + follow：老语义不变 —— 过期条目按调用方要求返回
  const both = recall.search({ query: 'wugua', includeExpired: true, followSupersede: true, log: false })
  assert.ok(both.hits.some((h) => h.id === 'arch'), 'expired=true 时调用方明确要看过期条目，必须返回')
  assert.ok(both.hits.some((h) => h.id === 'v2'), '后继同样要在榜上')
  done()
})

test('F6：mem_search 的参数描述必须写明 follow_supersede 可单独生效', () => {
  const { store, recall, done } = fixture({ units: [{ id: 'live', content: 'zuluq 现役' }], config: { coldStartUnits: 0 } })
  const memSearch = toolOf(store, recall, 'mem_search')
  const desc = String(memSearch.parameters.properties.follow_supersede.description)
  assert.match(desc, /include_expired is NOT required|works on its own/i, `描述要写明不依赖 include_expired，实际：${desc}`)
  assert.match(desc, /supersedeDangling/, '与 include_expired=true 的组合语义也要写清')
  done()
})
