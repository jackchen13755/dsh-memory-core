import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { closeDb, migrate, openDb } from '../lib/db.js'
import { projectHash, sha1 } from '../lib/paths.js'
import { applyRemapPlan, buildRemapPlan } from '../lib/scope-remap.js'
import { Store } from '../lib/store.js'

const T0 = 1_700_000_000_000

/** 一次性沙箱：临时库 + 临时 Markdown 根 + 临时备份目录，跑完连库一起清掉。 */
function withSandbox(fn) {
  const root = mkdtempSync(join(tmpdir(), 'memcore-remap-'))
  const dbFile = join(root, 'mem.db')
  const db = openDb(dbFile)
  migrate(db)
  const memoriesDir = join(root, 'memories')
  mkdirSync(join(memoriesDir, 'projects'), { recursive: true })
  const sandbox = { root, db, dbFile, memoriesDir, backupDir: join(root, 'backups') }
  try {
    return fn(sandbox)
  } finally {
    closeDb(db)
    rmSync(root, { recursive: true, force: true })
  }
}

/** 建两个目录（同名或不同名由 basename 决定）：旧 cwd 不需要存在，新 cwd 必须存在。 */
function makeCwds(root, oldBase, newBase = oldBase) {
  const oldCwd = join(root, 'old', oldBase)
  const newCwd = join(root, 'new', newBase)
  mkdirSync(newCwd, { recursive: true })
  return { oldCwd, newCwd, oldScope: `project:${projectHash(oldCwd)}`, newScope: `project:${projectHash(newCwd)}` }
}

function addUnit(store, { scope, content, track = 'project', createdAt = T0 }) {
  const res = store.insertUnit({ track, scope, content, createdAt })
  assert.equal(res.inserted, true, '测试前置：条目应插入成功')
  return res.id
}

function addTodo(db, id, scope) {
  db.prepare("INSERT INTO todos (id, track, scope, content, created_at, updated_at) VALUES (?, 'project', ?, ?, ?, ?)").run(
    id,
    scope,
    '一条项目待办',
    T0,
    T0,
  )
}

function addSession(db, id, scope) {
  db.prepare('INSERT INTO sessions (id, scope) VALUES (?, ?)').run(id, scope)
}

function addProject(db, hash, cwd) {
  db.prepare('INSERT INTO projects (hash, cwd, remote, label, updated_at) VALUES (?, ?, ?, ?, ?)').run(
    hash,
    cwd,
    null,
    basename(cwd),
    T0,
  )
}

function addSuggestion(db, id, scope) {
  db.prepare('INSERT INTO suggestions (id, kind, payload, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    'memory',
    JSON.stringify({ content: '待确认的一条', track: 'project', scope }),
    T0,
  )
}

const count = (db, sql, ...params) => Number(db.prepare(sql).get(...params).n)

/** 库的"指纹"：dry-run 前后必须一模一样。 */
function fingerprint(db) {
  return {
    units: count(db, 'SELECT COUNT(*) AS n FROM units'),
    todos: count(db, 'SELECT COUNT(*) AS n FROM todos'),
    sessions: count(db, 'SELECT COUNT(*) AS n FROM sessions'),
    projects: count(db, 'SELECT COUNT(*) AS n FROM projects'),
    changes: count(db, 'SELECT COUNT(*) AS n FROM changes'),
    scopes: db.prepare('SELECT scope FROM units ORDER BY scope').all().map((r) => r.scope),
  }
}

const errorOf = (plan, code) => plan.issues.find((i) => i.level === 'error' && (!code || i.code === code))

test('dry-run：计划正确但库一点没动', () =>
  withSandbox(({ db, dbFile, memoriesDir, root }) => {
    const { oldCwd, newCwd, oldScope } = makeCwds(root, 'proj')
    const store = new Store(db)
    addUnit(store, { scope: oldScope, content: '旧项目的一条记忆' })
    addTodo(db, 't1', oldScope)
    addSession(db, 'sess1', oldScope)
    const before = fingerprint(db)

    const plan = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile })
    assert.equal(errorOf(plan), undefined)
    assert.equal(plan.pairs.length, 1)
    assert.equal(plan.pairs[0].units, 1)
    assert.equal(plan.pairs[0].todos, 1)
    assert.equal(plan.pairs[0].sessions, 1)
    assert.deepEqual(fingerprint(db), before, 'dry-run 不得写库')
  }))

