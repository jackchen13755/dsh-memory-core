/**
 * P0 恢复入口（tools / HTTP API / CLI）：action=restore 支持 version 与 reason，archive 走 lifecycle 并进过时通告 outbox；
 * 失败回执明确（历史版本不存在 / 未找到条目）且不改变状态。全部临时库。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installApi } from '../lib/api.js'
import { closeDb, migrate, openDb } from '../lib/db.js'
import { readOutbox } from '../lib/obsolete-notices.js'
import { PromptManager } from '../lib/prompts.js'
import { Recall } from '../lib/recall.js'
import { SkillManager } from '../lib/skills.js'
import { Store } from '../lib/store.js'
import { TodoManager } from '../lib/todos.js'
import { buildTools } from '../lib/tools.js'

const BIN = fileURLToPath(new URL('../bin/mem.js', import.meta.url))

function seedUnit(store) {
  const created = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '第一版正文：橙子部署流程说明。', origin: 'tool' })
  const edited = store.updateUnit(created.id, { content: '第二版正文：橙子部署流程已更新。', reason: '编辑一次', editedBy: 'user' })
  assert.equal(edited.ok, true)
  assert.equal(store.getUnit(created.id).version, 2)
  return created.id
}

function toolsFixture() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-restore-tool-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const recall = new Recall(store)
  const tools = buildTools({ store, recall, host: {}, config: {}, runtime: { writer: {} } })
  return {
    db,
    store,
    update: tools.find((t) => t.name === 'mem_update'),
    exec: { agent: { session: { id: 's-restore', header: { cwd: null } } } },
  }
}

test('mem_update 工具：archive 入 outbox；restore+version 恢复正文并 bump 版本；错误版本不改状态；状态-only restore', async () => {
  const { db, store, update, exec } = toolsFixture()
  const id = seedUnit(store)

  const archived = await update.execute({ id, action: 'archive', reason: '手工归档测试' }, exec)
  assert.equal(archived.ok, true)
  assert.equal(store.getUnit(id).status, 'archived')
  assert.ok(readOutbox(store).some((e) => e.unitId === id), 'archive 必须进入过时通告 outbox')

  const badVersion = await update.execute({ id, action: 'restore', version: 999 }, exec)
  assert.equal(badVersion.ok, false)
  assert.match(badVersion.text, /历史版本不存在/)
  assert.equal(store.getUnit(id).status, 'archived', '版本不存在不得改变 status')
  assert.equal(store.getUnit(id).version, 2)
  assert.equal(store.getUnit(id).content, '第二版正文：橙子部署流程已更新。')

  for (const version of [0, -1, 1.5, '1x']) {
    const bad = await update.execute({ id, action: 'restore', version }, exec)
    assert.equal(bad.ok, false, `version=${String(version)} 应拒绝`)
    assert.equal(store.getUnit(id).status, 'archived')
    assert.equal(store.getUnit(id).version, 2)
  }

  const restored = await update.execute({ id, action: 'restore', version: 1, reason: '回滚到第一版' }, exec)
  assert.equal(restored.ok, true)
  const after = store.getUnit(id)
  assert.equal(after.status, 'active')
  assert.equal(after.content, '第一版正文：橙子部署流程说明。')
  assert.equal(after.version, 3, '恢复正文后 version++')
  assert.match(restored.text, /正文已恢复到 v1/)
  const hist2 = store.db.prepare('SELECT content, edited_by, reason FROM unit_history WHERE id = ? AND version = 2').get(id)
  assert.equal(hist2.content, '第二版正文：橙子部署流程已更新。', '旧当前正文进 history')
  assert.equal(hist2.edited_by, 'model')
  assert.equal(hist2.reason, '回滚到第一版')

  // 状态-only restore：不改正文与 version
  await update.execute({ id, action: 'archive', reason: '再归档' }, exec)
  const statusOnly = await update.execute({ id, action: 'restore' }, exec)
  assert.equal(statusOnly.ok, true)
  const afterStatusOnly = store.getUnit(id)
  assert.equal(afterStatusOnly.status, 'active')
  assert.equal(afterStatusOnly.version, 3, '状态恢复不 bump 正文 version')
  assert.equal(afterStatusOnly.content, '第一版正文：橙子部署流程说明。')

  // 不存在 id：明确回执
  const missingArchive = await update.execute({ id: 'deadbeef', action: 'archive' }, exec)
  assert.equal(missingArchive.ok, false)
  assert.match(missingArchive.text, /未找到条目/)
  const missingRestore = await update.execute({ id: 'deadbeef', action: 'restore', version: 1 }, exec)
  assert.equal(missingRestore.ok, false)
  assert.match(missingRestore.text, /未找到条目/)
  closeDb(db)
})

function apiHarness() {
  const root = mkdtempSync(join(tmpdir(), 'memcore-restore-api-'))
  const db = openDb(join(root, 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const recall = new Recall(store)
  const routes = []
  const ctx = { inject: (_deps, cb) => cb({ webServer: { register: (r) => (routes.push(r), () => {}) } }) }
  installApi(ctx, {
    store,
    recall,
    prompts: new PromptManager(store),
    todos: new TodoManager(store),
    skills: new SkillManager(store, { dir: join(root, 'skills') }),
    ledger: { snapshot: () => ({ totals: {} }) },
    runtime: { writer: {} },
    host: { version: '0.1.5-rc.1', supported: '>=0.1.5-rc.1', compatible: true, caps: {} },
    config: {},
  })
  const call = async (method, url, body = null) => {
    const chunks = body ? [Buffer.from(JSON.stringify(body))] : []
    const req = {
      method,
      url,
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c
      },
    }
    let status = 0
    let payload = ''
    const res = { writeHead(code) { status = code }, end(text) { payload = text } }
    await routes[0].handler(req, res)
    return { status, json: payload ? JSON.parse(payload) : null }
  }
  return { db, store, call }
}

test('HTTP /memory/update：archive 入 outbox；restore 支持 body.version/reason；错误映射 400/404', async () => {
  const h = apiHarness()
  const id = seedUnit(h.store)

  const archived = await h.call('POST', '/memory-core/api/memory/update', { id, action: 'archive', reason: '面板归档' })
  assert.equal(archived.status, 200)
  assert.equal(archived.json.ok, true)
  assert.equal(h.store.getUnit(id).status, 'archived')
  assert.ok(readOutbox(h.store).some((e) => e.unitId === id))

  const bad = await h.call('POST', '/memory-core/api/memory/update', { id, action: 'restore', version: 999 })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.ok, false)
  assert.match(bad.json.message, /历史版本不存在/)
  assert.equal(h.store.getUnit(id).status, 'archived', '失败不改状态')
  assert.equal(h.store.getUnit(id).version, 2)
  for (const version of [0, -1, 1.5, '1x']) {
    const r = await h.call('POST', '/memory-core/api/memory/update', { id, action: 'restore', version })
    assert.equal(r.status, 400, `version=${String(version)} 应 400`)
    assert.equal(h.store.getUnit(id).version, 2)
  }

  const restored = await h.call('POST', '/memory-core/api/memory/update', { id, action: 'restore', version: 1, reason: '面板回滚' })
  assert.equal(restored.status, 200)
  assert.equal(restored.json.ok, true)
  assert.equal(restored.json.restoredVersion, 1)
  assert.equal(restored.json.version, 3)
  assert.equal(restored.json.status, 'active')
  assert.equal(h.store.getUnit(id).content, '第一版正文：橙子部署流程说明。')
  assert.equal(h.store.getUnit(id).version, 3)
  assert.equal(h.store.db.prepare('SELECT reason FROM unit_history WHERE id = ? AND version = 2').get(id).reason, '面板回滚')

  // 缺 id → 404；缺失条目 → 404
  const noId = await h.call('POST', '/memory-core/api/memory/update', { action: 'restore' })
  assert.equal(noId.status, 400)
  const missingArchive = await h.call('POST', '/memory-core/api/memory/update', { id: 'deadbeef', action: 'archive' })
  assert.equal(missingArchive.status, 404)
  const missingRestore = await h.call('POST', '/memory-core/api/memory/update', { id: 'deadbeef', action: 'restore', version: 1 })
  assert.equal(missingRestore.status, 404)
  assert.match(missingRestore.json.message, /未找到条目/)

  // 状态-only restore 仍可用（version 省略）
  await h.call('POST', '/memory-core/api/memory/update', { id, action: 'archive' })
  const statusOnly = await h.call('POST', '/memory-core/api/memory/update', { id, action: 'restore' })
  assert.equal(statusOnly.status, 200)
  assert.equal(h.store.getUnit(id).status, 'active')
  assert.equal(h.store.getUnit(id).version, 3)
  assert.equal(h.store.getUnit(id).content, '第一版正文：橙子部署流程说明。')
  closeDb(h.db)
})

test('CLI update：archive 入 outbox；restore --version；非法版本/缺失 id 非零退出且状态不变', () => {
  const root = mkdtempSync(join(tmpdir(), 'memcore-restore-cli-'))
  const dbPath = join(root, 'mem.db')
  let db = openDb(dbPath)
  migrate(db)
  let store = new Store(db)
  const id = seedUnit(store)
  closeDb(db)

  const run = (args) => spawnSync(process.execPath, [BIN, 'update', ...args], { encoding: 'utf8' })
  const reopen = () => {
    db = openDb(dbPath)
    migrate(db)
    store = new Store(db)
  }

  const archived = run([id, '--db', dbPath, '--action', 'archive', '--reason', 'CLI 归档'])
  assert.equal(archived.status, 0, archived.stderr)
  reopen()
  assert.equal(store.getUnit(id).status, 'archived')
  assert.ok(readOutbox(store).some((e) => e.unitId === id), 'CLI archive 入 outbox')
  closeDb(db)

  const restored = run([id, '--db', dbPath, '--action', 'restore', '--version', '1', '--reason', 'CLI 回滚'])
  assert.equal(restored.status, 0, restored.stderr)
  assert.match(restored.stdout, /正文恢复到 v1/)
  reopen()
  assert.equal(store.getUnit(id).status, 'active')
  assert.equal(store.getUnit(id).content, '第一版正文：橙子部署流程说明。')
  assert.equal(store.getUnit(id).version, 3)
  assert.equal(store.db.prepare('SELECT reason FROM unit_history WHERE id = ? AND version = 2').get(id).reason, 'CLI 回滚')
  closeDb(db)

  // 归档后再用不存在版本恢复：非零退出、仍归档、版本与正文不变
  assert.equal(run([id, '--db', dbPath, '--action', 'archive']).status, 0)
  const bad = run([id, '--db', dbPath, '--action', 'restore', '--version', '999'])
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /历史版本不存在/)
  reopen()
  assert.equal(store.getUnit(id).status, 'archived')
  assert.equal(store.getUnit(id).version, 3)
  assert.equal(store.getUnit(id).content, '第一版正文：橙子部署流程说明。')
  closeDb(db)

  const missing = run(['deadbeef', '--db', dbPath, '--action', 'restore', '--version', '1'])
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /未找到条目/)

  const missingArchive = run(['deadbeef', '--db', dbPath, '--action', 'archive'])
  assert.notEqual(missingArchive.status, 0)
  assert.match(missingArchive.stderr, /未找到条目/)
})
