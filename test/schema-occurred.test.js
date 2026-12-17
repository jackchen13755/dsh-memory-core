/**
 * t2 时间维度：units.occurred_at 迁移（schema v4）+ 抽取侧 occurredAt 解析 + retain_mission。
 *
 * 覆盖：
 *   - v4 迁移在「已有数据的 v3 老库」上升级：加列加索引、旧条目该列为 NULL、数据不丢、既有查询不受影响；
 *   - 重复 migrate 幂等（不报错、版本稳定、quick_check ok）；
 *   - occurredAt 四种输入（ISO / YYYY-MM-DD / 空 / 非法）的解析容错：坏日期只丢字段、绝不丢整条；
 *   - retain_mission：空串不注入（提示词与改造前逐字一致，golden 对比），非空注入抽取倾向；
 *   - extractSession 端到端：mission 真进提示词、occurredAt 真落到 item 上。
 *
 * 铁律：不碰真实库（$DSH_HOME/memory-core/mem.db），一律用 mkdtemp 副本。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, currentVersion, migrate, openDb, quickCheck } from '../lib/db.js'
import { EXTRACT_DEFAULTS, EXTRACT_SYSTEM, TRACK_GUIDE, buildExtractRequest, buildExtractSystem, extractSession, parseExtraction, parseOccurredAt } from '../lib/extract.js'
import { MIGRATIONS, SCHEMA_VERSION } from '../lib/schema.js'
import { Store } from '../lib/store.js'

/** 临时库（每次调用新建目录，绝不落到真实 $DSH_HOME）。 */
function tmpDb() {
  return openDb(join(mkdtempSync(join(tmpdir(), 'memcore-t2-')), 'mem.db'))
}

/** 只应用到指定版本（模拟"改造前的老库"）。 */
function migrateUpTo(db, version) {
  for (const m of MIGRATIONS) {
    if (m.version > version) continue
    db.exec(m.sql)
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(m.version))
  }
}

function insertLegacyUnit(db, id = 'u-legacy') {
  db.prepare(
    `INSERT INTO units (id, track, scope, kind, content, tokens, content_hash, created_at, updated_at, importance, pinned, access_count, status, version, lamport)
     VALUES (?, 'memory', 'global', 'fact', ?, ?, ?, 1700000000000, 1700000000000, 0.5, 0, 0, 'active', 1, 0)`,
  ).run(id, `升级前写入的既有条目 ${id}`, '升 级 前 写 入 的 既 有 条 目', `hash-${id}`)
}

const ISO_MS = Date.parse('2026-10-14T09:30:00.000Z')
const DATE_ONLY_MS = Date.UTC(2026, 9, 14)

test('v4 迁移：v3 老库升级后新增 occurred_at 列与 units_occurred 索引，旧条目为 NULL 且数据不丢', () => {
  const db = tmpDb()
  try {
    migrateUpTo(db, 3)
    assert.equal(currentVersion(db), 3, '前置：老库停在 v3')
    insertLegacyUnit(db)

    const res = migrate(db)
    assert.equal(res.from, 3)
    assert.equal(res.to, SCHEMA_VERSION)
    assert.equal(res.applied, 3, 'v3 老库一次升到当前版本：v4 时间维度 + v5 会话骨架 + v6 提纯字段/评审状态')
    assert.equal(res.target, SCHEMA_VERSION)
    assert.equal(SCHEMA_VERSION, 6, 'SCHEMA_VERSION 必须同步递增')

    // 列：INTEGER、可 NULL
    const cols = db.prepare('PRAGMA table_info(units)').all()
    const occurred = cols.find((c) => c.name === 'occurred_at')
    assert.ok(occurred, 'units.occurred_at 列必须存在')
    assert.equal(String(occurred.type).toUpperCase(), 'INTEGER')
    assert.equal(Number(occurred.notnull), 0, 'occurred_at 必须可 NULL（NULL = 未知，召回回落 created_at）')
    assert.equal(cols.filter((c) => c.name === 'occurred_at').length, 1, '列不得重复添加')

    // 索引
    const indexes = db.prepare('PRAGMA index_list(units)').all().map((r) => r.name)
    assert.ok(indexes.includes('units_occurred'), `缺少 units_occurred 索引（现有：${indexes.join(',')}）`)
    const idxCols = db.prepare('PRAGMA index_info(units_occurred)').all().map((r) => r.name)
    assert.deepEqual(idxCols, ['occurred_at'])

    // 老数据：一条不少、内容原样、新列为 NULL
    const rows = db.prepare('SELECT id, content, occurred_at FROM units').all()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, 'u-legacy')
    assert.equal(rows[0].content, '升级前写入的既有条目 u-legacy')
    assert.equal(rows[0].occurred_at, null, '旧条目 occurred_at 必须为 NULL（未知）')

    assert.equal(quickCheck(db).ok, true)
  } finally {
    closeDb(db)
  }
})