test('单映射：units/todos/sessions/projects/suggestions 全部迁到新 scope，并先备份', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir, root }) => {
    const { oldCwd, newCwd, oldScope, newScope } = makeCwds(root, 'proj')
    const oldHash = projectHash(oldCwd)
    const newHash = projectHash(newCwd)
    const store = new Store(db)
    addUnit(store, { scope: oldScope, content: '约定一：统一用 cross_project 封装' })
    addUnit(store, { scope: oldScope, content: '约定二：底部按钮用 FooterButton' })
    addTodo(db, 't1', oldScope)
    addSession(db, 'sess1', oldScope)
    addProject(db, oldHash, oldCwd)
    addSuggestion(db, 'sug1', oldScope)
    const changesBefore = count(db, 'SELECT COUNT(*) AS n FROM changes')

    const plan = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile })
    assert.equal(errorOf(plan), undefined)
    const result = applyRemapPlan({
      db,
      plan,
      backupDir,
      now: new Date(2026, 0, 2, 3, 4, 5),
      dbFile,
    })

    assert.equal(result.skipped, undefined)
    assert.equal(result.applied.units, 2)
    assert.equal(result.applied.todos, 1)
    assert.equal(result.applied.sessions, 1)
    assert.equal(result.applied.projects, 2, '删旧行 + upsert 新行')
    assert.equal(result.applied.suggestions, 1)
    assert.equal(result.applied.duplicateRowsDeleted, 0)

    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM units WHERE scope = ?', newScope), 2)
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM units WHERE scope = ?', oldScope), 0)
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM todos WHERE scope = ?', newScope), 1)
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM sessions WHERE scope = ?', newScope), 1)

    const project = db.prepare('SELECT * FROM projects WHERE hash = ?').get(newHash)
    assert.equal(project.cwd, newCwd)
    assert.equal(project.label, basename(newCwd))
    assert.equal(project.remote, null, '临时目录没有 git remote，应留 null')
    assert.equal(db.prepare('SELECT hash FROM projects WHERE hash = ?').get(oldHash), undefined)

    const payload = JSON.parse(db.prepare('SELECT payload FROM suggestions WHERE id = ?').get('sug1').payload)
    assert.equal(payload.scope, newScope)
    assert.equal(payload.content, '待确认的一条', 'payload 其它字段必须原样保留')

    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM changes'), changesBefore, 'changes.payload 是事件日志，不得改写')

    // 备份：文件名带时间戳、可打开、内容是**迁移前**的快照
    assert.equal(result.backupPath, join(backupDir, 'mem-pre-remap-20260102030405.db'))
    assert.ok(existsSync(result.backupPath))
    const backup = openDb(result.backupPath)
    try {
      assert.equal(count(backup, 'SELECT COUNT(*) AS n FROM units WHERE scope = ?', oldScope), 2, '备份应是迁移前的数据')
    } finally {
      closeDb(backup)
    }
  }))

test('唯一索引冲突：同 content_hash+track 两条只留 updated_at 较新的，删掉的条数如实记账', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir, root }) => {
    const { oldCwd, newCwd, oldScope, newScope } = makeCwds(root, 'proj')
    const store = new Store(db)
    const keepId = addUnit(store, { scope: oldScope, content: '同一条约定', createdAt: T0 + 2000 })
    const dropId = addUnit(store, { scope: newScope, content: '同一条约定', createdAt: T0 + 1000 })
    assert.equal(db.prepare('SELECT content_hash FROM units WHERE id = ?').get(keepId).content_hash, sha1('同一条约定'))

    const plan = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile })
    assert.equal(plan.pairs[0].duplicates, 1)
    assert.deepEqual(plan.deletes.units, [dropId], '应删目标 scope 里较旧的那条')
    assert.equal(plan.pairs[0].units, 1)

    const result = applyRemapPlan({ db, plan, backupDir, dbFile })
    assert.equal(result.applied.duplicateRowsDeleted, 1)
    assert.equal(result.applied.units, 1)

    const rows = db.prepare('SELECT id, scope, updated_at FROM units').all()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, keepId)
    assert.equal(rows[0].scope, newScope)
    assert.equal(Number(rows[0].updated_at), T0 + 2000, '保留的是较新那条，且 updated_at 不被搬迁改写')
  }))

