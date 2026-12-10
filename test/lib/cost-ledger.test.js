/**
 * token 成本账本（T3）：记录/汇总的边界 + 抽取调用点的真实记账（lib/extract.js）。
 *
 * 注意：`lib/tokens.js` 是 FTS 分词器，与本文件的"账本"无关 —— 这里测的是 `lib/cost-ledger.js`。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { COST_LEDGER_CAP, COST_LEDGER_KEY, readLedger, recordCost, summary } from '../../lib/cost-ledger.js'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { buildExtractRequest, extractSession } from '../../lib/extract.js'
import { Store } from '../../lib/store.js'

function fixture() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-cost-')), 'mem.db'))
  migrate(db)
  return { db, store: new Store(db) }
}

test('T3 空账：summary 全零、不抛错（还没记过账不是错误状态）', () => {
  const { db, store } = fixture()
  const s = summary(store)
  assert.equal(s.runs, 0)
  assert.equal(s.input_chars, 0)
  assert.equal(s.output_tokens, 0)
  assert.equal(s.reasoning_tokens, 0)
  assert.deepEqual(s.byLayer, {})
  assert.deepEqual(s.unknown, { output_tokens: 0, reasoning_tokens: 0, input_chars: 0 })
  assert.equal(s.first_at, null)
  assert.equal(s.last_at, null)
  closeDb(db)
})

test('T3 首次记账建结构：meta KV 里出现账本，行字段与约定一致', () => {
  const { db, store } = fixture()
  const res = recordCost(store, { provider: 'deepseek', model: 'flash', layer: 'extract', input_chars: 1234, output_tokens: 56, reasoning_tokens: 7 })
  assert.equal(res.ok, true)
  assert.equal(res.runs, 1)
  assert.ok(store.getMeta(COST_LEDGER_KEY), '账本必须落在 meta 键上（不新增表）')
  const rows = readLedger(store)
  assert.equal(rows.length, 1)
  assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'input_chars', 'layer', 'model', 'output_tokens', 'provider', 'reasoning_tokens'])
  assert.equal(rows[0].provider, 'deepseek')
  assert.equal(rows[0].model, 'flash')
  assert.equal(rows[0].layer, 'extract')
  assert.equal(rows[0].input_chars, 1234)

  const s = summary(store)
  assert.equal(s.runs, 1)
  assert.equal(s.output_tokens, 56)
  assert.equal(s.reasoning_tokens, 7)
  assert.equal(s.byLayer.extract.runs, 1)
  closeDb(db)
})

test('T3 字段缺失不崩：取不到的写 null（不写 0），summary 分开计数 unknown', () => {
  const { db, store } = fixture()
  recordCost(store, {})
  recordCost(store, { at: 'not-a-number', provider: '', model: null, layer: '   ', input_chars: Number.NaN, output_tokens: -3, reasoning_tokens: undefined })
  const rows = readLedger(store)
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(row.provider, null)
    assert.equal(row.model, null)
    assert.equal(row.input_chars, null)
    assert.equal(row.output_tokens, null)
    assert.equal(row.reasoning_tokens, null)
    assert.ok(Number.isFinite(row.at), '坏的 at 必须回落成当前时间，不能留下 NaN')
    assert.equal(row.layer, 'unknown', '空 layer 归 unknown，避免 byLayer 里出现空键')
  }
  const s = summary(store)
  assert.equal(s.runs, 2)
  assert.deepEqual(s.unknown, { output_tokens: 2, reasoning_tokens: 2, input_chars: 2 })
  assert.equal(s.output_tokens, 0, '全部缺失时总额是 0，但 unknown 说明了"这是没拿到"')
  closeDb(db)
})

test('T3 since 过滤：只算窗口内的行；非法 since 视同不限时间', () => {
  const { db, store } = fixture()
  recordCost(store, { at: 1000, layer: 'extract', output_tokens: 1 })
  recordCost(store, { at: 2000, layer: 'extract', output_tokens: 2 })
  recordCost(store, { at: 3000, layer: 'abstract', output_tokens: 4 })

  const windowed = summary(store, { since: 2000 })
  assert.equal(windowed.runs, 2)
  assert.equal(windowed.output_tokens, 6)
  assert.equal(windowed.since, 2000)

  assert.equal(summary(store, { since: new Date(5000) }).runs, 0)
  assert.equal(summary(store, { since: 'nonsense' }).runs, 3, '不可解析的 since 不应把账算空')
  assert.equal(summary(store, { since: '1970-01-01T00:00:02Z' }).runs, 2, 'ISO 字符串也要能过滤')
  assert.equal(summary(store, { layer: 'abstract' }).runs, 1, 'layer 维度过滤')
  closeDb(db)
})

test('T3 账本有上限：超出丢最旧，坏 JSON 不崩', () => {
  const { db, store } = fixture()
  for (let i = 0; i < COST_LEDGER_CAP + 5; i += 1) recordCost(store, { at: 1 + i, input_chars: i })
  const rows = readLedger(store)
  assert.equal(rows.length, COST_LEDGER_CAP)
  assert.equal(rows[0].input_chars, 5, '最早 5 条应被挤掉')

  store.setMeta(COST_LEDGER_KEY, '{broken')
  assert.deepEqual(readLedger(store), [])
  assert.equal(summary(store).runs, 0)
  assert.equal(recordCost(store, { input_chars: 9 }).ok, true, '坏账本应被重置而不是永久失效')
  assert.equal(summary(store).runs, 1)
  closeDb(db)
})

// --- 抽取调用点（lib/extract.js）真的记账 ---------------------------------

function fakeLlm(records) {
  return {
    stream: () =>
      (async function* () {
        for (const record of records) yield record
      })(),
  }
}

test('T3 抽取成功：provider/model/layer/input_chars 都记账，usage 能取到就记 token', async () => {
  const { db, store } = fixture()
  const transcript = '用户：把这条记下来。\n助手：好的。'
  const llm = fakeLlm([
    { type: 'text-delta', text: '{"items":[]}' },
    { type: 'finish', usage: { outputTokens: 42, reasoningTokens: 7 } },
  ])
  const res = await extractSession({ store, transcript, llm, route: { provider: 'fake', model: 'fake-1' } })
  assert.equal(res.ok, true)

  const rows = readLedger(store)
  assert.equal(rows.length, 1, '一次抽取调用应记一笔')
  const expectedChars = buildExtractRequest({ transcript }).system.length + buildExtractRequest({ transcript }).messages[0].content[0].text.length
  assert.equal(rows[0].provider, 'fake')
  assert.equal(rows[0].model, 'fake-1')
  assert.equal(rows[0].layer, 'extract')
  assert.equal(rows[0].input_chars, expectedChars, 'input_chars 必须是真正发出的字符数')
  assert.equal(rows[0].output_tokens, 42)
  assert.equal(rows[0].reasoning_tokens, 7)
  closeDb(db)
})

test('T3 抽取失败也记账：失败的调用同样烧 token，token 数取不到写 null', async () => {
  const { db, store } = fixture()
  const llm = {
    stream: () => {
      throw new Error('gateway down')
    },
  }
  const res = await extractSession({ store, transcript: '用户：测试失败路径。', llm, route: { provider: 'fake', model: 'fake-2' } })
  assert.equal(res.ok, false)
  const rows = readLedger(store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].model, 'fake-2')
  assert.equal(rows[0].output_tokens, null)
  assert.equal(rows[0].reasoning_tokens, null)
  assert.ok(rows[0].input_chars > 0)
  assert.equal(summary(store).unknown.output_tokens, 1)
  closeDb(db)
})

test('T3 没有模型路由时不记账（没有调用就没有成本）', async () => {
  const { db, store } = fixture()
  const res = await extractSession({ store, transcript: 'x', llm: null, route: null })
  assert.equal(res.ok, false)
  assert.equal(readLedger(store).length, 0)
  closeDb(db)
})

// ─────────────── F4：档位重试会发两次 llm.stream，成本账必须记两次 ───────────────

test('F4：档位重试两次请求 → 成本账两行，第一次的 tokens 不被覆盖掉', async () => {
  const { db, store } = fixture()
  let calls = 0
  const llm = {
    stream(options) {
      calls += 1
      return (async function* () {
        if (options.reasoningEffort) {
          // 第一次：网关已经计费（回 usage），但该档位下**正文为空** → 触发退回默认档位重试
          yield { type: 'usage', usage: { outputTokens: 7, reasoningTokens: 3 } }
          yield { type: 'finish' }
          return
        }
        yield { type: 'text-delta', text: '{"items":[]}' }
        yield { type: 'finish', usage: { outputTokens: 11 } }
      })()
    },
  }
  const res = await extractSession({ store, transcript: '用户：记一下。\n助手：好。', llm, route: { provider: 'fake', model: 'retry' } })
  assert.equal(res.ok, true)
  assert.equal(calls, 2, '这条用例的前提就是重试路径真的发了两次请求')

  const rows = readLedger(store)
  assert.equal(rows.length, 2, `一次真实 LLM 调用一行：两次 stream 必须两行，实际 ${rows.length}`)
  assert.deepEqual(rows.map((r) => r.output_tokens), [7, 11], '第一次的 output tokens 不许被第二次覆盖掉')
  assert.deepEqual(rows.map((r) => r.reasoning_tokens), [3, null], '取不到就是 null（不猜 0）')
  assert.ok(rows.every((r) => r.layer === 'extract' && r.model === 'retry'))
  assert.ok(rows[0].input_chars > 0 && rows[0].input_chars === rows[1].input_chars, '两次发的是同一份请求（输入按次计）')
  assert.ok(rows[0].at <= rows[1].at, '每行取该次调用自己的发出时刻')

  const sum = summary(store)
  assert.equal(sum.output_tokens, 18, '汇总必须把两次都算上（旧实现只记了最后一次 = 11）')
  assert.equal(sum.unknown.output_tokens, 0)
  assert.equal(sum.unknown.reasoning_tokens, 1, '第二次没给 reasoning → 计入 unknown，而不是记 0')
  closeDb(db)
})

test('F4：单次成功只记一行（修重试不许变成重复计数）', async () => {
  const { db, store } = fixture()
  const llm = {
    stream() {
      return (async function* () {
        yield { type: 'text-delta', text: '{"items":[]}' }
        yield { type: 'finish', usage: { outputTokens: 42 } }
      })()
    },
  }
  const res = await extractSession({ store, transcript: '用户：记一下。\n助手：好。', llm, route: { provider: 'fake', model: 'once' } })
  assert.equal(res.ok, true)
  assert.equal(readLedger(store).length, 1, '没重试就只该有一行')
  closeDb(db)
})

// ─────────── F8：「没报这个字段」不许被记成 0（账本最不该犯的错）───────────

test('F8：网关回 completion_tokens:null → 账本 output_tokens 必须是 null，且 unknown 计数 +1', async () => {
  const { db, store } = fixture()
  const llm = fakeLlm([
    { type: 'text-delta', text: '{"items":[]}' },
    // 真实形状：输入报了、输出显式没报（null）
    { type: 'finish', usage: { prompt_tokens: 900, completion_tokens: null } },
  ])
  const res = await extractSession({ store, transcript: '用户：记一下。\n助手：好。', llm, route: { provider: 'fake', model: 'nullish' } })
  assert.equal(res.ok, true)

  const rows = readLedger(store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].output_tokens, null, `「没报」不许变成 0，实际 ${JSON.stringify(rows[0].output_tokens)}`)
  assert.equal(rows[0].reasoning_tokens, null)
  const sum = summary(store)
  assert.equal(sum.output_tokens, 0, '缺值不参与求和（不是"花了 0"，是"不知道"）')
  assert.equal(sum.unknown.output_tokens, 1, '「没报」必须被 unknown 数到，否则账本静默偏低')
  assert.equal(sum.unknown.reasoning_tokens, 1)
  closeDb(db)
})

test('F8：显式报 0 仍然是 0（别把合法零值也当"没拿到"），空串/false/undefined 才是没拿到', async () => {
  const { db, store } = fixture()
  for (const [tag, usage] of [
    ['zero', { prompt_tokens: 900, completion_tokens: 0 }],
    ['empty', { prompt_tokens: 900, completion_tokens: '' }],
    ['false', { prompt_tokens: 900, completion_tokens: false }],
    ['missing', { prompt_tokens: 900 }],
  ]) {
    const llm = fakeLlm([
      { type: 'text-delta', text: '{"items":[]}' },
      { type: 'finish', usage },
    ])
    const res = await extractSession({ store, transcript: `用户：${tag}。\n助手：好。`, llm, route: { provider: 'fake', model: tag } })
    assert.equal(res.ok, true)
    const row = readLedger(store).at(-1)
    assert.equal(row.model, tag)
    if (tag === 'zero') assert.equal(row.output_tokens, 0, '网关真的报了 0 → 记 0')
    else assert.equal(row.output_tokens, null, `${tag} 应记为 null（没拿到），实际 ${JSON.stringify(row.output_tokens)}`)
  }
  const sum = summary(store)
  assert.equal(sum.output_tokens, 0, '四条里只有 zero 那条贡献 0')
  assert.equal(sum.unknown.output_tokens, 3, 'empty / false / missing 三条都算没拿到')
  closeDb(db)
})