test('v4 迁移幂等：重复 migrate 不报错、版本稳定、quick_check ok、数据不丢', () => {
  const db = tmpDb()
  try {
    const first = migrate(db)
    assert.equal(first.to, SCHEMA_VERSION)
    insertLegacyUnit(db)

    for (const round of [1, 2, 3]) {
      const again = migrate(db)
      assert.equal(again.applied, 0, `第 ${round} 次重复迁移不应再应用任何迁移`)
      assert.equal(again.to, SCHEMA_VERSION, `第 ${round} 次重复迁移后版本仍应是当前版本`)
    }

    const cols = db.prepare('PRAGMA table_info(units)').all().filter((c) => c.name === 'occurred_at')
    assert.equal(cols.length, 1, '重复迁移不得把列加两次')
    const rows = db.prepare('SELECT id, content FROM units').all()
    assert.equal(rows.length, 1, '重复迁移不得丢数据')
    assert.equal(rows[0].content, '升级前写入的既有条目 u-legacy')
    assert.equal(quickCheck(db).ok, true, 'quick_check 必须 ok')
  } finally {
    closeDb(db)
  }
})

test('v4 迁移不影响既有查询：Store 读写照常，occurred_at 可空可写', () => {
  const db = tmpDb()
  try {
    migrate(db)
    const store = new Store(db)
    insertLegacyUnit(db, 'u-1')
    db.prepare("INSERT INTO units (id, track, scope, kind, content, tokens, content_hash, created_at, updated_at, occurred_at, status, version, lamport) VALUES ('u-2','memory','global','fact','带发生时间的条目','带 发 生 时 间','hash-u-2',1700000000001,1700000000001,?, 'active', 1, 0)").run(DATE_ONLY_MS)

    const listed = store.listUnits({ track: 'memory', scope: 'global' })
    assert.equal(listed.length, 2, '既有 listUnits 查询必须照常返回全部条目')
    assert.equal(store.getUnit('u-1').occurred_at, null)
    assert.equal(store.getUnit('u-2').occurred_at, DATE_ONLY_MS, 'occurred_at 应能按 epoch ms 写入并读回')
    // 索引可用（EXPLAIN 不报错的轻量证据：按 occurred_at 过滤能返回结果）
    const byTime = db.prepare('SELECT id FROM units WHERE occurred_at = ?').all(DATE_ONLY_MS)
    assert.deepEqual(byTime.map((r) => r.id), ['u-2'])
  } finally {
    closeDb(db)
  }
})