test('newCwd 不存在：计划里是 error，apply 拒绝执行且库未改动', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir, root }) => {
    const { oldCwd } = makeCwds(root, 'proj')
    const store = new Store(db)
    addUnit(store, { scope: `project:${projectHash(oldCwd)}`, content: '旧项目的一条记忆' })
    const before = fingerprint(db)

    const plan = buildRemapPlan({
      db,
      mappings: [{ oldCwd, newCwd: join(root, 'nope', 'proj') }],
      memoriesDir,
      dbFile,
    })
    const error = errorOf(plan, 'new-cwd-missing')
    assert.ok(error, '应报 new-cwd-missing')
    assert.match(error.message, /--scope/, '错误要说出下一步（没有 cwd 就用 --scope）')

    assert.throws(
      () => applyRemapPlan({ db, plan, backupDir, dbFile }),
      /拒绝执行/,
      '有 error 的计划必须拒绝执行',
    )
    assert.deepEqual(fingerprint(db), before)
  }))

test('basename 不同：默认拒绝，加 allowRename 才放行', () =>
  withSandbox(({ db, dbFile, memoriesDir, root }) => {
    const { oldCwd, newCwd, oldScope } = makeCwds(root, 'alpha', 'beta')
    const store = new Store(db)
    addUnit(store, { scope: oldScope, content: '旧项目的一条记忆' })

    const denied = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile })
    assert.ok(errorOf(denied, 'rename-not-allowed'))
    assert.throws(() => applyRemapPlan({ db, plan: denied, dbFile }), /拒绝执行/)

    const allowed = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, allowRename: true, dbFile })
    assert.equal(errorOf(allowed), undefined, '加 --allow-rename 后不应再有 error')
    assert.equal(allowed.pairs.length, 1)
  }))

test('Markdown 合并：目标文件已存在时追加而不是覆盖，空旧目录被清掉', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir, root }) => {
    const { oldCwd, newCwd, oldScope, newScope } = makeCwds(root, 'proj')
    const oldHash = projectHash(oldCwd)
    const newHash = projectHash(newCwd)
    const store = new Store(db)
    addUnit(store, { scope: oldScope, content: '旧项目的一条记忆' })

    const oldDir = join(memoriesDir, 'projects', oldHash)
    const newDir = join(memoriesDir, 'projects', newHash)
    mkdirSync(oldDir, { recursive: true })
    mkdirSync(newDir, { recursive: true })
    writeFileSync(join(oldDir, 'MEMORY.md'), '旧项目记忆 A\n', 'utf8')
    writeFileSync(join(oldDir, 'KEY.md'), '旧项目 KEY\n', 'utf8')
    writeFileSync(join(newDir, 'MEMORY.md'), '既有记忆 B\n', 'utf8')

    const plan = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile })
    assert.equal(plan.markdown.length, 1)
    const actions = Object.fromEntries(plan.markdown[0].files.map((f) => [f.name, f.action]))
    assert.deepEqual(actions, { 'MEMORY.md': 'append', 'KEY.md': 'move' })

    const result = applyRemapPlan({ db, plan, backupDir, dbFile })
    assert.equal(result.applied.markdownMoved, 2)
    assert.equal(result.applied.markdownAppended, 1)

    const merged = readFileSync(join(newDir, 'MEMORY.md'), 'utf8')
    assert.ok(merged.startsWith('既有记忆 B'), '目标原有内容必须在最前面（没有覆盖）')
    assert.ok(merged.includes('旧项目记忆 A'), '旧文件内容要追加进来')
    assert.ok(merged.includes('\n\n'), '两段之间应留一个空行')
    assert.equal(merged, '既有记忆 B\n\n旧项目记忆 A\n')
    assert.equal(readFileSync(join(newDir, 'KEY.md'), 'utf8'), '旧项目 KEY\n', '不存在的目标直接搬过去')
    assert.equal(existsSync(join(oldDir, 'MEMORY.md')), false, '搬完源文件应删除')
    assert.equal(existsSync(oldDir), false, '搬空的旧目录应删除')

    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM units WHERE scope = ?', newScope), 1)
  }))

