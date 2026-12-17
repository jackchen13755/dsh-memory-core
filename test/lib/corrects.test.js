/**
 * P0 corrects：写侧校验 / 落列 / 边物化 / review dirty / decay 保护 / 读侧提示 / 清除。
 * 一律临时库。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { decay } from '../../lib/evolution.js'
import { extractItemToInput } from '../../lib/index.js'
import { parseExtraction } from '../../lib/extract.js'
import { Recall } from '../../lib/recall.js'
import { Store } from '../../lib/store.js'
import { buildTools } from '../../lib/tools.js'
import { archiveUnit } from '../../lib/unit-lifecycle.js'
import { approveSuggestion, validateCorrects, writeMemory } from '../../lib/writer.js'

function fixture() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-corrects-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const recall = new Recall(store)
  const runtime = {
    writer: {
      writeMemory: (a) => writeMemory({ store, recall, ...a }),
      approveSuggestion: (a) => approveSuggestion({ store, ...a }),
    },
  }
  const tools = buildTools({ store, recall, host: {}, config: {}, runtime })
  return {
    db,
    store,
    recall,
    tools,
    cwd: null,
    search: tools.find((t) => t.name === 'mem_search'),
    get: tools.find((t) => t.name === 'mem_get'),
    update: tools.find((t) => t.name === 'mem_update'),
    write: tools.find((t) => t.name === 'mem_write'),
    exec: { agent: { session: { id: 's-corr', header: { cwd: null } } } },
  }
}

const correctsEdge = (store, fromId) =>
  store.db.prepare("SELECT to_id FROM edges WHERE from_id = ? AND kind = 'corrects'").all(fromId).map((r) => r.to_id)
const dirtyRow = (store, id) => store.db.prepare('SELECT dirty_at, dirty_reason FROM review_state WHERE unit_id = ?').get(id)

test('writeMemory 合法 corrects：落 units.corrects_id + 物化 corrects 边 + 目标 review dirty', () => {
  const { db, store, recall } = fixture()
  const old = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '旧结论：部署脚本用 ruby-deploy。', origin: 'tool' })
  const res = writeMemory({
    store,
    recall,
    cwd: null,
    force: true,
    input: { content: '新结论：部署脚本改用 rust-deploy。', track: 'memory', kind: 'fact', corrects: old.id, notWhen: '仅适用于 Node 20 以下' },
  })
  assert.equal(res.status, 'written')
  const row = store.getUnit(res.id)
  assert.equal(row.corrects_id, old.id)
  assert.equal(row.not_when, '仅适用于 Node 20 以下')
  assert.deepEqual(correctsEdge(store, res.id), [old.id], 'from=新条 → to=被更正旧条')
  const edge = store.db.prepare("SELECT weight FROM edges WHERE from_id = ? AND to_id = ? AND kind = 'corrects'").get(res.id, old.id)
  assert.equal(edge.weight, 1)
  const dirty = dirtyRow(store, old.id)
  assert.ok(dirty?.dirty_at > 0, '被更正的目标要标 review dirty')
  assert.equal(dirty.dirty_reason, 'corrects')
  closeDb(db)
})

test('decay 保护：被 active corrects 指向的目标只衰减 importance、不归档；源条归档后恢复归档', () => {
  const { db, store, recall } = fixture()
  const now = Date.now()
  const old = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '旧结论：缓存用 redis 集群。', origin: 'tool' })
  const res = writeMemory({
    store,
    recall,
    cwd: null,
    force: true,
    input: { content: '新结论：缓存改用本机内存缓存。', track: 'memory', kind: 'fact', corrects: old.id },
  })
  assert.equal(res.status, 'written')
  const ancient = now - 100 * 86400000
  store.db.prepare('UPDATE units SET created_at = ?, updated_at = ?, importance = ? WHERE id = ?').run(ancient, ancient, 0.5, old.id)
  const first = decay({ store, config: { decayHalfLifeDays: 1, decayGraceDays: 0, archiveBelow: 0.15, injectedCountsAsAccess: false }, now })
  assert.equal(first.ok, true)
  assert.equal(first.correctsProtected, 1)
  const afterFirst = store.getUnit(old.id)
  assert.equal(afterFirst.status, 'active', '被更正的目标不得被 decay 自动归档')
  assert.ok(Number(afterFirst.importance) < 0.15, 'importance 仍照常衰减')
  assert.equal(first.archived, 0)

  // 源条归档后，目标不再受保护 → 正常归档
  const arch = archiveUnit({ store, id: res.id, reason: 'manual', source: 'user' })
  assert.equal(arch.ok, true)
  const second = decay({ store, config: { decayHalfLifeDays: 1, decayGraceDays: 0, archiveBelow: 0.15, injectedCountsAsAccess: false }, now })
  assert.equal(second.ok, true)
  assert.equal(second.correctsProtected, 0)
  assert.equal(store.getUnit(old.id).status, 'archived')
  closeDb(db)
})

test('validateCorrects 边界：不存在/非 active/自指/环/超长/非字符串/空串', () => {
  const { db, store } = fixture()
  const a = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '甲的结论内容。' })
  const b = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '乙的结论内容。', correctsId: a.id })
  const archived = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '归档条目内容。', status: 'archived' })
  const superseded = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '被取代条目内容。', status: 'superseded' })
  const longId = 'z'.repeat(128)
  store.insertUnit({ id: longId, track: 'memory', scope: 'global', kind: 'fact', content: '128 字符 id 的条目。' })

  assert.deepEqual(validateCorrects(store, { fromId: 'x', targetId: '' }), { ok: true, value: null })
  assert.deepEqual(validateCorrects(store, { fromId: 'x', targetId: null }), { ok: true, value: null })
  assert.deepEqual(validateCorrects(store, { fromId: 'x', targetId: undefined }), { ok: true, value: null })
  assert.equal(validateCorrects(store, { fromId: 'x', targetId: 'deadbeef' }).ok, false, '不存在')
  assert.equal(validateCorrects(store, { fromId: 'x', targetId: archived.id }).ok, false, 'archived')
  assert.equal(validateCorrects(store, { fromId: 'x', targetId: superseded.id }).ok, false, 'superseded')
  assert.equal(validateCorrects(store, { fromId: a.id, targetId: a.id }).ok, false, '自指')
  assert.equal(validateCorrects(store, { fromId: a.id, targetId: b.id }).ok, false, '环：A→B 已有 B→A')
  assert.equal(validateCorrects(store, { fromId: 'x', targetId: 'a'.repeat(129) }).ok, false, '超 128')
  assert.equal(validateCorrects(store, { fromId: 'x', targetId: longId }).ok, true, '128 合法')
  assert.equal(validateCorrects(store, { fromId: 'x', targetId: 123 }).ok, false, '非字符串')
  assert.equal(validateCorrects(store, { fromId: 'x', targetId: { id: a.id } }).ok, false, '对象')
  assert.equal(validateCorrects(store, { fromId: 'x', targetId: 'bad id!' }).ok, false, '非法字符')
  // 合法链：新条 C 更正 B（B 更正 A）不成环
  assert.equal(validateCorrects(store, { fromId: 'newbie', targetId: b.id }).ok, true)
  closeDb(db)
})

test('writeMemory 拒绝非法 corrects：不存在 / 已归档 / 自指（更新路径）/ 超长，均不落库', () => {
  const { db, store, recall } = fixture()
  const archived = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '已归档的旧结论。', status: 'archived' })
  const bads = [
    { content: '新结论一：合法正文内容。', corrects: 'deadbeef' },
    { content: '新结论二：合法正文内容。', corrects: archived.id },
    { content: '新结论三：合法正文内容。', corrects: 'a'.repeat(129) },
    { content: '新结论四：合法正文内容。', corrects: 12345 },
  ]
  for (const input of bads) {
    const res = writeMemory({ store, recall, cwd: null, force: true, input: { ...input, track: 'memory', kind: 'fact' } })
    assert.equal(res.status, 'rejected', `${JSON.stringify(input.corrects)} 应被拒绝`)
  }
  assert.equal(store.counts().units, 1, '只有那条已归档条目')
  closeDb(db)
})

test('approveSuggestion：目标后来被归档 → 拒绝且建议保持 pending；合法 → 落列+边+dirty', () => {
  const { db, store, recall } = fixture()
  const target = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '待更正的旧结论内容。', origin: 'tool' })
  const q1 = writeMemory({ store, recall, cwd: null, input: { content: '候选新结论：规则条目等待确认。', track: 'memory', kind: 'rule' } })
  assert.equal(q1.status, 'queued')
  archiveUnit({ store, id: target.id, reason: 'manual', source: 'user' })
  const rejected = approveSuggestion({ store, id: q1.id, overrides: { corrects: target.id } })
  assert.equal(rejected.ok, false)
  assert.match(rejected.message, /不是有效记忆|不存在/)
  assert.equal(store.db.prepare('SELECT status FROM suggestions WHERE id = ?').get(q1.id).status, 'pending', '失败必须保持 pending')

  const activeTarget = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '另一条 active 旧结论。', origin: 'tool' })
  const q2 = writeMemory({ store, recall, cwd: null, input: { content: '候选新结论二：规则条目等待确认。', track: 'memory', kind: 'rule' } })
  const ok = approveSuggestion({ store, id: q2.id, overrides: { corrects: activeTarget.id, notWhen: '仅用于旧格式' } })
  assert.equal(ok.ok, true)
  const row = store.getUnit(ok.id)
  assert.equal(row.corrects_id, activeTarget.id)
  assert.equal(row.not_when, '仅用于旧格式')
  assert.deepEqual(correctsEdge(store, ok.id), [activeTarget.id])
  assert.equal(dirtyRow(store, activeTarget.id).dirty_reason, 'corrects')
  assert.equal(store.db.prepare('SELECT status FROM suggestions WHERE id = ?').get(q2.id).status, 'approved')
  closeDb(db)
})

test('extract：parseExtraction 接受合法 corrects，非法置 null 不丢条；extractItemToInput→writeMemory 落库', () => {
  const parsed = parseExtraction(
    JSON.stringify({
      items: [
        { content: '明确更正旧结论的新条目内容。', track: 'memory', kind: 'fact', corrects: 'ab12CD34_-', confidence: 0.9 },
        { content: '带非法 corrects 的条目仍然保留。', track: 'memory', kind: 'fact', corrects: 'bad id!' },
        { content: '带超长 corrects 的条目仍然保留。', track: 'memory', kind: 'fact', corrects: 'a'.repeat(129) },
        { content: '带非字符串 corrects 的条目仍然保留。', track: 'memory', kind: 'fact', corrects: 42 },
      ],
    }),
  )
  assert.equal(parsed.ok, true)
  assert.equal(parsed.items.length, 4)
  assert.equal(parsed.items[0].corrects, 'ab12CD34_-')
  assert.equal(parsed.items[1].corrects, null)
  assert.equal(parsed.items[2].corrects, null)
  assert.equal(parsed.items[3].corrects, null)
  assert.equal(parsed.items[0].notWhen, null, '缺省 notWhen 归一为 null')

  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-corr-extract-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const recall = new Recall(store)
  const old = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '旧的抽取结论内容。', origin: 'tool' })
  const item = { ...parsed.items[0], corrects: old.id }
  const input = extractItemToInput(item, { sessionId: 's-extr', reason: 'idle' })
  const queued = writeMemory({ store, recall, cwd: null, input, origin: 'extract:s-extr', queueOnly: true })
  assert.equal(queued.status, 'queued')
  const payload = JSON.parse(store.db.prepare('SELECT payload FROM suggestions WHERE id = ?').get(queued.id).payload)
  assert.equal(payload.correctsId, old.id)
  const approved = approveSuggestion({ store, id: queued.id })
  assert.equal(approved.ok, true)
  assert.equal(store.getUnit(approved.id).corrects_id, old.id)
  assert.deepEqual(correctsEdge(store, approved.id), [old.id])
  closeDb(db)
})

test('mem_write / mem_update 支持 corrects 并能在清除时删列与 corrects 边', async () => {
  const { db, store, write, update, exec } = fixture()
  const old1 = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '第一条旧结论。', origin: 'tool' })
  const old2 = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '第二条旧结论。', origin: 'tool' })

  const created = await write.execute({ content: '通过工具写入的更正条目正文。', track: 'memory', kind: 'fact', direct: true, corrects: old1.id, notWhen: '仅当旧版本' }, exec)
  assert.equal(created.status, 'written')
  assert.equal(store.getUnit(created.id).corrects_id, old1.id)
  assert.equal(store.getUnit(created.id).not_when, '仅当旧版本')
  assert.deepEqual(correctsEdge(store, created.id), [old1.id])

  const retarget = await update.execute({ id: created.id, corrects: old2.id }, exec)
  assert.equal(retarget.ok, true)
  assert.equal(store.getUnit(created.id).corrects_id, old2.id)
  assert.deepEqual(correctsEdge(store, created.id), [old2.id], '改指只保留一条 corrects 边')

  const cleared = await update.execute({ id: created.id, corrects: null }, exec)
  assert.equal(cleared.ok, true)
  assert.equal(store.getUnit(created.id).corrects_id, null, 'null 清除')
  assert.deepEqual(correctsEdge(store, created.id), [], '清除时同步删 corrects 边')

  // 重新设置后，用空串清除
  await update.execute({ id: created.id, corrects: old1.id }, exec)
  assert.deepEqual(correctsEdge(store, created.id), [old1.id])
  const clearedEmpty = await update.execute({ id: created.id, corrects: '' }, exec)
  assert.equal(clearedEmpty.ok, true)
  assert.equal(store.getUnit(created.id).corrects_id, null)
  assert.deepEqual(correctsEdge(store, created.id), [])

  // 自指 / 不存在 / 归档目标 在 update 路径同样拒绝
  const self = await update.execute({ id: created.id, corrects: created.id }, exec)
  assert.equal(self.ok, false)
  const missing = await update.execute({ id: created.id, corrects: 'deadbeef' }, exec)
  assert.equal(missing.ok, false)
  archiveUnit({ store, id: old2.id, reason: 'manual', source: 'user' })
  const archivedTarget = await update.execute({ id: created.id, corrects: old2.id }, exec)
  assert.equal(archivedTarget.ok, false)
  assert.equal(store.getUnit(created.id).corrects_id, null, '被拒更新不改列')
  closeDb(db)
})

test('读侧提示：mem_search / mem_get 展示直接更正关系（链式只显示直接关系，active 才显示）', async () => {
  const { db, store, search, get, exec } = fixture()
  const b = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '橙子部署链路使用 kumquat-rollback 脚本，旧版本入口已废弃。', origin: 'tool' })
  const a = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '橙子部署链路改用 mangosteen-rollback 脚本，旧版本入口已废弃。', origin: 'tool', correctsId: b.id })
  const c = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '橙子部署链路最终改用 durian-rollback 脚本。', origin: 'tool', correctsId: a.id })

  const hitB = await search.execute({ query: 'kumquat-rollback', scope: 'all' }, exec)
  const bHit = hitB.hits.find((h) => h.id === b.id)
  assert.ok(bHit, '应命中旧条')
  assert.deepEqual(bHit.correctedBy.map((x) => x.id), [a.id], '只显示直接更正者，不跨链到 C')
  assert.ok(hitB.text.includes(`⚠ 已被 [mem:${a.id}] 更正`), `卡片应提示已被更正：\n${hitB.text}`)
  assert.ok(hitB.text.includes(a.id))
  assert.ok(bHit.correctedBy[0].snippet.length <= 60)

  const hitA = await search.execute({ query: 'mangosteen-rollback', scope: 'all' }, exec)
  const aHit = hitA.hits.find((h) => h.id === a.id)
  assert.equal(aHit.correctsFrom, b.id)
  assert.ok(hitA.text.includes(`↳ 更正了 [mem:${b.id}]`), `卡片应提示更正了谁：\n${hitA.text}`)

  const getB = await get.execute({ id: b.id }, exec)
  assert.ok(getB.text.includes(`⚠ 已被 [mem:${a.id}] 更正`))
  assert.deepEqual(getB.correctedBy.map((x) => x.id), [a.id])
  assert.ok(getB.entries[0].correctedBy.some((x) => x.id === a.id))

  const getA = await get.execute({ id: a.id }, exec)
  assert.ok(getA.text.includes(`↳ 更正了 [mem:${b.id}]`))
  assert.ok(getA.text.includes(`⚠ 已被 [mem:${c.id}] 更正`))
  assert.deepEqual(getA.corrects.map((x) => x.id), [b.id])
  assert.equal(getA.entries[0].corrects, b.id)

  const getC = await get.execute({ id: c.id }, exec)
  assert.equal(getC.entries[0].corrects, a.id)
  assert.ok(!getC.text.includes(`[mem:${b.id}]`), '链式只显示直接关系，不显示 B')

  // 更正者被归档后，被更正条不再显示它（correctedBy 只看 active）
  archiveUnit({ store, id: a.id, reason: 'manual', source: 'user' })
  const getBAfter = await get.execute({ id: b.id }, exec)
  assert.deepEqual(getBAfter.correctedBy, [])
  closeDb(db)
})
