import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../lib/db.js'
import { bumpReadCount, PURIFIER_WINDOW_DAYS, purifierSnapshot } from '../lib/purifier-stats.js'
import { finishReview, markReviewDirty, recordGateSkip } from '../lib/review-state.js'
import { Store } from '../lib/store.js'

const DAY = 86400000
const NOW = new Date(2026, 5, 10, 10, 0, 0).getTime()

function fixture() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-purifier-')), 'mem.db'))
  migrate(db)
  return { db, store: new Store(db) }
}

function insertUnit(store, content, extra = {}) {
  const res = store.insertUnit({
    track: extra.track ?? 'memory',
    scope: extra.scope ?? 'global',
    kind: extra.kind ?? 'fact',
    content,
    createdAt: extra.createdAt ?? NOW,
    importance: extra.importance ?? 0.5,
  })
  assert.equal(res.inserted, true, `fixture unit 未插入：${content}`)
  return store.getUnit(res.id)
}

function insertRawSuggestion(store, { id, kind, status = 'pending', createdAt = NOW, payload = {} }) {
  store.db
    .prepare(
      `INSERT INTO suggestions (id, kind, target, payload, session_id, created_at, status, support, last_seen_at)
       VALUES (?, ?, NULL, ?, NULL, ?, ?, 1, ?)`,
    )
    .run(id, kind, JSON.stringify(payload), createdAt, status, createdAt)
}

function emptySnapshot(overrides = {}) {
  return {
    windowDays: 30,
    dormant: { count: 0, ids: [], truncated: false },
    debt: {
      pendingSuggestions: 0,
      byKind: { memory: 0, 'memory-review': 0, 'memory-abstract': 0, todo: 0, skill: 0 },
      pendingReview: 0,
      oldestPendingDays: 0,
    },
    funnel: { injected: 0, readAfterInject: 0, readRate: 0, readTotal: 0 },
    superseded: 0,
    conflicts: 0,
    conflictUnits: 0,
    ...overrides,
  }
}

test('空库/旧库无 meta key：不抛，所有计数 0、形状完整；windowDays 常量与自定义值', () => {
  const { db, store } = fixture()
  assert.equal(PURIFIER_WINDOW_DAYS, 30)
  assert.deepEqual(purifierSnapshot(store, { now: NOW }), emptySnapshot())
  const custom = purifierSnapshot(store, { now: NOW, windowDays: 7 })
  assert.equal(custom.windowDays, 7)
  assert.equal(custom.dormant.count, 0)
  assert.equal(custom.funnel.injected, 0)
  closeDb(db)
})

test('bumpReadCount：写 meta read:count:<id> JSON {n,at}，同 id 累加 n 并刷新 at；非法入参不抛', () => {
  const { db, store } = fixture()
  const first = bumpReadCount(store, 'abc12345', NOW)
  assert.equal(first.ok, true)
  assert.equal(first.n, 1)
  assert.equal(first.at, NOW)
  assert.deepEqual(JSON.parse(store.getMeta('read:count:abc12345', null)), { n: 1, at: NOW })
  const second = bumpReadCount(store, 'abc12345', NOW + 60000)
  assert.equal(second.ok, true)
  assert.equal(second.n, 2)
  assert.deepEqual(JSON.parse(store.getMeta('read:count:abc12345', null)), { n: 2, at: NOW + 60000 })
  // 非法入参
  assert.equal(bumpReadCount(store, '', NOW).ok, false)
  assert.equal(bumpReadCount(store, null, NOW).ok, false)
  assert.equal(bumpReadCount(null, 'x', NOW).ok, false)
  // 读计数进入 funnel.readTotal（无注入时 readAfterInject 仍为 0）
  const snap = purifierSnapshot(store, { now: NOW + 60000 })
  assert.deepEqual(snap.funnel, { injected: 0, readAfterInject: 0, readRate: 0, readTotal: 1 })
  closeDb(db)
})