test('v6 迁移：v5 老库升级新增 not_when/corrects_id/review_state 与索引，旧条目为 NULL、数据不丢，重复 migrate 幂等', () => {
  const db = tmpDb()
  try {
    migrateUpTo(db, 5)
    assert.equal(currentVersion(db), 5, '前置：老库停在 v5')
    insertLegacyUnit(db)
    const beforeCols = db.prepare('PRAGMA table_info(units)').all().map((c) => c.name)
    assert.ok(!beforeCols.includes('not_when') && !beforeCols.includes('corrects_id'), '前置：v5 还没有 v6 列')

    const res = migrate(db)
    assert.equal(res.from, 5)
    assert.equal(res.to, SCHEMA_VERSION)
    assert.equal(res.applied, 1, 'v5 老库只需应用 v6 一步')
    assert.equal(SCHEMA_VERSION, 6, 'SCHEMA_VERSION 必须为 6')

    // units 新列：TEXT、可 NULL、各只一列
    const cols = db.prepare('PRAGMA table_info(units)').all()
    for (const name of ['not_when', 'corrects_id']) {
      const matches = cols.filter((c) => c.name === name)
      assert.equal(matches.length, 1, `units.${name} 应恰好一列`)
      assert.equal(String(matches[0].type).toUpperCase(), 'TEXT', `units.${name} 必须是 TEXT`)
      assert.equal(Number(matches[0].notnull), 0, `units.${name} 必须可 NULL`)
    }
    const unitIndexes = db.prepare('PRAGMA index_list(units)').all().map((r) => r.name)
    assert.ok(unitIndexes.includes('units_corrects'), `缺少 units_corrects 索引（现有：${unitIndexes.join(',')}）`)
    assert.deepEqual(db.prepare('PRAGMA index_info(units_corrects)').all().map((r) => r.name), ['corrects_id'])

    // review_state 表与两个索引
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'review_state'").get()
    assert.ok(table, 'review_state 表必须存在')
    const reviewCols = db.prepare('PRAGMA table_info(review_state)').all().map((c) => c.name)
    for (const name of [
      'unit_id',
      'reviewed_hash',
      'last_verdict',
      'keep_streak',
      'reviewed_at',
      'next_due_at',
      'gate_hash',
      'gate_at',
      'gate_decision',
      'dirty_at',
      'dirty_reason',
      'failed_attempts',
      'last_error',
      'last_suggestion_id',
      'updated_at',
    ]) {
      assert.ok(reviewCols.includes(name), `review_state.${name} 列必须存在（现有：${reviewCols.join(',')}）`)
    }
    const reviewIndexes = db.prepare('PRAGMA index_list(review_state)').all().map((r) => r.name)
    assert.ok(reviewIndexes.includes('review_state_due'), '缺少 review_state_due 索引')
    assert.ok(reviewIndexes.includes('review_state_dirty'), '缺少 review_state_dirty 索引')
    assert.deepEqual(db.prepare('PRAGMA index_info(review_state_due)').all().map((r) => r.name), ['next_due_at'])
    assert.deepEqual(db.prepare('PRAGMA index_info(review_state_dirty)').all().map((r) => r.name), ['dirty_at'])

    // 老数据原样保留、新列为 NULL、新表为空
    const rows = db.prepare('SELECT id, content, not_when, corrects_id FROM units').all()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, 'u-legacy')
    assert.equal(rows[0].content, '升级前写入的既有条目 u-legacy')
    assert.equal(rows[0].not_when, null)
    assert.equal(rows[0].corrects_id, null)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM review_state').get().n, 0)

    // 重复 migrate 幂等
    const again = migrate(db)
    assert.equal(again.applied, 0, 'v6 之后重复 migrate 不应再应用迁移')
    assert.equal(again.to, 6)
    const colsAfter = db.prepare('PRAGMA table_info(units)').all().filter((c) => c.name === 'not_when' || c.name === 'corrects_id')
    assert.equal(colsAfter.length, 2, '重复迁移不得把列加两次')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM units').get().n, 1, '重复迁移不得丢数据')
    assert.equal(quickCheck(db).ok, true)
  } finally {
    closeDb(db)
  }
})

