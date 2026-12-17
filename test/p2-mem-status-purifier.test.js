/**
 * P2-10 mem_status 提纯仪表：字段形状 / output schema / 1 行文本有界 / 旧输出与行保持不变 / 失败降级。
 * 全部临时库。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../lib/db.js'
import { Recall } from '../lib/recall.js'
import { bumpReadCount } from '../lib/purifier-stats.js'
import { Store } from '../lib/store.js'
import { buildTools, formatPurifierLine } from '../lib/tools.js'

const DAY = 86400000

function fixture() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-purifier-status-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const recall = new Recall(store)
  const tool = buildTools({ store, recall, host: {}, config: {} }).find((t) => t.name === 'mem_status')
  return { db, store, recall, tool }
}

function assertWithinSchema(tool, out) {
  const schema = tool.output.schema
  assert.equal(schema.type, 'object')
  assert.equal(schema.additionalProperties, false)
  for (const key of schema.required ?? []) assert.ok(key in out, `缺少 required 字段 ${key}`)
  for (const key of Object.keys(out)) {
    assert.ok(key in schema.properties, `返回了未声明字段 "${key}"（additionalProperties:false）`)
  }
  assert.equal(schema.properties.purifier.type, 'object')
  assert.equal(schema.properties.purifier.additionalProperties, true)
}

test('空库：mem_status 返回 purifier 对象并通过 output schema；文本只新增 1 行「提纯：…」，旧行保持不变', async () => {
  const { db, tool } = fixture()
  const schema = tool.output.schema
  assert.ok('purifier' in schema.properties, 'output schema 必须声明 purifier')
  assert.equal(schema.properties.purifier.type, 'object')
  assert.equal(schema.properties.purifier.additionalProperties, true)

  const out = await tool.execute({}, {})
  assertWithinSchema(tool, out)
  assert.ok(out.purifier && typeof out.purifier === 'object')
  assert.equal(out.purifier.windowDays, 30)
  assert.equal(out.purifier.dormant.count, 0)
  assert.deepEqual(out.purifier.dormant.ids, [])
  assert.equal(out.purifier.debt.pendingSuggestions, 0)
  assert.equal(out.purifier.debt.pendingReview, 0)
  assert.equal(out.purifier.funnel.injected, 0)
  assert.equal(out.purifier.funnel.readAfterInject, 0)
  assert.equal(out.purifier.superseded, 0)
  assert.equal(out.purifier.conflicts, 0)

  const lines = out.text.split('\n')
  const purifierLines = lines.filter((l) => l.startsWith('提纯：'))
  assert.equal(purifierLines.length, 1, '只新增 1 行提纯文本')
  assert.equal(purifierLines[0], '提纯：零取回 0（近30天无注入） · 待确认 0（评审0/建议0，最久0天） · 注入后被读 0/0（0%） · superseded 0/冲突 0')
  // 旧行保持不变
  assert.ok(out.text.includes('记忆库：'))
  assert.ok(out.text.includes('分轨：'))
  assert.ok(out.text.includes('宿主 dsh：'))
  assert.ok(out.text.includes('能力：'))
  assert.ok(out.text.includes('备份：'))
  assert.ok(out.text.includes('提取：'))
  assert.equal(typeof out.counts.units, 'number')
  assert.equal(tool.output.render({}, out)[0].text, out.text)

  // 降级：snapshot 为空/错误时格式化仍不抛、行稳定
  const fallback = formatPurifierLine({ error: 'probe-failed' })
  assert.ok(fallback.startsWith('提纯：零取回 0'))
  assert.equal(formatPurifierLine(null), formatPurifierLine({}))
  closeDb(db)
})

test('有数据：dormant/debt/funnel/superseded/conflicts 口径与文本一行有界（dormant 最多显示 2 个 id）', async () => {
  const { db, store, tool } = fixture()
  const now = Date.now()

  // 6 条 dormant（active + access_count=0 + 窗口内无注入），按 created_at 最老在前
  const dormantIds = []
  for (let i = 0; i < 6; i += 1) {
    const created = store.insertUnit({ track: 'project', scope: 'global', kind: 'progress', content: `长期未取回条目 ${i}：dormant 样本。`, origin: 'tool' })
    const ts = now - (40 - i) * DAY
    store.db.prepare('UPDATE units SET created_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, created.id)
    dormantIds.push(created.id)
  }
  // 窗口内有注入记录 → 不算 dormant
  const injectedRecent = store.insertUnit({ track: 'project', scope: 'global', kind: 'progress', content: '窗口内被注入过的新条目。', origin: 'tool' })
  store.setMeta(`inject:count:${injectedRecent.id}`, JSON.stringify({ n: 2, at: now - 1000 }))
  // access_count > 0 → 不算 dormant
  const accessed = store.insertUnit({ track: 'project', scope: 'global', kind: 'progress', content: '被取回过一次的条目。', origin: 'tool' })
  store.db.prepare('UPDATE units SET access_count = 2 WHERE id = ?').run(accessed.id)

  // funnel：注入后按 id 读 / 注入未读 / 注入前已读
  const uInjectRead = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: 'funnel 样本甲：注入后被读。', origin: 'tool' })
  const uInjectNoRead = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: 'funnel 样本乙：只注入未读。', origin: 'tool' })
  const uReadBefore = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: 'funnel 样本丙：注入前读过。', origin: 'tool' })
  for (const id of [uInjectRead.id, uInjectNoRead.id, uReadBefore.id]) {
    store.db.prepare('UPDATE units SET access_count = 1 WHERE id = ?').run(id)
  }
  store.setMeta(`inject:count:${uInjectRead.id}`, JSON.stringify({ n: 1, at: now - 10000 }))
  bumpReadCount(store, uInjectRead.id, now - 5000)
  store.setMeta(`inject:count:${uInjectNoRead.id}`, JSON.stringify({ n: 1, at: now - 10000 }))
  bumpReadCount(store, uReadBefore.id, now - 20000)
  store.setMeta(`inject:count:${uReadBefore.id}`, JSON.stringify({ n: 1, at: now - 10000 }))
  // 窗口外的读/注入不计
  const uOld = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: 'funnel 窗口外样本。', origin: 'tool' })
  store.db.prepare('UPDATE units SET access_count = 1 WHERE id = ?').run(uOld.id)
  store.setMeta(`inject:count:${uOld.id}`, JSON.stringify({ n: 1, at: now - 40 * DAY }))
  bumpReadCount(store, uOld.id, now - 40 * DAY)

  // pending suggestions：memory 5d / memory-review 9d / memory-abstract 2d / todo 1d（skill 已批准不计）
  store.insertSuggestion({ kind: 'memory', target: 'memory', payload: { content: '待确认 memory 样本。' }, createdAt: now - 5 * DAY - 1000 })
  store.insertSuggestion({ kind: 'memory-review', target: 'memory', payload: { content: '待确认 review 样本。' }, createdAt: now - 9 * DAY - 60000 })
  store.insertSuggestion({ kind: 'memory-abstract', target: 'memory', payload: { content: '待确认 abstract 样本。' }, createdAt: now - 2 * DAY - 1000 })
  store.insertSuggestion({ kind: 'todo', target: 'work', payload: { content: '待确认 todo 样本。' }, createdAt: now - 1 * DAY - 1000 })
  const approved = store.insertSuggestion({ kind: 'skill', target: null, payload: { name: 'done-skill', description: '已批准不计' }, createdAt: now - DAY })
  store.db.prepare("UPDATE suggestions SET status = 'approved' WHERE id = ?").run(approved.id)

  // superseded 计数
  store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '被取代的旧结论条目。', status: 'superseded', origin: 'tool' })
  // conflicts：两条 active 互成冲突（重复双向边算 1 对）；悬空端点不计
  const c1 = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '冲突样本甲：端口 8080。', origin: 'tool' })
  const c2 = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '冲突样本乙：端口 9090。', origin: 'tool' })
  for (const id of [c1.id, c2.id]) store.db.prepare('UPDATE units SET access_count = 1 WHERE id = ?').run(id)
  store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'contradicts', 1)").run(c1.id, c2.id)
  store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'contradicts', 1)").run(c2.id, c1.id)
  store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'contradicts', 1)").run(c1.id, 'deadbeef')

  const activeCount = Number(store.db.prepare("SELECT COUNT(*) AS n FROM units WHERE status = 'active'").get().n)
  const out = await tool.execute({}, {})
  assertWithinSchema(tool, out)
  const p = out.purifier
  assert.equal(p.windowDays, 30)
  assert.equal(p.dormant.count, 6, '只计 active + access_count=0 + 窗口内无注入')
  assert.deepEqual(p.dormant.ids, dormantIds.slice(0, 5), '按 created_at 最老优先、最多 5 个')
  assert.equal(p.dormant.truncated, true)
  assert.ok(!p.dormant.ids.includes(injectedRecent.id))
  assert.ok(!p.dormant.ids.includes(accessed.id))
  assert.equal(p.debt.pendingSuggestions, 4)
  assert.equal(p.debt.byKind['memory'], 1)
  assert.equal(p.debt.byKind['memory-review'], 1)
  assert.equal(p.debt.byKind['memory-abstract'], 1)
  assert.equal(p.debt.byKind.todo, 1)
  assert.equal(p.debt.byKind.skill, 0)
  assert.equal(p.debt.oldestPendingDays, 9)
  assert.equal(p.debt.pendingReview, activeCount, '全部 active 未评审 → pendingReview = active 数')
  assert.equal(p.funnel.injected, 4, '窗口内注入的 distinct id：injectedRecent + 3 个 funnel 样本（窗口外 uOld 不计）')
  assert.equal(p.funnel.readAfterInject, 1, '只有注入后按 id 读的才算转化')
  assert.equal(p.funnel.readTotal, 2, '窗口内 read:count 的 distinct id：uInjectRead + uReadBefore')
  assert.equal(p.funnel.readRate, 0.25)
  assert.equal(p.superseded, 1)
  assert.equal(p.conflicts, 1, '双向重复边去重、悬空端点不计')
  assert.equal(p.conflictUnits, 2)

  const lines = out.text.split('\n')
  const purifierLines = lines.filter((l) => l.startsWith('提纯：'))
  assert.equal(purifierLines.length, 1)
  const line = purifierLines[0]
  assert.ok(line.includes('零取回 6（近30天无注入；'), line)
  assert.ok(line.includes(dormantIds[0]) && line.includes(dormantIds[1]), '最多显示 2 个 dormant id')
  assert.ok(line.includes('…）'), '还有更多时带省略号')
  assert.ok(!line.includes(dormantIds[2]), '第 3 个及之后的 dormant id 不应出现在文本行')
  assert.ok(line.includes('待确认 4（评审2/建议2，最久9天）'), line)
  assert.ok(line.includes('注入后被读 1/4（25%）'), line)
  assert.ok(line.includes('superseded 1/冲突 1'), line)
  assert.ok(Array.from(line).length <= 240, `提纯行必须有界（实际 ${Array.from(line).length} 字）`)
  for (const id of [injectedRecent.id, accessed.id, c1.id, c2.id]) {
    assert.ok(!line.includes(id), '提纯文本不输出正文/非 dormant id')
  }
  // 旧字段/旧行没有被顶掉
  assert.ok(Array.isArray(out.recallStats.topRecalled))
  assert.ok(out.host && out.backup !== undefined)

  closeDb(db)
})
