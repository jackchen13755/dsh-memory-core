/**
 * m12：sync 导入 units 对提纯新列（not_when / corrects_id）的向后兼容语义：
 *   - 旧设备日志缺键 → 保留本地值（含本地 NULL）；
 *   - 键在且为 null → 清空本地值；
 *   - 键在且有值 → 覆盖；
 *   - 正常双机往返透传；同 lamport 冲突双留路径同样携带新列。
 * 一律临时库/临时 changes 目录。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { deriveEntryId, sha1 } from '../../lib/paths.js'
import { Store } from '../../lib/store.js'
import { SyncEngine } from '../../lib/sync.js'

function localDevice(root) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-syncnew-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  store.setMeta('device_id', 'devLocal')
  store.device = 'devLocal'
  const dir = join(root, 'changes')
  const engine = new SyncEngine(store, { dir })
  return { db, store, engine, dir }
}

function writeRemoteLines(root, device, lines) {
  const dir = join(root, 'changes')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `changes-${device}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8')
}

/** 构造一条远端 unit upsert 行（基于本地当前行改 lamport；可选改内容/新列/缺键）。 */
function remoteUnitLine(store, id, { device = 'devRemote', lamport, content, not_when, corrects_id, omitNewCols = false }) {
  const row = store.getUnit(id)
  const next = { ...row, lamport, updated_at: Number(row.updated_at ?? Date.now()) + 1 }
  if (content !== undefined) {
    next.content = content
    next.content_hash = sha1(content)
  }
  if (omitNewCols) {
    delete next.not_when
    delete next.corrects_id
  } else {
    next.not_when = not_when
    next.corrects_id = corrects_id
  }
  return { entity: 'unit', id, op: 'upsert', device, lamport, at: Date.now(), row: next }
}

test('sync 导入缺 not_when/corrects_id 键：保留本地值（含本地 NULL）', () => {
  const root = mkdtempSync(join(tmpdir(), 'memcore-syncnew-missing-'))
  const local = localDevice(root)
  const withValues = local.store.insertUnit({
    track: 'memory',
    scope: 'global',
    content: '同步新列：本地有值条目。',
    notWhen: '本地不适用条件',
    correctsId: 'abcd1234',
    origin: 'tool',
  })
  const withNulls = local.store.insertUnit({
    track: 'memory',
    scope: 'global',
    content: '同步新列：本地为空条目。',
    origin: 'tool',
  })
  const row1 = local.store.getUnit(withValues.id)
  const row2 = local.store.getUnit(withNulls.id)
  assert.equal(row1.not_when, '本地不适用条件')
  assert.equal(row1.corrects_id, 'abcd1234')
  assert.equal(row2.not_when, null)
  assert.equal(row2.corrects_id, null)

  writeRemoteLines(root, 'devRemote', [
    remoteUnitLine(local.store, withValues.id, { lamport: Number(row1.lamport) + 1, omitNewCols: true }),
    remoteUnitLine(local.store, withNulls.id, { lamport: Number(row2.lamport) + 1, omitNewCols: true }),
  ])
  const report = local.engine.importChanges()
  assert.equal(report.applied, 2, JSON.stringify(report))
  const a = local.store.getUnit(withValues.id)
  const b = local.store.getUnit(withNulls.id)
  assert.equal(a.not_when, '本地不适用条件', '旧设备日志缺键不得把本地 not_when 覆盖成 NULL')
  assert.equal(a.corrects_id, 'abcd1234', '旧设备日志缺键不得把本地 corrects_id 覆盖成 NULL')
  assert.equal(b.not_when, null)
  assert.equal(b.corrects_id, null)
  closeDb(local.db)
})