test('v6 Store 读写：insertUnit 落 not_when/corrects_id；updateUnit undefined=不变、null=清，支持 scope/supersededBy，history 留旧值', () => {
  const db = tmpDb()
  try {
    migrate(db)
    const store = new Store(db)
    const a = store.insertUnit({
      track: 'memory',
      scope: 'global',
      kind: 'rule',
      content: '带不适用条件与更正目标的条目。',
      meta: { tag: 'keep' },
      notWhen: '  仅当离线时  ',
      correctsId: ' old-123 ',
    })
    assert.equal(a.inserted, true)
    const rowA = store.getUnit(a.id)
    assert.equal(rowA.not_when, '仅当离线时', 'notWhen 应 trim 后落库')
    assert.equal(rowA.corrects_id, 'old-123', 'correctsId 应 trim 后落库')

    // 空串/空白 → NULL
    const b = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '空字符串新列应归一成 NULL。', notWhen: '   ', correctsId: '' })
    assert.equal(store.getUnit(b.id).not_when, null)
    assert.equal(store.getUnit(b.id).corrects_id, null)

    // updateUnit 缺省：两列保持不变，version++，旧正文进 history
    const edit1 = store.updateUnit(a.id, { content: '第一轮编辑后的正文。', reason: 'edit' })
    assert.equal(edit1.ok, true)
    assert.equal(edit1.version, 2)
    const rowAfter1 = store.getUnit(a.id)
    assert.equal(rowAfter1.not_when, '仅当离线时', 'notWhen undefined = 不变')
    assert.equal(rowAfter1.corrects_id, 'old-123', 'correctsId undefined = 不变')
    assert.deepEqual(JSON.parse(rowAfter1.meta), { tag: 'keep' }, 'meta undefined = 不变')
    const hist1 = db.prepare('SELECT content, meta FROM unit_history WHERE id = ? AND version = 1').get(a.id)
    assert.equal(hist1.content, '带不适用条件与更正目标的条目。')

    // 显式 null 清空 notWhen/correctsId；scope/supersededBy/status 可改
    const edit2 = store.updateUnit(a.id, {
      notWhen: null,
      correctsId: null,
      scope: 'project:abc',
      supersededBy: 'target-1',
      status: 'superseded',
    })
    assert.equal(edit2.ok, true)
    assert.equal(edit2.version, 3)
    const rowAfter2 = store.getUnit(a.id)
    assert.equal(rowAfter2.not_when, null, 'notWhen null = 清')
    assert.equal(rowAfter2.corrects_id, null, 'correctsId null = 清')
    assert.equal(rowAfter2.scope, 'project:abc', 'scope 可更新')
    assert.equal(rowAfter2.superseded_by, 'target-1', 'supersededBy 可写')
    assert.equal(rowAfter2.status, 'superseded', 'status 可更新')
    assert.equal(rowAfter2.content, '第一轮编辑后的正文。', '未传 content 保持原值')
    assert.deepEqual(JSON.parse(rowAfter2.meta), { tag: 'keep' }, '显式清空两列不等于清空 meta')

    // supersededBy null = 清；notWhen 可重新设置；其余字段未传保持
    const edit3 = store.updateUnit(a.id, { notWhen: '新的不适用条件', supersededBy: null })
    assert.equal(edit3.ok, true)
    assert.equal(edit3.version, 4)
    const rowAfter3 = store.getUnit(a.id)
    assert.equal(rowAfter3.not_when, '新的不适用条件')
    assert.equal(rowAfter3.superseded_by, null, 'supersededBy null = 清')
    assert.equal(rowAfter3.status, 'superseded', 'status undefined 保持原值')
    assert.equal(rowAfter3.scope, 'project:abc', 'scope undefined 保持原值')
    assert.equal(rowAfter3.version, 4)

    assert.equal(store.updateUnit('nope', { content: 'x' }).ok, false)
    assert.equal(quickCheck(db).ok, true)
  } finally {
    closeDb(db)
  }
})