test('dormant：active+access_count=0 且窗口内无注入；最近注入/被取回/非 active 不计；按 created_at 取前 5、truncated 正确', () => {
  const { db, store } = fixture()
  const units = []
  for (let i = 0; i < 8; i += 1) {
    units.push(insertUnit(store, `休眠统计条目第 ${i} 条：没有注入也没有按 id 取回过。`, { createdAt: NOW - 100000 - i * 1000 }))
  }
  // 最近注入 → 不计 dormant
  store.setMeta(`inject:count:${units[0].id}`, JSON.stringify({ n: 2, at: NOW - 3600000 }))
  // 窗口外注入 → 仍算 dormant
  store.setMeta(`inject:count:${units[1].id}`, JSON.stringify({ n: 1, at: NOW - 40 * DAY }))
  // access_count > 0 → 不计
  store.db.prepare('UPDATE units SET access_count = 1 WHERE id = ?').run(units[2].id)
  // 非 active → 不计
  store.db.prepare("UPDATE units SET status = 'archived' WHERE id = ?").run(units[7].id)

  let snap = purifierSnapshot(store, { now: NOW })
  // 符合条件：units[1], units[3], units[4], units[5], units[6] 共 5 条
  assert.equal(snap.dormant.count, 5)
  assert.deepEqual(snap.dormant.ids, [units[6].id, units[5].id, units[4].id, units[3].id, units[1].id], '按 created_at 最老优先')
  assert.equal(snap.dormant.truncated, false, '恰好 5 条不算截断')

  // 再加一条更老的符合条件条目 → count=6，只列最老 5 个，truncated=true
  const oldest = insertUnit(store, '最早创建的一条休眠统计记忆，用来触发截断。', { createdAt: NOW - 500000 })
  snap = purifierSnapshot(store, { now: NOW })
  assert.equal(snap.dormant.count, 6)
  assert.equal(snap.dormant.ids.length, 5)
  assert.equal(snap.dormant.ids[0], oldest.id)
  assert.equal(snap.dormant.truncated, true)
  assert.equal(snap.dormant.ids.includes(units[0].id), false, '窗口内注入过的不列入')
  assert.equal(snap.dormant.ids.includes(units[2].id), false, 'access_count>0 不列入')
  assert.equal(snap.dormant.ids.includes(units[7].id), false, '非 active 不列入')
  closeDb(db)
})

test('debt：pending suggestions 总数/byKind 固定五类/最久天数；pendingReview 来自 review 欠账（未审+dirty+时钟到期）', () => {
  const { db, store } = fixture()
  insertRawSuggestion(store, { id: 's1', kind: 'memory', createdAt: NOW - 9.5 * DAY })
  insertRawSuggestion(store, { id: 's2', kind: 'memory', createdAt: NOW - 1 * DAY })
  insertRawSuggestion(store, { id: 's3', kind: 'memory-review', createdAt: NOW - 2 * DAY })
  insertRawSuggestion(store, { id: 's4', kind: 'memory-abstract', createdAt: NOW - 3 * DAY })
  insertRawSuggestion(store, { id: 's5', kind: 'todo', createdAt: NOW - 4 * DAY })
  insertRawSuggestion(store, { id: 's6', kind: 'weird-kind', createdAt: NOW - 5 * DAY })
  // 非 pending 不计
  insertRawSuggestion(store, { id: 's7', kind: 'memory', status: 'approved', createdAt: NOW - 30 * DAY })
  insertRawSuggestion(store, { id: 's8', kind: 'memory-review', status: 'rejected', createdAt: NOW - 30 * DAY })
  insertRawSuggestion(store, { id: 's9', kind: 'skill', status: 'archived', createdAt: NOW - 30 * DAY })

  // review 欠账：2 条未审（最老 4 天）+ 1 条时钟到期 + 1 条干净未到期
  insertUnit(store, '未审条目一：四天前创建。', { createdAt: NOW - 4 * DAY })
  insertUnit(store, '未审条目二：一天前创建。', { createdAt: NOW - 1 * DAY })
  const cleanFuture = insertUnit(store, '已评审且未到期的干净条目不应计入欠账。', { createdAt: NOW - 4 * DAY })
  finishReview(store, cleanFuture.id, { hash: cleanFuture.content_hash, verdict: 'keep', suggestionId: null, now: NOW, staleDays: 30 })
  const dueUnit = insertUnit(store, '已评审但时钟到期的条目应计入欠账。', { createdAt: NOW - 40 * DAY })
  finishReview(store, dueUnit.id, { hash: dueUnit.content_hash, verdict: 'rewrite', suggestionId: null, now: NOW - 40 * DAY, staleDays: 30 })

  const snap = purifierSnapshot(store, { now: NOW })
  assert.equal(snap.debt.pendingSuggestions, 6, 'pending 总数包含其它 kind')
  assert.deepEqual(snap.debt.byKind, { memory: 2, 'memory-review': 1, 'memory-abstract': 1, todo: 1, skill: 0 })
  assert.deepEqual(Object.keys(snap.debt.byKind).sort(), ['memory', 'memory-abstract', 'memory-review', 'skill', 'todo'])
  assert.equal(snap.debt.oldestPendingDays, 9)
  assert.equal(snap.debt.pendingReview, 3)

  // 无 pending 建议时 oldestPendingDays=0
  const f2 = fixture()
  assert.equal(purifierSnapshot(f2.store, { now: NOW }).debt.oldestPendingDays, 0)
  closeDb(f2.db)
  closeDb(db)
})

