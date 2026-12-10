/**
 * 注入侧通告的两条通道（T1 召回退化 / T2 记忆过时）—— 它们共用同一个"尾部通告"机制，
 * 所以放在同一个文件里测：outbox 的读写语义 + 注入时"只在有卡片时送出一次"的行为。
 * 同一处渲染路径上的「会话级 recall 开关」也在这里钉住（关闭时三类内容的分工见文末两个用例）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { InjectionLedger, recallDegradeNotice, renderRecallSection, renderResidentSection } from '../../lib/inject.js'
import { OBSOLETE_LAST_DRAIN_KEY, OBSOLETE_OUTBOX_KEY, drain, enqueue, readOutbox, renderNotice } from '../../lib/obsolete-notices.js'
import { Recall } from '../../lib/recall.js'
import { setSessionMode } from '../../lib/session-modes.js'
import { Store } from '../../lib/store.js'

function fixture() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-obsolete-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: 'Figma 设计稿用 figma_read_node_ws 读取，不要用浏览器工具。', meta: { ent: ['figma_read_node_ws'] } })
  store.insertUnit({ track: 'memory', scope: 'global', kind: 'rule', content: '提交前必须跑 lint；取数链路：内网走 fetch_page，公网走 web_search。' })
  return { db, store }
}

/** 可控 degraded 的 recall 桩：只实现 renderRecallSection 真正读的字段。 */
function stubRecall(degraded) {
  return {
    search: () => ({
      hits: [
        {
          id: 'aaaa1111',
          track: 'memory',
          kind: 'fact',
          snippet: '一条可被召回的记忆正文。',
          origin: 'tool',
          channels: { lexical: { rank: 1, score: 1 } },
          score: 1,
          rank: 1,
          quarantined: false,
          beta: null,
        },
      ],
      evidence: { inject: true },
      ms: 1,
      degraded,
    }),
  }
}

function renderWith({ store, recall, sessionId = 's-t', query = '随便问个问题' }) {
  const ledger = new InjectionLedger()
  ledger.noteUserMessage(sessionId, query)
  return renderRecallSection({ store, recall, ledger, sessionId, cwd: null, config: {} })
}

// --- T2：outbox 读写语义 ---------------------------------------------------

test('T2 空 outbox：读为空、drain 为空、渲染为空串（注入侧据此不加行）', () => {
  const { db, store } = fixture()
  assert.deepEqual(readOutbox(store), [])
  assert.deepEqual(drain(store, 's-empty'), { items: [], count: 0 })
  assert.equal(renderNotice([]), '')
  closeDb(db)
})

test('T2 单条 enqueue：落 meta 键（不建表），字段只有 unitId/reason/at', () => {
  const { db, store } = fixture()
  const res = enqueue(store, { unitId: 'old0001', reason: 'reconcile' })
  assert.equal(res.ok, true)
  assert.equal(res.added, true)
  assert.equal(res.total, 1)
  const items = readOutbox(store)
  assert.equal(items.length, 1)
  assert.deepEqual(Object.keys(items[0]).sort(), ['at', 'reason', 'unitId'])
  assert.equal(items[0].unitId, 'old0001')
  assert.equal(items[0].reason, 'reconcile')
  // 事实核对：outbox 落在 meta KV 上，不是新表
  assert.ok(store.getMeta(OBSOLETE_OUTBOX_KEY), 'outbox 必须落在 meta 键上')
  closeDb(db)
})

test('T2 多条：一次 drain 全取走，渲染点名全部 id；drain 第二次为空（同一条只通告一次）', () => {
  const { db, store } = fixture()
  enqueue(store, { unitId: 'old0001' })
  enqueue(store, { unitId: 'old0002', reason: 'merge' })
  const line = renderNotice(readOutbox(store))
  assert.ok(line.includes('old0001') && line.includes('old0002'))
  assert.ok(line.startsWith('以下记忆已过时'), line)

  const first = drain(store, 'sess-a')
  assert.equal(first.count, 2)
  assert.deepEqual(first.items.map((i) => i.unitId), ['old0001', 'old0002'])
  assert.equal(readOutbox(store).length, 0, 'drain 后必须清除')
  const last = JSON.parse(store.getMeta(OBSOLETE_LAST_DRAIN_KEY))
  assert.equal(last.sessionId, 'sess-a')
  assert.equal(last.count, 2)

  const second = drain(store, 'sess-b')
  assert.deepEqual(second, { items: [], count: 0 })
  closeDb(db)
})

test('T2 同一 unit 重复 enqueue 去重（未 drain 前只留一条）', () => {
  const { db, store } = fixture()
  enqueue(store, { unitId: 'dup001' })
  const again = enqueue(store, { unitId: 'dup001', reason: 'other' })
  assert.equal(again.added, false)
  assert.equal(again.duplicate, true)
  assert.equal(again.total, 1)
  assert.equal(readOutbox(store).length, 1)
  closeDb(db)
})