test('Markdown 旧目录只剩空壳：dry-run 说要清理，apply 真的清掉（不会被 work===0 提前跳过）', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir, root }) => {
    const { oldCwd, newCwd } = makeCwds(root, 'proj')
    const oldHash = projectHash(oldCwd)
    mkdirSync(join(memoriesDir, 'projects', oldHash), { recursive: true })

    const plan = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile })
    assert.equal(plan.markdown.length, 1)
    assert.deepEqual(plan.markdown[0].files, [])

    const result = applyRemapPlan({ db, plan, backupDir, dbFile })
    assert.equal(result.skipped, undefined, '空目录清理也是一件要做的事')
    assert.equal(result.applied.markdownMoved, 0)
    assert.equal(existsSync(join(memoriesDir, 'projects', oldHash)), false, '空壳旧目录应被删掉')
  }))

test('幂等：连续 apply 两次，第二次 applied 全 0 且不再备份', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir, root }) => {
    const { oldCwd, newCwd, oldScope } = makeCwds(root, 'proj')
    const store = new Store(db)
    addUnit(store, { scope: oldScope, content: '旧项目的一条记忆' })
    addTodo(db, 't1', oldScope)
    const first = applyRemapPlan({
      db,
      plan: buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile }),
      backupDir,
      dbFile,
    })
    assert.equal(first.applied.units, 1)
    assert.ok(first.backupPath)

    const secondPlan = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile })
    assert.equal(secondPlan.pairs[0].units, 0, '旧 scope 已空')
    const second = applyRemapPlan({ db, plan: secondPlan, backupDir, dbFile })
    assert.equal(second.skipped, 'nothing-to-do')
    assert.equal(second.backupPath, null, '无事可做就不该再产备份')
    for (const [key, value] of Object.entries(second.applied)) assert.equal(value, 0, `${key} 应为 0`)
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM units WHERE scope = ?', `project:${projectHash(newCwd)}`), 1)
  }))

test('scopeMappings：没有 cwd 的脏 scope（s360-mobile）也能迁；新 scope 必须以 project: 开头', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir, root }) => {
    const { newScope } = makeCwds(root, 'proj')
    const store = new Store(db)
    addUnit(store, { scope: 's360-mobile', content: '前端项目的一条约定', track: 'key' })
    addSession(db, 'sess-dirty', 's360-mobile')

    const bad = buildRemapPlan({ db, scopeMappings: [{ oldScope: 's360-mobile', newScope: 'nope' }], memoriesDir, dbFile })
    assert.ok(errorOf(bad, 'bad-new-scope'))

    const dup = buildRemapPlan({
      db,
      scopeMappings: [
        { oldScope: 's360-mobile', newScope },
        { oldScope: 's360-mobile', newScope: 'project:deadbeef0000' },
      ],
      memoriesDir,
      dbFile,
    })
    assert.ok(errorOf(dup, 'duplicate-old-scope'), '同一个旧 scope 给两个目标必须报错')

    const plan = buildRemapPlan({ db, scopeMappings: [{ oldScope: 's360-mobile', newScope }], memoriesDir, dbFile })
    assert.equal(errorOf(plan), undefined)
    assert.equal(plan.pairs[0].units, 1)
    assert.equal(plan.pairs[0].sessions, 1)

    const result = applyRemapPlan({ db, plan, backupDir, dbFile })
    assert.equal(result.applied.units, 1)
    assert.equal(result.applied.sessions, 1)
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM units WHERE scope = 's360-mobile'"), 0)
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM units WHERE scope = ?', newScope), 1)
  }))

test('空 mappings：计划为空、不报错、apply 是安全的 no-op', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir }) => {
    const plan = buildRemapPlan({ db, mappings: [], scopeMappings: [], memoriesDir, dbFile })
    assert.deepEqual(plan.pairs, [])
    assert.deepEqual(plan.issues, [])
    assert.deepEqual(plan.markdown, [])
    assert.equal(plan.summary.pairs, 0)

    const result = applyRemapPlan({ db, plan, backupDir, dbFile })
    assert.equal(result.skipped, 'nothing-to-do')
    assert.equal(result.backupPath, null)
    for (const [key, value] of Object.entries(result.applied)) assert.equal(value, 0, `${key} 应为 0`)
  }))

