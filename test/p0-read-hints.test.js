/**
 * P0 读侧提示：reconcile 建的 contradicts 边 → mem_search / mem_get 双方都标 ⚠ 冲突。
 * 覆盖：摘要截断 ≤60、双向、去重、端点缺失、每条最多 3 个。临时库。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../lib/db.js'
import { reconcile } from '../lib/evolution.js'
import { Recall } from '../lib/recall.js'
import { Store } from '../lib/store.js'
import { buildTools } from '../lib/tools.js'

function fixture() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-readhints-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const recall = new Recall(store)
  const tools = buildTools({ store, recall, host: {}, config: {} })
  return {
    db,
    store,
    search: tools.find((t) => t.name === 'mem_search'),
    get: tools.find((t) => t.name === 'mem_get'),
    exec: { agent: { session: { id: 's-hints', header: { cwd: null } } } },
  }
}

test('reconcile 冲突边 → mem_search / mem_get 对双方都给出 ⚠ 冲突（摘要 ≤60 字、截断）', async () => {
  const { db, store, search, get, exec } = fixture()
  const a = store.insertUnit({
    track: 'memory',
    scope: 'global',
    kind: 'fact',
    content: '部署流水线规定：每次发布前先把构建产物同步到测试环境，等待 30 分钟后由值班同学确认健康检查全部通过，才能继续推进到生产发布阶段。',
    origin: 'tool',
  })
  const b = store.insertUnit({
    track: 'memory',
    scope: 'global',
    kind: 'fact',
    content: '部署流水线规定：每次发布前先把构建产物同步到测试环境，等待 60 分钟后由值班同学确认健康检查全部通过，才能继续推进到生产发布阶段。',
    origin: 'tool',
  })
  // 让 created_at 有明确先后，避免同毫秒平手
  const now = Date.now()
  store.db.prepare('UPDATE units SET created_at = ?, updated_at = ? WHERE id = ?').run(now - 1000, now - 1000, a.id)
  store.db.prepare('UPDATE units SET created_at = ?, updated_at = ? WHERE id = ?').run(now, now, b.id)
  const rep = reconcile({ store, config: { reconcileOverlap: 0.7 }, now: Date.now() })
  assert.equal(rep.ok, true)
  assert.ok(rep.conflicts >= 1, `reconcile 应判冲突：${JSON.stringify(rep)}`)
  const edges = store.db.prepare("SELECT from_id, to_id FROM edges WHERE kind = 'contradicts'").all()
  assert.equal(edges.length, 1)
  const conflictEdge = edges[0]
  assert.deepEqual(new Set([conflictEdge.from_id, conflictEdge.to_id]), new Set([a.id, b.id]))

  const out = await search.execute({ query: '发布前构建产物同步测试环境 值班同学确认健康检查', scope: 'all', k: 6 }, exec)
  const hitA = out.hits.find((h) => h.id === a.id)
  const hitB = out.hits.find((h) => h.id === b.id)
  assert.ok(hitA && hitB, `两个冲突条目都应命中：${out.hits.map((h) => h.id)}`)
  assert.deepEqual(hitA.conflicts.map((c) => c.id), [b.id])
  assert.deepEqual(hitB.conflicts.map((c) => c.id), [a.id])
  for (const c of [hitA.conflicts[0], hitB.conflicts[0]]) {
    assert.ok(c.snippet.length > 0 && Array.from(c.snippet).length <= 60, `冲突摘要应 ≤60 字：${c.snippet.length}`)
    assert.ok(c.snippet.endsWith('…'), '超 60 字的内容应截断加省略号')
    assert.ok(c.snippet.length < 80)
  }
  assert.ok(out.text.includes(`⚠ 冲突：[mem:${b.id}]`), `卡片应给 A 标出与 B 冲突：\n${out.text}`)
  assert.ok(out.text.includes(`⚠ 冲突：[mem:${a.id}]`), `卡片应给 B 标出与 A 冲突：\n${out.text}`)
  assert.ok(out.text.includes(hitA.conflicts[0].snippet.slice(0, 20)))

  for (const [self, other] of [[a, b], [b, a]]) {
    const got = await get.execute({ id: self.id }, exec)
    assert.ok(got.text.includes(`⚠ 冲突：[mem:${other.id}]`), `mem_get 应提示冲突：\n${got.text}`)
    assert.deepEqual(got.conflicts.map((c) => c.id), [other.id])
    assert.deepEqual(got.entries[0].conflicts.map((c) => c.id), [other.id])
    assert.ok(Array.from(got.conflicts[0].snippet).length <= 60)
  }
  closeDb(db)
})

test('双向边去重、端点缺失不报错、最多列 3 个冲突', async () => {
  const { db, store, search, get, exec } = fixture()
  const a = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '主条目内容：zephyr 配置需要保持三个副本。', origin: 'tool' })
  const b = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '冲突条目乙：zephyr 配置只需要一个副本。', origin: 'tool' })
  // 双向边同一条冲突 → 只显示一次
  store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'contradicts', 1)").run(a.id, b.id)
  store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'contradicts', 1)").run(b.id, a.id)
  let got = await get.execute({ id: a.id }, exec)
  assert.deepEqual(got.conflicts.map((c) => c.id), [b.id], '双向边去重')
  assert.equal((got.text.match(/⚠ 冲突：/g) ?? []).length, 1)

  // 端点缺失：边指向不存在的 unit → 不抛，保留 id、摘要为空
  store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'contradicts', 1)").run(a.id, 'deadbeef')
  got = await get.execute({ id: a.id }, exec)
  const dangling = got.conflicts.find((c) => c.id === 'deadbeef')
  assert.ok(dangling, `缺失端点仍应列出 id：${JSON.stringify(got.conflicts)}`)
  assert.equal(dangling.snippet, '')
  assert.ok(got.text.includes('⚠ 冲突：[mem:deadbeef]'))
  const searchOut = await search.execute({ query: 'zephyr 配置 副本', scope: 'all' }, exec)
  assert.ok(searchOut.hits.some((h) => h.id === a.id), '端点缺失不影响 mem_search')

  // 最多 3 个：再给 a 挂 4 个真实冲突端点
  const extras = []
  for (let i = 0; i < 4; i += 1) {
    const extra = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: `额外冲突条目 ${i}：zephyr 配置说明。`, origin: 'tool' })
    extras.push(extra)
    store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'contradicts', 1)").run(extra.id, a.id)
  }
  got = await get.execute({ id: a.id }, exec)
  assert.equal(got.conflicts.length, 3, '最多列 3 个冲突')
  assert.ok(got.conflicts.every((c) => c.id), '每项都有 id')
  assert.equal((got.text.match(/⚠ 冲突：/g) ?? []).length, 3, '文本同样最多 3 行')
  closeDb(db)
})
