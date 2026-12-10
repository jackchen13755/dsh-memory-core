/**
 * T4：写入路径的内容摘要指纹（审计链的一半）。
 *
 * 断言两件事：
 *   ① 指纹只含 `{chars, sha}`，正文**不**被复制进任何落盘字段；
 *   ② 指纹会随 `units.meta` 快照进 `unit_history.meta`（编辑后每个历史版本都带自己那一版的指纹）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { sha1 } from '../../lib/paths.js'
import { Recall } from '../../lib/recall.js'
import { Store } from '../../lib/store.js'
import { approveSuggestion, contentDigest, writeMemory } from '../../lib/writer.js'

function fixture() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-fp-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  return { db, store, recall: new Recall(store) }
}

const BODY = '订单查询走 cache：先查 L1，再查 Redis，最后回源；命中率 92%。'

test('T4 直写的条目带上内容指纹（chars + sha），指纹里不含正文', () => {
  const { db, store, recall } = fixture()
  const res = writeMemory({ store, recall, cwd: null, input: { content: BODY, track: 'project', kind: 'progress' } })
  assert.equal(res.status, 'written')
  const meta = JSON.parse(store.getUnit(res.id).meta)
  assert.deepEqual(Object.keys(meta.fp).sort(), ['chars', 'sha'])
  assert.equal(meta.fp.chars, BODY.length)
  assert.equal(meta.fp.sha, sha1(BODY))
  assert.ok(!JSON.stringify(meta.fp).includes('订单查询'), '指纹字段不得包含正文片段')
  assert.equal(contentDigest(BODY).sha, sha1(BODY))
  closeDb(db)
})

test('T4 编辑后：unit_history.meta 带旧版本的指纹，正文仍不进指纹', () => {
  const { db, store, recall } = fixture()
  const res = writeMemory({ store, recall, cwd: null, input: { content: BODY, track: 'project', kind: 'progress' } })
  const next = '改过的正文：订单查询改走本地 LRU。'
  assert.equal(store.updateUnit(res.id, { content: next }).ok, true)

  const hist = db.prepare('SELECT * FROM unit_history WHERE id = ?').get(res.id)
  assert.ok(hist, '编辑必须留下版本历史')
  const histMeta = JSON.parse(hist.meta)
  assert.deepEqual(Object.keys(histMeta.fp).sort(), ['chars', 'sha'])
  assert.equal(histMeta.fp.sha, sha1(BODY), '历史行的指纹必须指向它那一版（旧正文）')
  assert.equal(histMeta.fp.chars, BODY.length)
  assert.ok(!JSON.stringify(histMeta.fp).includes('订单查询'), '历史指纹不得包含正文片段')
  assert.equal('content' in histMeta.fp, false, '指纹里不得出现 content 字段')

  /**
   * 当前行的 `meta.fp` 是**写入时刻**的快照：编辑走 `Store.updateUnit`（`lib/store.js:167`），
   * 它只维护 `content` / `content_hash`，不重算 meta —— 该函数不在本任务作用域，故不在这里改。
   * 于是契约是：**历史行的 meta.fp = 那一版正文**，当前正文的哈希由 `units.content_hash` 承载
   * （updateUnit 会同步它）。这条断言把该分工钉住，避免后来人以为 meta.fp 会跟着编辑漂移。
   */
  const after = store.getUnit(res.id)
  assert.equal(JSON.parse(after.meta).fp.sha, sha1(BODY), 'meta.fp 记录写入时刻的指纹')
  assert.equal(after.content_hash, sha1(next), '当前正文的哈希由 content_hash 承载')
  closeDb(db)
})

test('T4 采纳路径：指纹按最终采纳的正文重算（采纳时允许改文案）', () => {
  const { db, store, recall } = fixture()
  const queued = writeMemory({ store, recall, cwd: null, input: { content: '待确认的回答风格：先结论后理由。', track: 'memory', kind: 'preference' } })
  assert.equal(queued.status, 'queued')

  const finalText = '待确认的回答风格：先一句话结论，再三条理由。'
  const approved = approveSuggestion({ store, id: queued.id, overrides: { content: finalText } })
  assert.equal(approved.ok, true)
  const meta = JSON.parse(store.getUnit(approved.id).meta)
  assert.equal(meta.fp.sha, sha1(finalText), '不能沿用入队时那条正文的指纹')
  assert.equal(meta.fp.chars, finalText.length)
  closeDb(db)
})

test('T4 落盘扫描：指纹之外没有任何新字段装正文', () => {
  const { db, store, recall } = fixture()
  const res = writeMemory({ store, recall, cwd: null, input: { content: BODY, track: 'project', kind: 'progress' } })
  // 逐列检查 units 行：新加的只有 meta.fp，且 fp 里没有正文
  const row = store.getUnit(res.id)
  for (const [column, value] of Object.entries(row)) {
    if (column === 'content') continue // 正文本来就要存（这是它唯一的落点）
    assert.ok(!String(value ?? '').includes('订单查询'), `列 ${column} 不应出现正文片段`)
  }
  const meta = JSON.parse(row.meta)
  assert.deepEqual(Object.keys(meta).sort(), ['alias', 'ent', 'fp', 'source', 'summary', 'tags'], 'meta 只多出 fp 一个键')
  closeDb(db)
})