test('P1：删重复行必须同步删 units_fts —— 否则孤儿索引行会让下一次写入 constraint failed', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir, root }) => {
    const { oldCwd, newCwd, oldScope, newScope } = makeCwds(root, 'proj')
    const store = new Store(db)
    // 关键：被删的那条必须是 rowid **最大**的一行 —— SQLite 删掉末尾行后会把这个 rowid 分给下一次插入，
    // 孤儿 FTS 行才会真的被复用；否则这个缺陷在测试里永远不显形。
    const keepId = addUnit(store, { scope: newScope, content: '同一条约定', createdAt: T0 + 1000 })
    const dropId = addUnit(store, { scope: oldScope, content: '同一条约定', createdAt: T0 })
    const maxRowid = Number(db.prepare('SELECT MAX(rowid) AS m FROM units').get().m)
    assert.equal(Number(db.prepare('SELECT rowid FROM units WHERE id = ?').get(dropId).rowid), maxRowid, '前置：被删行应是最大 rowid')

    const plan = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile })
    assert.deepEqual(plan.deletes.units, [dropId], '旧的（updated_at 较小）那条被删')
    const result = applyRemapPlan({ db, plan, backupDir, dbFile })
    assert.equal(result.applied.duplicateRowsDeleted, 1)
    assert.equal(db.prepare('SELECT id FROM units').get().id, keepId, '保留的是目标侧较新那条')

    // ① 不能有孤儿索引行 ② units_fts 与 units 行数一致
    assert.equal(
      count(db, 'SELECT COUNT(*) AS n FROM units_fts WHERE rowid NOT IN (SELECT rowid FROM units)'),
      0,
      'units_fts 不得留孤儿行（本仓 FTS 无触发器、无 rebuild 命令，只能手工修）',
    )
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM units_fts'), count(db, 'SELECT COUNT(*) AS n FROM units'))

    // ③ 复用该 rowid 的下一次写入必须成功：有孤儿行时这里会 UNIQUE constraint failed，等于所有记忆写入全挂
    const created = new Store(db).insertUnit({ track: 'project', scope: newScope, content: 'P1 修复后的第一次写入' })
    assert.equal(created.inserted, true, '删重复行之后，Store.insertUnit 必须还能写')
  }))

test('P2：只剩"删重复行"这一件事时也必须执行（不能被 work===0 判成无事可做）', () =>
  withSandbox(({ db, dbFile, memoriesDir, backupDir, root }) => {
    const { oldCwd, newCwd, oldScope, newScope } = makeCwds(root, 'proj')
    const store = new Store(db)
    addUnit(store, { scope: newScope, content: '同一条约定', createdAt: T0 + 1000 }) // 目标侧较新，保留
    const dropId = addUnit(store, { scope: oldScope, content: '同一条约定', createdAt: T0 }) // 旧侧较旧，删除
    addProject(db, projectHash(newCwd), newCwd) // 新项目行已存在、旧行本就不存在 → projects 无事可做

    const plan = buildRemapPlan({ db, mappings: [{ oldCwd, newCwd }], memoriesDir, dbFile })
    assert.equal(plan.pairs[0].units, 0, '旧 scope 里没有要搬的行')
    assert.equal(plan.pairs[0].todos, 0)
    assert.equal(plan.pairs[0].sessions, 0)
    assert.deepEqual(plan.deletes.units, [dropId], '只剩"删这条"一件活')

    const result = applyRemapPlan({ db, plan, backupDir, dbFile })
    assert.notEqual(result.skipped, 'nothing-to-do', '有删除任务就不能当无事可做（否则永远清不掉）')
    assert.equal(result.applied.duplicateRowsDeleted, 1)
    assert.ok(result.backupPath, '真要写库就必须先备份')
    assert.equal(db.prepare('SELECT id FROM units WHERE id = ?').get(dropId), undefined, '旧行确实被删掉')
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM units'), 1)
  }))

test('CLI：remap-scope --help 退出码 0 且列出关键参数', () => {
  const bin = fileURLToPath(new URL('../bin/mem.js', import.meta.url))
  const res = spawnSync(process.execPath, [bin, 'remap-scope', '--help'], { encoding: 'utf8' })
  assert.equal(res.status, 0, `--help 应退出码 0（stderr: ${res.stderr}）`)
  assert.match(res.stdout, /--map/)
  assert.match(res.stdout, /--scope/)
  assert.match(res.stdout, /--apply/)
  assert.match(res.stdout, /--allow-rename/)
})