test('sync 导入键在 null → 清空本地值；键在有值 → 覆盖', () => {
  const root = mkdtempSync(join(tmpdir(), 'memcore-syncnew-null-'))
  const local = localDevice(root)
  const created = local.store.insertUnit({
    track: 'memory',
    scope: 'global',
    content: '同步新列：清空与覆盖条目。',
    notWhen: '初始本地条件',
    correctsId: 'abcd1234',
    origin: 'tool',
  })
  let row = local.store.getUnit(created.id)
  writeRemoteLines(root, 'devRemote', [
    remoteUnitLine(local.store, created.id, { lamport: Number(row.lamport) + 1, not_when: null, corrects_id: null }),
  ])
  let report = local.engine.importChanges()
  assert.equal(report.applied, 1, JSON.stringify(report))
  row = local.store.getUnit(created.id)
  assert.equal(row.not_when, null, '键在且为 null 必须清空（不能被保留本地值兜底吃掉）')
  assert.equal(row.corrects_id, null)

  writeRemoteLines(root, 'devRemote', [
    remoteUnitLine(local.store, created.id, { lamport: Number(row.lamport) + 1, not_when: '远端新条件', corrects_id: 'feed5678' }),
  ])
  report = local.engine.importChanges()
  assert.equal(report.applied, 1, JSON.stringify(report))
  row = local.store.getUnit(created.id)
  assert.equal(row.not_when, '远端新条件', '键在有值应覆盖本地')
  assert.equal(row.corrects_id, 'feed5678')
  closeDb(local.db)
})

test('sync 双机往返：not_when / corrects_id 随 unit upsert 正常传播', () => {
  const root = mkdtempSync(join(tmpdir(), 'memcore-syncnew-roundtrip-'))
  const a = localDevice(root)
  const bdb = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-syncnew-b-')), 'mem.db'))
  migrate(bdb)
  const bstore = new Store(bdb)
  bstore.setMeta('device_id', 'devB')
  bstore.device = 'devB'
  const b = { db: bdb, store: bstore, engine: new SyncEngine(bstore, { dir: join(root, 'changes') }) }
  const created = a.store.insertUnit({
    track: 'memory',
    scope: 'global',
    content: '双机往返：带提纯字段的条目。',
    notWhen: '仅当旧版 Node',
    correctsId: 'deadbeef',
    origin: 'tool',
  })
  a.engine.exportChanges()
  b.engine.exportChanges()
  const report = b.engine.importChanges()
  assert.equal(report.applied, 1, JSON.stringify(report))
  const remote = b.store.getUnit(created.id)
  assert.equal(remote.not_when, '仅当旧版 Node')
  assert.equal(remote.corrects_id, 'deadbeef')
  closeDb(a.db)
  closeDb(b.db)
})

test('同步冲突双留副本路径：副本同样携带远端 not_when / corrects_id，本地原条不变', () => {
  const root = mkdtempSync(join(tmpdir(), 'memcore-syncnew-conflict-'))
  const local = localDevice(root)
  const created = local.store.insertUnit({
    track: 'memory',
    scope: 'global',
    content: '冲突双留：本地版本正文。',
    notWhen: '本地条件',
    correctsId: 'local123',
    origin: 'tool',
  })
  const row = local.store.getUnit(created.id)
  const remoteContent = '冲突双留：对端版本正文。'
  const copyId = deriveEntryId('sync', remoteContent)
  writeRemoteLines(root, 'devRemote', [
    {
      entity: 'unit',
      id: created.id,
      op: 'upsert',
      device: 'devRemote',
      lamport: Number(row.lamport),
      at: Date.now(),
      row: {
        ...row,
        content: remoteContent,
        content_hash: sha1(remoteContent),
        tokens: '',
        not_when: '远端冲突条件',
        corrects_id: 'remote456',
      },
    },
  ])
  const report = local.engine.importChanges()
  assert.equal(report.conflicts, 1, JSON.stringify(report))
  const localRow = local.store.getUnit(created.id)
  assert.equal(localRow.content, '冲突双留：本地版本正文。')
  assert.equal(localRow.not_when, '本地条件')
  assert.equal(localRow.corrects_id, 'local123')
  const copy = local.store.getUnit(copyId)
  assert.ok(copy, '应生成冲突副本条目')
  assert.equal(copy.content, remoteContent)
  assert.equal(copy.not_when, '远端冲突条件', '冲突副本应带远端 not_when')
  assert.equal(copy.corrects_id, 'remote456', '冲突副本应带远端 corrects_id')
  closeDb(local.db)
})