test('T2 边界：坏 JSON / 空 unitId / 无 store 都不崩', () => {
  const { db, store } = fixture()
  store.setMeta(OBSOLETE_OUTBOX_KEY, '{not json')
  assert.deepEqual(readOutbox(store), [])
  assert.deepEqual(enqueue(store, {}), { ok: false, added: false, duplicate: false, total: 0 })
  assert.deepEqual(enqueue(null, { unitId: 'x' }), { ok: false, added: false, duplicate: false, total: 0 })
  assert.equal(renderNotice([{ unitId: '' }, null, { unitId: 'ok' }]), '以下记忆已过时（已被更新版本取代，勿再据此作答）：ok')
  closeDb(db)
})

test('T2 通告正文只点名 unitId，超过上限折成「等 N 条」', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ unitId: `u${i}` }))
  const line = renderNotice(items)
  assert.ok(line.includes('u0') && line.includes('u4'))
  assert.ok(!line.includes('u5'), '第 6 条起应折叠')
  assert.ok(line.includes('等 7 条'), line)
})

// --- T2：注入侧渲染 -------------------------------------------------------

test('T2 注入：有卡片时通告随正文送出一次；另一个会话不再重复（设备级一次性）', () => {
  const { db, store } = fixture()
  enqueue(store, { unitId: 'old0001', reason: 'reconcile' })
  const recall = new Recall(store)
  const first = renderWith({ store, recall, sessionId: 's-t2-a', query: 'figma 设计稿怎么读' })
  assert.equal(first.injected, true, '本 fixture 该命中卡片')
  assert.ok(first.text.includes('以下记忆已过时'), first.text)
  assert.ok(first.text.includes('old0001'))
  assert.equal(readOutbox(store).length, 0, '渲染后必须 drain')

  // 另一个会话：通告已消费 → 不再出现（跨会话定义见 lib/obsolete-notices.js 头注释）
  const other = renderWith({ store, recall, sessionId: 's-t2-b', query: 'figma 设计稿怎么读' })
  assert.equal(other.injected, true)
  assert.ok(!other.text.includes('以下记忆已过时'), other.text)
  closeDb(db)
})

test('T2 注入：本轮没注入卡片时不消费通告（不污染，也不丢）', () => {
  const { db, store } = fixture()
  enqueue(store, { unitId: 'old0002' })
  const recall = new Recall(store)
  const ledger = new InjectionLedger()
  const noQuery = renderRecallSection({ store, recall, ledger, sessionId: 's-t2-c', cwd: null, config: {} })
  assert.equal(noQuery.reason, 'no-query')
  assert.equal(noQuery.text, '')
  assert.equal(readOutbox(store).length, 1, '没有卡片 = 没有载荷，通告必须留在队列里')

  // 真的注入了卡片的那一轮才送出
  ledger.noteUserMessage('s-t2-c', 'figma 设计稿怎么读')
  const hit = renderRecallSection({ store, recall, ledger, sessionId: 's-t2-c', cwd: null, config: {} })
  assert.equal(hit.injected, true)
  assert.ok(hit.text.includes('以下记忆已过时'))
  closeDb(db)
})

test('T2 注入：空 outbox 时正文不含任何通告（回归保护）', () => {
  const { db, store } = fixture()
  const recall = new Recall(store)
  const res = renderWith({ store, recall, sessionId: 's-t2-d', query: 'figma 设计稿怎么读' })
  assert.equal(res.injected, true)
  assert.ok(!res.text.includes('以下记忆已过时'))
  closeDb(db)
})

// --- T1：召回退化 ---------------------------------------------------------

test('T1 无退化时注入文本逐字不变（含冷启动也不追加一个字符）', () => {
  const { db, store } = fixture()
  const none = renderWith({ store, recall: stubRecall([]), sessionId: 's-t1-a' })
  assert.equal(none.injected, true)
  assert.ok(!none.text.includes('召回不完整'))

  const cold = renderWith({ store, recall: stubRecall(['graph:冷启动', 'temporal:冷启动']), sessionId: 's-t1-b' })
  assert.equal(cold.text, none.text, '冷启动属预期状态，注入文本必须逐字相同')
  assert.equal(cold.tokens, none.tokens)
  closeDb(db)
})

test('T1 真降级时只追加一行极短提示，且仍在 injectBudgetTokens 内', () => {
  const { db, store } = fixture()
  const none = renderWith({ store, recall: stubRecall([]), sessionId: 's-t1-c' })
  const degraded = renderWith({ store, recall: stubRecall(['lexical:超预算']), sessionId: 's-t1-d' })
  assert.equal(degraded.text, `${none.text}\n（本轮召回不完整：lexical:超预算）`, '只允许追加一行，其余逐字相同')
  assert.equal(degraded.injected, true)
  assert.ok(degraded.tokens <= 400, `通告后不得突破按轮预算：${degraded.tokens}`)
  closeDb(db)
})