test('funnel：注入后按 id 读才算转化；注入前读不算；窗口外不计；readTotal 为窗口内读的 distinct id 数', () => {
  const { db, store } = fixture()
  const a = insertUnit(store, '漏斗条目 A：注入后被读。')
  const b = insertUnit(store, '漏斗条目 B：只注入没读。')
  const c = insertUnit(store, '漏斗条目 C：注入前读过，注入后没读。')
  const d = insertUnit(store, '漏斗条目 D：注入在窗口外，读取在窗口内。')
  const e = insertUnit(store, '漏斗条目 E：窗口内注入且窗口内被读。')
  const f = insertUnit(store, '漏斗条目 F：只有窗口外读取。')
  const t0 = NOW - 10 * DAY
  store.setMeta(`inject:count:${a.id}`, JSON.stringify({ n: 1, at: t0 }))
  store.setMeta(`read:count:${a.id}`, JSON.stringify({ n: 1, at: t0 + 3600000 }))
  store.setMeta(`inject:count:${b.id}`, JSON.stringify({ n: 1, at: t0 }))
  store.setMeta(`read:count:${c.id}`, JSON.stringify({ n: 1, at: NOW - 12 * DAY }))
  store.setMeta(`inject:count:${c.id}`, JSON.stringify({ n: 1, at: t0 }))
  store.setMeta(`inject:count:${d.id}`, JSON.stringify({ n: 1, at: NOW - 40 * DAY }))
  store.setMeta(`read:count:${d.id}`, JSON.stringify({ n: 1, at: NOW - 1 * DAY }))
  store.setMeta(`inject:count:${e.id}`, JSON.stringify({ n: 1, at: NOW - 2 * DAY }))
  store.setMeta(`read:count:${e.id}`, JSON.stringify({ n: 1, at: NOW - 1 * DAY }))
  store.setMeta(`read:count:${f.id}`, JSON.stringify({ n: 1, at: NOW - 40 * DAY }))

  let snap = purifierSnapshot(store, { now: NOW })
  // injected = A,B,C,E（4）；readAfterInject = A,E（2）；readRate=0.5；readTotal = A,C,D,E（4）
  assert.deepEqual(snap.funnel, { injected: 4, readAfterInject: 2, readRate: 0.5, readTotal: 4 })

  // 注入前 read 不计转化：B 在注入前被读 → 仍不计
  bumpReadCount(store, b.id, t0 - 1000)
  snap = purifierSnapshot(store, { now: NOW })
  assert.equal(snap.funnel.readAfterInject, 2, '注入前读不算转化')
  assert.equal(snap.funnel.readTotal, 5, 'B 的读取进入窗口内 readTotal')

  // 注入后按 id 读（mem_get 走 bumpReadCount）计 1 次转化
  bumpReadCount(store, b.id, t0 + 5000)
  snap = purifierSnapshot(store, { now: NOW })
  assert.equal(snap.funnel.readAfterInject, 3)
  assert.equal(snap.funnel.readTotal, 5, 'distinct id 不因多次读取增加')
  assert.equal(snap.funnel.readRate, 0.75)

  // 窗口外注入/读取不计：自定义 windowDays=7 时 A/B/C/E 的注入（10 天前/2 天前？E 是 2 天前仍在 7 天内）→ 重新断言
  const weekly = purifierSnapshot(store, { now: NOW, windowDays: 7 })
  assert.equal(weekly.windowDays, 7)
  // 7 天窗口：注入只算 E（1 个）；读取在 7 天内的：D(1天前), E(1天前), B(t0+5s = 10 天前不在), A(10天前不在), C(12天前不在)
  assert.equal(weekly.funnel.injected, 1)
  assert.equal(weekly.funnel.readAfterInject, 1)
  assert.equal(weekly.funnel.readRate, 1)
  assert.equal(weekly.funnel.readTotal, 2)
  closeDb(db)
})