test('updateUnit null 语义：content:null 保持正文不变且 version 不增；空字符串仍按原逻辑落库；其他文本列 null 保持原值', () => {
  const db = tmpDb()
  try {
    migrate(db)
    const store = new Store(db)
    const a = store.insertUnit({ track: 'memory', scope: 'global', kind: 'rule', content: '原始正文不可被 null 覆盖。', meta: { x: 1 } })
    const before = store.getUnit(a.id)

    // content:null = 未提供 → no-op：正文不变、version 不增、不写 history / changes
    const noop = store.updateUnit(a.id, { content: null, reason: 'null edit' })
    assert.equal(noop.ok, true)
    assert.equal(noop.version, before.version, 'content:null 不得 bump version')
    assert.equal(noop.unchanged, true)
    const after = store.getUnit(a.id)
    assert.equal(after.content, before.content, 'content:null 必须保持原正文（不得写成字符串 "null"）')
    assert.equal(after.version, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unit_history WHERE id = ?').get(a.id).n, 0, 'no-op 不写 history')
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM changes WHERE entity_id = ? AND op = 'upsert'").get(a.id).n,
      1,
      'no-op 不写新的 upsert changes',
    )

    // 其他文本列 null 也一致表示「保持原值」
    const noop2 = store.updateUnit(a.id, {
      content: null,
      kind: null,
      track: null,
      status: null,
      scope: null,
      meta: null,
      importance: null,
      notWhen: null,
      correctsId: null,
      supersededBy: null,
    })
    assert.equal(noop2.ok, true)
    assert.equal(noop2.version, 1)
    assert.equal(noop2.unchanged, true)
    const after2 = store.getUnit(a.id)
    assert.equal(after2.kind, before.kind)
    assert.equal(after2.track, before.track)
    assert.equal(after2.status, before.status)
    assert.equal(after2.scope, before.scope)
    assert.equal(after2.meta, before.meta)
    assert.equal(Number(after2.importance), Number(before.importance))
    assert.equal(after2.not_when, null)
    assert.equal(after2.corrects_id, null)

    // content:null 与其他字段同传：正文保持、其他字段照常生效
    const b = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '正文 B 不应被 null 覆盖。' })
    const partial = store.updateUnit(b.id, { content: null, notWhen: '仅离线时' })
    assert.equal(partial.ok, true)
    assert.equal(partial.version, 2, '有其他实际改动时正常 version++')
    const afterB = store.getUnit(b.id)
    assert.equal(afterB.content, '正文 B 不应被 null 覆盖。')
    assert.equal(afterB.not_when, '仅离线时')

    // 空字符串仍按原逻辑写入（不是 null；version++，旧正文进 history）
    const empty = store.updateUnit(a.id, { content: '', reason: 'clear text' })
    assert.equal(empty.ok, true)
    assert.equal(empty.version, 2)
    assert.equal(store.getUnit(a.id).content, '', '空字符串仍按原逻辑写入空正文')
    const hist = db.prepare('SELECT content FROM unit_history WHERE id = ? AND version = 1').get(a.id)
    assert.equal(hist.content, before.content)
    assert.equal(quickCheck(db).ok, true)
  } finally {
    closeDb(db)
  }
})

test('parseOccurredAt：ISO / YYYY-MM-DD / 空 / 非法 四类输入全部容错（非法一律 null）', () => {
  const cases = [
    // ISO 日期（带时区）
    { input: '2026-10-14T09:30:00.000Z', want: ISO_MS, why: 'ISO 8601 UTC' },
    { input: '2026-10-14T17:30:00+08:00', want: ISO_MS, why: 'ISO 8601 带时区偏移' },
    // YYYY-MM-DD
    { input: '2026-10-14', want: DATE_ONLY_MS, why: '纯日期按 UTC 零点' },
    { input: '  2026-10-14  ', want: DATE_ONLY_MS, why: '前后空白应容忍' },
    // 空
    { input: null, want: null, why: '显式 null' },
    { input: undefined, want: null, why: '字段缺失' },
    { input: '', want: null, why: '空串' },
    { input: '   ', want: null, why: '纯空白' },
    { input: 'null', want: null, why: '模型写成字符串 null' },
    { input: '未知', want: null, why: '模型写成中文占位' },
    // 非法
    { input: '不是日期', want: null, why: '乱字符串' },
    { input: '2026-02-30', want: null, why: '越界日期（不得滚成 3-02）' },
    { input: '2026-13-01', want: null, why: '越界月份' },
    { input: '2026-00-10', want: null, why: '零月' },
    { input: '2026-10-00', want: null, why: '零日' },
    { input: {}, want: null, why: '对象' },
    { input: [], want: null, why: '数组' },
    { input: true, want: null, why: '布尔' },
    { input: Number.NaN, want: null, why: 'NaN' },
    // 数字（epoch ms 直通）
    { input: ISO_MS, want: ISO_MS, why: '已是 epoch ms 的数字' },
  ]
  for (const c of cases) {
    const got = parseOccurredAt(c.input)
    assert.equal(got, c.want, `${c.why}：parseOccurredAt(${JSON.stringify(c.input)}) 应为 ${c.want}，实际 ${got}`)
  }
})