test('T1 退化提示：冷启动不算，异常/超预算/语料超限才算', () => {
  assert.equal(recallDegradeNotice([]), null)
  assert.equal(recallDegradeNotice(undefined), null)
  assert.equal(recallDegradeNotice(['graph:冷启动', 'temporal:冷启动']), null)
  assert.equal(recallDegradeNotice(['lexical:超预算']), '（本轮召回不完整：lexical:超预算）')
  assert.equal(
    recallDegradeNotice(['graph:异常(boom)', '语料超过 20000 条，C2/C3 只覆盖前 N 条', 'lexical:超预算']),
    '（本轮召回不完整：graph:异常(boom)；语料超过 20000 条，C2/C3 只覆盖前 N 条；lexical:超预算）',
  )
  const many = recallDegradeNotice(['a:超预算', 'b:超预算', 'c:超预算', 'd:超预算'])
  assert.ok(many.includes('等 4 项'), many)
})

test('T1 真实 recall：小库只报冷启动 → 注入侧不挂提示', () => {
  const { db, store } = fixture()
  const recall = new Recall(store)
  const res = recall.search({ query: 'figma', k: 3, log: false })
  assert.ok(res.degraded.length > 0, '小库应触发冷启动标记（本用例的前提）')
  assert.equal(recallDegradeNotice(res.degraded), null, '冷启动不得变成注入侧噪声')

  const injected = renderWith({ store, recall, sessionId: 's-t1-e', query: 'figma 设计稿怎么读' })
  assert.equal(injected.injected, true)
  assert.ok(!injected.text.includes('召回不完整'))
  closeDb(db)
})

// --- 会话级 recall 开关（session-modes 的注入侧消费点）---------------------

test('recall 开关 off：不发卡片、不消费通告，常驻规则段逐字不变；inherit 与 on 逐字一致', () => {
  const { db, store } = fixture()
  const recall = new Recall(store)
  const residentBefore = renderResidentSection({ store, cwd: null, config: {} }).text

  // inherit（无记录）与显式 on 必须逐字一致 —— 这就是"缺省行为与改造前逐位一致"的可验形态
  const inherited = renderWith({ store, recall, sessionId: 's-mode-inherit', query: 'figma 设计稿怎么读' })
  setSessionMode(store, 's-mode-on', { recall: 'on' })
  const explicitOn = renderWith({ store, recall, sessionId: 's-mode-on', query: 'figma 设计稿怎么读' })
  assert.equal(inherited.injected, true)
  assert.equal(explicitOn.injected, true)
  assert.equal(inherited.text, explicitOn.text, 'inherit 必须与显式 on 逐字一致')

  // off：等同"本次无召回"，且通告留在 outbox（不消费）
  enqueue(store, { unitId: 'old-mode-1' })
  setSessionMode(store, 's-mode-off', { recall: 'off' })
  const off = renderWith({ store, recall, sessionId: 's-mode-off', query: 'figma 设计稿怎么读' })
  assert.equal(off.injected, false, '关闭时不得注入卡片')
  assert.equal(off.text, '', '关闭时召回段一个字符都不发')
  assert.equal(off.reason, 'session-off')
  assert.equal(readOutbox(store).length, 1, '关闭时不消费过时通告')

  // 常驻规则段与开关无关：必须逐字不变
  const residentAfter = renderResidentSection({ store, cwd: null, config: {} }).text
  assert.equal(residentAfter, residentBefore, '常驻规则段必须逐字不变')

  // 重新打开：能正常拿到卡片，且留着的通告在这轮送出（关闭没有把 seen/水位弄脏）
  setSessionMode(store, 's-mode-off', { recall: 'on' })
  const reopened = renderWith({ store, recall, sessionId: 's-mode-off', query: 'figma 设计稿怎么读' })
  assert.equal(reopened.injected, true, '重新打开后必须能拿到卡片')
  assert.ok(reopened.text.includes('以下记忆已过时'), '通告应留到重新打开的那轮')
  assert.equal(readOutbox(store).length, 0)
  closeDb(db)
})

test('recall 开关：判据只在 session-modes 里定义，inject.js 不内联档位比较', () => {
  const src = readFileSync(new URL('../../lib/inject.js', import.meta.url), 'utf8')
  assert.ok(src.includes("from './session-modes.js'"), '注入侧必须走 session-modes 的读取 API')
  assert.ok(!/\.recall\s*===\s*['"]off['"]/.test(src), '不得在 inject.js 内联 recall === "off"')
  assert.ok(!/recall\s*===\s*['"]off['"]/.test(src), '不得在 inject.js 内联档位字符串比较')
})