test('superseded / conflicts / conflictUnits：contradicts 无序对去重、缺端点不计、只数 active 冲突单元', () => {
  const { db, store } = fixture()
  const a = insertUnit(store, '冲突条目 A：端口是 8080。')
  const b = insertUnit(store, '冲突条目 B：端口是 9090。')
  const c = insertUnit(store, '冲突条目 C：端口是 10000。')
  const addEdge = () => {}
  const edge = store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'contradicts', 1)")
  edge.run(a.id, b.id)
  edge.run(b.id, a.id) // 反向重复同一无序对
  edge.run(b.id, c.id)
  edge.run(a.id, 'missing-unit')
  edge.run('missing-unit', b.id)
  void addEdge

  let snap = purifierSnapshot(store, { now: NOW })
  assert.equal(snap.conflicts, 2, '无向对去重后 2 对；缺端点不计')
  assert.equal(snap.conflictUnits, 3, 'a/b/c 都 active')
  assert.equal(snap.superseded, 0)

  // c 归档：边仍存在（两端都存在）→ conflicts 不变；conflictUnits 只数 active
  store.db.prepare("UPDATE units SET status = 'archived' WHERE id = ?").run(c.id)
  snap = purifierSnapshot(store, { now: NOW })
  assert.equal(snap.conflicts, 2)
  assert.equal(snap.conflictUnits, 2, 'a/b')

  // b superseded：superseded 计数 1；只剩 a active
  store.db.prepare("UPDATE units SET status = 'superseded', superseded_by = ? WHERE id = ?").run(a.id, b.id)
  snap = purifierSnapshot(store, { now: NOW })
  assert.equal(snap.superseded, 1)
  assert.equal(snap.conflicts, 2)
  assert.equal(snap.conflictUnits, 1, '仅 a active')
  closeDb(db)
})

test('降级：子查询抛错不抛异常、返回安全默认值；bumpReadCount 读写失败返回 ok:false', () => {
  const throwing = {
    db: {
      prepare() {
        throw new Error('boom')
      },
    },
  }
  const snap = purifierSnapshot(throwing, { now: NOW })
  assert.deepEqual(snap, emptySnapshot())
  assert.deepEqual(purifierSnapshot(null, { now: NOW }), emptySnapshot())
  assert.deepEqual(purifierSnapshot({}, { now: NOW }), emptySnapshot())

  const readThrows = {
    getMeta() {
      throw new Error('meta read failed')
    },
    setMeta() {
      throw new Error('meta write failed')
    },
  }
  assert.equal(bumpReadCount(readThrows, 'x', NOW).ok, false)
  const writeThrows = {
    getMeta() {
      return JSON.stringify({ n: 1, at: NOW })
    },
    setMeta() {
      throw new Error('meta write failed')
    },
  }
  assert.equal(bumpReadCount(writeThrows, 'x', NOW).ok, false)
})

test('降级：只坏一个子查询时其它指标仍返回（局部降级）', () => {
  const { db, store } = fixture()
  const a = insertUnit(store, '降级测试条目 A：正常统计。')
  store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'contradicts', 1)").run(a.id, a.id)
  // 模拟 meta 表查询失败：仅让 inject/read 计数读不到，其它仍可算
  const originalPrepare = store.db.prepare.bind(store.db)
  store.db.prepare = (sql) => {
    if (sql.includes('FROM meta WHERE key LIKE')) throw new Error('meta query failed')
    return originalPrepare(sql)
  }
  let snap
  try {
    snap = purifierSnapshot(store, { now: NOW })
  } finally {
    store.db.prepare = originalPrepare
  }
  assert.equal(snap.funnel.injected, 0)
  assert.equal(snap.dormant.count, 1, '读不到注入计数时按无注入降级为可休眠')
  assert.equal(snap.conflicts, 1)
  assert.equal(snap.conflictUnits, 1)
  closeDb(db)
})


test('m8：gate skip 且 next_due 未到、dirty 不晚于 gate_at 的未审条不计入 pendingReview；新 dirty 恢复计入', () => {
  const { db, store } = fixture()
  try {
    insertUnit(store, 'gate 跳过且未到期的未审条目不算欠账。', { createdAt: NOW - 5 * DAY })
    const skipped = insertUnit(store, '另一条 gate 跳过且未到期的未审条目。', { createdAt: NOW - 5 * DAY })
    recordGateSkip(store, skipped.id, skipped.content_hash, NOW - 1000, 30)
    let snap = purifierSnapshot(store, { now: NOW })
    assert.equal(snap.debt.pendingReview, 1, '只有未审的那条算欠账')
    markReviewDirty(store, [skipped.id], 'corrects', NOW)
    snap = purifierSnapshot(store, { now: NOW + 1 })
    assert.equal(snap.debt.pendingReview, 2, '更新的 dirty 事件恢复计入欠账')
  } finally {
    closeDb(db)
  }
})