test('parseExtraction：四种 occurredAt 输入同批出现时不丢整条，非法一律归 NULL', () => {
  const raw = JSON.stringify({
    items: [
      { content: '条目 A：ISO 日期', track: 'memory', kind: 'fact', occurredAt: '2026-10-14T09:30:00.000Z' },
      { content: '条目 B：纯日期', track: 'memory', kind: 'fact', occurredAt: '2026-10-14' },
      { content: '条目 C：空值', track: 'memory', kind: 'fact', occurredAt: '' },
      { content: '条目 D：非法值', track: 'memory', kind: 'fact', occurredAt: '大概是上个月' },
      { content: '条目 E：缺字段', track: 'memory', kind: 'fact' },
      { content: '条目 F：越界日期', track: 'memory', kind: 'fact', occurredAt: '2026-02-30' },
    ],
  })
  const res = parseExtraction(raw)
  assert.equal(res.ok, true)
  assert.equal(res.items.length, 6, '坏 occurredAt 不得让任何一条记忆消失')
  assert.deepEqual(
    res.items.map((i) => i.content),
    ['条目 A：ISO 日期', '条目 B：纯日期', '条目 C：空值', '条目 D：非法值', '条目 E：缺字段', '条目 F：越界日期'],
  )
  assert.deepEqual(
    res.items.map((i) => i.occurredAt),
    [ISO_MS, DATE_ONLY_MS, null, null, null, null],
  )
  for (const item of res.items) {
    assert.equal(typeof item.content, 'string')
    assert.ok(item.content.length >= 4, 'content 必须被完整保留')
    assert.ok(item.occurredAt === null || typeof item.occurredAt === 'number', 'occurredAt 只允许 number|null')
  }
})

test('parseExtraction：occurred_at 下划线别名与数字时间也接受（模型手滑不丢条目）', () => {
  const res = parseExtraction(JSON.stringify({ items: [{ content: '别名写法', track: 'key', kind: 'fact', occurred_at: '2026-10-14' }, { content: '数字写法', track: 'key', kind: 'fact', occurredAt: DATE_ONLY_MS }] }))
  assert.equal(res.ok, true)
  assert.equal(res.items.length, 2)
  assert.equal(res.items[0].occurredAt, DATE_ONLY_MS)
  assert.equal(res.items[1].occurredAt, DATE_ONLY_MS)
})

test('mission：空串不注入（与改造前提示词逐字一致），非空才注入抽取倾向', () => {
  assert.equal(EXTRACT_DEFAULTS.mission, '', '接口冻结：EXTRACT_DEFAULTS.mission 默认空串')

  const noMissionArg = buildExtractRequest({ transcript: '用户: 你好' })
  const emptyMission = buildExtractRequest({ transcript: '用户: 你好', mission: '' })
  const blankMission = buildExtractRequest({ transcript: '用户: 你好', mission: '   ' })

  assert.equal(noMissionArg.system, EXTRACT_SYSTEM, '不传 mission 时系统提示必须与 base 完全一致')
  assert.equal(emptyMission.system, EXTRACT_SYSTEM, 'mission 为空串时必须不注入')
  assert.equal(blankMission.system, EXTRACT_SYSTEM, 'mission 只有空白时必须视同不注入')
  assert.equal(buildExtractSystem({}), EXTRACT_SYSTEM)
  assert.equal(buildExtractSystem({ mission: '' }), EXTRACT_SYSTEM)
  assert.ok(!noMissionArg.system.includes('retain_mission'), '空 mission 时提示词里不得出现 mission 痕迹')
  assert.deepEqual(emptyMission.messages, noMissionArg.messages, '注入与否不得改动 user 消息')

  const missionText = '总是包含技术决策 / API 设计 / 架构权衡；忽略寒暄与会议事务'
  const withMission = buildExtractRequest({ transcript: '用户: 你好', mission: missionText })
  assert.ok(withMission.system.startsWith(EXTRACT_SYSTEM), '注入必须是追加：base 提示词逐字在前')
  assert.ok(withMission.system.includes('本库关注的抽取倾向'), '非空 mission 必须说明这是"本库关注的抽取倾向"')
  assert.ok(withMission.system.includes(missionText), 'mission 原文必须进入提示词')
  assert.ok(withMission.system.length > EXTRACT_SYSTEM.length)
  assert.deepEqual(withMission.messages, noMissionArg.messages, 'mission 只改 system，不改 user 消息')
  assert.equal(buildExtractSystem({ mission: `  ${missionText}  ` }), withMission.system, 'mission 前后空白应被裁剪')
})

/** 改造前的 EXTRACT_SYSTEM（v0.0.13，git HEAD:lib/extract.js）——用于锁定"改造面只有 occurredAt"。 */
const PRE_CHANGE_SYSTEM = `你是记忆提取器。从对话里提取"值得跨会话长期保留"的内容，输出严格 JSON。

${TRACK_GUIDE}

只提取这些类型：用户偏好、环境事实、工具用法、项目约定、决策、踩坑根因、可复用的做法。
**不要提取**：一次性的中间状态、密钥/token/密码、模型的推理过程、工具的长原始输出、代码细节的逐行复述。
**同时**判断本轮是否沉淀出了"可复用的工作方法"——即值得写成技能（SKILL.md）的流程/协议/检查清单：
- 只在**方法本身可复用**时建议（如"某类 bug 的排查步骤""某项目的发布核对清单"），不要建议一次性任务；
- 技能正文写成可执行步骤（命令、判据、验证方式），不要写空泛原则；
- 没有就省略 skills 字段，**不要硬凑**。

如果本轮没有任何值得长期保留的内容，返回 {"items": []}。

输出格式（严格 JSON，不要 markdown 代码块，不要解释）：
{"items":[{"content":"一条独立可读的记忆（中文，含关键标识符/路径/组件名原样）","track":"user|memory|key|project|daily","kind":"rule|preference|fact|decision|pitfall|env|progress","confidence":0.0-1.0,"evidence":"来自用户还是助手 + 关键原话片段","aliases":["换个说法时可能用到的词"],"entities":["路径/组件名/命令/bug号"]}],"skills":[{"name":"kebab-case-技能名","description":"一句话说明何时使用","body":"## 步骤\n1. …\n## 验证\n…","reason":"为什么值得沉淀"}]}

要求：
1. content 必须自包含（脱离对话也看得懂），一条只讲一件事，≤300 字；
2. 不确定的内容 confidence 给低分（助手推断 ≤0.6，用户明说可 0.9+）；
3. 保留原文语言与标识符原样，不要翻译、不要改写路径与组件名。`

test('EXTRACT_SYSTEM 的改造面已登记：occurredAt + notWhen/corrects + 排除清单，抹掉这些新增即与改造前逐字一致（golden 对比）', () => {
  // P0-2 新增的「不要把插件注入的段当用户发言」清单：**显式登记**在这里，
  // 而不是把断言放宽成"包含关系" —— 这个 golden 的作用就是拦住无意的提示词漂移。
  const EXCLUDE = [
    '\n**也不要把这些当成"用户说过的话"**（它们是插件或压缩器注入的运行时内容，不是对话）：',
    '会话骨架段（形如「[会话骨架]」「约束:/决策:/进度:」）、记忆注入块（形如「【记忆（dsh-memory-core）】」「【本轮相关记忆（自动召回）】」）、',
    '压缩检查点摘要（形如「[memory] N 段更早的对话已归档」）、系统提醒块（形如「<system-reminder>」）以及任何以「Current runtime context」开头的快照正文。',
    '这些块里出现的规则/决定，只能作为"线索"去**原文对话**里找依据；找不到依据就不要写进 items。',
  ]
  let stripped = EXTRACT_SYSTEM
    .replace(',"occurredAt":"YYYY-MM-DD 或 null"', '')
    .replace(',"notWhen":"≤200字的不适用条件或 null","corrects":"明确更正的旧记忆 id（仅当对话明确纠正且带 [mem:id] 时）或 null"', '')
    .replace('\n4. occurredAt = 这条事实/事件**发生**的时间（不是现在、不是对话时间）：能从上下文判定就写 YYYY-MM-DD，判不出或只是泛泛而谈就写 null，**不要编造日期**；', '')
    .replace('\n5. notWhen = 这条记忆的**不适用条件**（什么情况下不该套用这条，≤200 字）；没有就写 null，不要硬凑；', '')
    .replace('\n6. corrects = 本条明确否定了哪条旧记忆时，填那条旧记忆的 id（仅当用户明确纠正旧结论、且对话里带有 [mem:id] 标记时）；不确定、只是补充或延续就写 null，**不要猜 id**。', '')
    .replace('不要翻译、不要改写路径与组件名；', '不要翻译、不要改写路径与组件名。')
  for (const line of EXCLUDE) stripped = stripped.replace(line, '').replace(line, '')
  stripped = stripped.replace(/\n{2,}/g, '\n')
  assert.equal(stripped.replace(/\n+/g, '\n'), PRE_CHANGE_SYSTEM.replace(/\n+/g, '\n'), '除已登记的改动外，提示词必须与改造前逐字一致')
  assert.ok(EXTRACT_SYSTEM.includes('"occurredAt":"YYYY-MM-DD 或 null"'), '输出格式必须声明 occurredAt')
  assert.ok(EXTRACT_SYSTEM.includes('4. occurredAt ='), '必须给出 occurredAt 的填写判据（判不出写 null，不要编造）')
  assert.ok(EXTRACT_SYSTEM.includes('"notWhen":"≤200字的不适用条件或 null"'), '输出格式必须声明 notWhen')
  assert.ok(EXTRACT_SYSTEM.includes('"corrects":"明确更正的旧记忆 id（仅当对话明确纠正且带 [mem:id] 时）或 null"'), '输出格式必须声明 corrects')
  assert.ok(EXTRACT_SYSTEM.includes('5. notWhen ='), '必须给出 notWhen 的填写判据')
  assert.ok(EXTRACT_SYSTEM.includes('6. corrects ='), '必须给出 corrects 的填写判据')
  for (const line of EXCLUDE) assert.ok(EXTRACT_SYSTEM.includes(line.trim()), `P0-2 排除清单必须在场：${line.slice(0, 20)}…`)
})

test('extractSession 端到端：mission 进提示词、occurredAt 落到 item（坏字段不丢条目）', async () => {
  const db = tmpDb()
  try {
    migrate(db)
    const store = new Store(db)
    const seen = []
    const llm = {
      stream(options) {
        seen.push(options)
        return (async function* () {
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              items: [
                { content: '决策：记忆库采用双时间维度', track: 'key', kind: 'decision', occurredAt: '2026-10-14' },
                { content: '踩坑：坏日期字段不该连累整条记忆', track: 'key', kind: 'pitfall', occurredAt: '上个月吧' },
              ],
            }),
          }
        })()
      },
    }
    const mission = '只保留技术决策与踩坑根因，忽略寒暄'
    const res = await extractSession({
      store,
      transcript: '用户: 记一下\n助手: 好',
      llm,
      route: { provider: 'p', model: 'm' },
      config: { ...EXTRACT_DEFAULTS, mission },
      enqueue: () => ({ status: 'queued' }),
    })
    assert.equal(res.ok, true)
    assert.equal(seen.length, 1)
    assert.ok(seen[0].system.startsWith(EXTRACT_SYSTEM), 'base 提示词仍在最前')
    assert.ok(seen[0].system.includes(mission), 'config.mission 必须真的拼进抽取提示')
    assert.equal(res.items.length, 2, '坏 occurredAt 不得丢条目')
    assert.deepEqual(
      res.items.map((i) => i.occurredAt),
      [DATE_ONLY_MS, null],
    )

    // mission 缺省时提示词回到 base（逐字一致），不因改造引入额外注入
    seen.length = 0
    const res2 = await extractSession({
      store,
      transcript: '用户: 再来一轮\n助手: 好',
      llm,
      route: { provider: 'p', model: 'm' },
      config: { ...EXTRACT_DEFAULTS },
      enqueue: () => ({ status: 'queued' }),
    })
    assert.equal(res2.ok, true)
    assert.equal(seen[0].system, EXTRACT_SYSTEM, 'mission 为空时抽取提示必须与改造前逐字一致')
    assert.deepEqual(res2.items.map((i) => i.occurredAt), [DATE_ONLY_MS, null])
  } finally {
    closeDb(db)
  }
})
