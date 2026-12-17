/**
 * 可移植性门禁：落到 scope='global' 且 track∈{user,memory} 的写入/采纳/提级，
 * 文本（content / meta.summary / meta.title / notWhen）不得包含来源项目 cwd 路径串。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installApi } from '../../lib/api.js'
import { closeDb, migrate, openDb } from '../../lib/db.js'
import { projectHash } from '../../lib/paths.js'
import { PromptManager } from '../../lib/prompts.js'
import { Recall } from '../../lib/recall.js'
import { approveReviewSuggestion } from '../../lib/review.js'
import { SkillManager } from '../../lib/skills.js'
import { Store } from '../../lib/store.js'
import { TodoManager } from '../../lib/todos.js'
import { buildTools } from '../../lib/tools.js'
import { approveSuggestion, checkPortability, findProjectPaths, rememberProjectCwd, writeMemory } from '../../lib/writer.js'

const CWD_A = '/tmp/memcore-portability-project-a'
const SCOPE_A = `project:${projectHash(CWD_A)}`
const CWD_B = '/tmp/memcore-portability-project-b'
const BIN = fileURLToPath(new URL('../../bin/mem.js', import.meta.url))

function fixture({ seed = true } = {}) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-portability-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const recall = new Recall(store)
  if (seed) store.putProject({ hash: projectHash(CWD_A), cwd: CWD_A, label: 'proj-a' })
  return { db, store, recall }
}

function promotePayload(unit, proposed, reason = '跨项目复用') {
  return {
    unitId: unit.id,
    sourceId: unit.id,
    verdict: 'promote-suggest',
    reason,
    proposed,
    content: '',
    track: proposed.track,
    scope: 'global',
    kind: unit.kind,
    baseVersion: Number(unit.version),
    baseHash: unit.content_hash,
    origin: 'review',
  }
}

test('findProjectPaths / checkPortability：projects 表反查、尾斜杠与大小写规范化、来源不可解析不误拒', () => {
  const { db, store } = fixture()
  const paths = findProjectPaths(store, { sourceScope: SCOPE_A })
  assert.ok(paths.includes(CWD_A), `应从 projects 表反查到 cwd：${JSON.stringify(paths)}`)
  assert.ok(findProjectPaths(store, { sourceCwd: `${CWD_A}/` }).includes(CWD_A), '尾斜杠应被规范化掉')
  assert.ok(findProjectPaths(store, { sourceScope: 'project:ffffffffffff' }).includes(CWD_A), '未知 scope 也并入 projects 全表 cwd 兜底')

  const texts = (content) => ({ content, summary: null, title: null, notWhen: null })
  const reject = (content) => checkPortability({ store, texts: texts(content), sourceScope: SCOPE_A, targetTrack: 'memory', targetScope: 'global' })
  assert.equal(reject(`规范路径出现在正文：${CWD_A} 下`).ok, false)
  assert.equal(reject(`带尾斜杠：${CWD_A}/ 下`).ok, false, '文本中的尾斜杠同样命中')
  assert.equal(reject(`大小写不同：${CWD_A.toUpperCase()}`).ok, false, '大小写不敏感')
  const hit = reject(`summary 也要查`)
  assert.equal(hit.ok, true)
  const summaryHit = checkPortability({
    store,
    texts: { content: '干净正文内容', summary: `摘要里写了 ${CWD_A}`, title: null, notWhen: null },
    sourceScope: SCOPE_A,
    targetTrack: 'user',
    targetScope: 'global',
  })
  assert.equal(summaryHit.ok, false)
  assert.equal(summaryHit.reason, '含来源项目路径，不可跨项目提级')
  assert.ok(summaryHit.hits.includes(CWD_A))
  assert.equal(
    checkPortability({
      store,
      texts: { content: '干净正文', summary: null, title: `标题 ${CWD_A}`, notWhen: null },
      sourceScope: SCOPE_A,
      targetTrack: 'memory',
      targetScope: 'global',
    }).ok,
    false,
    'meta.title 也查',
  )
  assert.equal(
    checkPortability({
      store,
      texts: { content: '干净正文', summary: null, title: null, notWhen: `仅当目录是 ${CWD_A}` },
      sourceScope: SCOPE_A,
      targetTrack: 'memory',
      targetScope: 'global',
    }).ok,
    false,
    'notWhen 也查',
  )

  // 项目内 scope 放行；track 非 user/memory 放行；来源 cwd 解析不到不误拒
  assert.equal(checkPortability({ store, texts: texts(`正文 ${CWD_A}`), sourceScope: SCOPE_A, targetTrack: 'memory', targetScope: SCOPE_A }).ok, true)
  assert.equal(checkPortability({ store, texts: texts(`正文 ${CWD_A}`), sourceScope: SCOPE_A, targetTrack: 'key', targetScope: 'global' }).ok, true)
  assert.equal(
    checkPortability({ store, texts: texts('正文 /tmp/unrelated-elsewhere/x'), sourceScope: 'project:ffffffffffff', sourceCwd: null, targetTrack: 'memory', targetScope: 'global' }).ok,
    true,
    '含有路径文本但不在已知项目路径表里时不误拒',
  )
  assert.equal(checkPortability({ store, texts: texts(null), sourceScope: null, sourceCwd: null, targetTrack: 'memory', targetScope: 'global' }).ok, true)
  // 传入 sourceCwd 直接可用（projects 表无记录也行）
  assert.equal(checkPortability({ store, texts: texts(`见 /Users/someone/secret-proj/x`), sourceScope: null, sourceCwd: '/Users/someone/secret-proj/', targetTrack: 'user', targetScope: 'global' }).ok, false)
  // 过短路径（规范化后 <3）不作判据
  assert.equal(findProjectPaths(store, { sourceCwd: '/a/' }).includes('/a'), false, '过短路径不作判据')
  closeDb(db)
})

test('writeMemory：global user/memory 含来源 cwd 被拒（content/summary/title/notWhen），项目内与 clean 放行', () => {
  const { db, store, recall } = fixture()
  const base = { track: 'memory', kind: 'fact' }
  const rejects = [
    { content: `部署说明：所有脚本放在 ${CWD_A}/deploy 目录。` },
    { content: '干净正文内容一：摘要带路径。', summary: `项目在 ${CWD_A}/deploy` },
    { content: '干净正文内容二：标题带路径。', title: `标题 ${CWD_A}` },
    { content: '干净正文内容三：notWhen 带路径。', notWhen: `仅当目录是 ${CWD_A}` },
  ]
  for (const input of rejects) {
    const res = writeMemory({ store, recall, cwd: CWD_A, force: true, input: { ...base, ...input } })
    assert.equal(res.status, 'rejected', `应拒绝：${JSON.stringify(input)}`)
    assert.match(res.reason, /含来源项目路径/)
  }
  assert.equal(store.counts().units, 0, '被拒写入不落库')

  // clean 的 global memory 写入通过
  const okGlobal = writeMemory({ store, recall, cwd: CWD_A, force: true, input: { track: 'memory', kind: 'fact', content: '通用规则：提交前必须跑测试。' } })
  assert.equal(okGlobal.status, 'written')
  assert.equal(store.getUnit(okGlobal.id).scope, 'global')

  // 项目内记忆允许写路径（key track 默认落项目 scope）
  const okProject = writeMemory({
    store,
    recall,
    cwd: CWD_A,
    force: true,
    input: { track: 'key', kind: 'env', content: `本项目脚本位于 ${CWD_A}/scripts 目录。` },
  })
  assert.equal(okProject.status, 'written')
  assert.equal(store.getUnit(okProject.id).scope, SCOPE_A)

  // 来源 cwd 无法解析（cwd=null）时不误拒
  const okUnknown = writeMemory({ store, recall, cwd: null, force: true, input: { track: 'memory', kind: 'fact', content: '参考路径 /tmp/unrelated/notes.txt 的说明。' } })
  assert.equal(okUnknown.status, 'written')
  closeDb(db)
})

test('approveSuggestion：project 建议改轨到 memory/global 时路径在 content/summary/notWhen/title 均被拒且建议保持 pending', () => {
  const { db, store, recall } = fixture()
  // content 带路径（写队列时目标还是 project scope，允许）
  const qContent = writeMemory({
    store,
    recall,
    cwd: CWD_A,
    queueOnly: true,
    input: { track: 'key', kind: 'decision', content: `项目约定：部署目录固定为 ${CWD_A}/deploy。` },
  })
  assert.equal(qContent.status, 'queued')
  const rContent = approveSuggestion({ store, id: qContent.id, overrides: { track: 'memory' } })
  assert.equal(rContent.ok, false)
  assert.match(rContent.message, /含来源项目路径/)
  assert.equal(store.counts().units, 0)

  // summary 带路径
  const qSummary = writeMemory({
    store,
    recall,
    cwd: CWD_A,
    queueOnly: true,
    input: { track: 'key', kind: 'decision', content: '第二条项目约定正文（摘要含路径）。', summary: `摘要：${CWD_A}/deploy` },
  })
  const rSummary = approveSuggestion({ store, id: qSummary.id, overrides: { track: 'memory' } })
  assert.equal(rSummary.ok, false)
  assert.match(rSummary.message, /含来源项目路径/)

  // notWhen 带路径
  const qNotWhen = writeMemory({
    store,
    recall,
    cwd: CWD_A,
    queueOnly: true,
    input: { track: 'key', kind: 'decision', content: '第三条项目约定正文（notWhen 含路径）。', notWhen: `仅当工作目录为 ${CWD_A} 时` },
  })
  const rNotWhen = approveSuggestion({ store, id: qNotWhen.id, overrides: { track: 'memory' } })
  assert.equal(rNotWhen.ok, false)
  assert.match(rNotWhen.message, /含来源项目路径/)

  // title 带路径（手工构造 payload，模拟 meta.title 场景）
  store.insertSuggestion({
    id: 'sugg-title-path',
    kind: 'memory',
    target: 'memory',
    payload: {
      content: '第四条干净正文：标题里带项目路径。',
      track: 'memory',
      scope: SCOPE_A,
      cwd: CWD_A,
      kind: 'fact',
      meta: { summary: null, title: `项目标题 ${CWD_A}`, tags: [], alias: [], ent: [] },
      origin: 'tool',
    },
  })
  const rTitle = approveSuggestion({ store, id: 'sugg-title-path' })
  assert.equal(rTitle.ok, false)
  assert.match(rTitle.message, /含来源项目路径/)

  // 尾斜杠 / 大小写变体同样拒
  const qSlash = writeMemory({
    store,
    recall,
    cwd: CWD_A,
    queueOnly: true,
    input: { track: 'key', kind: 'fact', content: `第五条约定：路径带尾斜杠 ${CWD_A}/deploy 或大写 ${CWD_A.toUpperCase()}。` },
  })
  assert.equal(approveSuggestion({ store, id: qSlash.id, overrides: { track: 'memory' } }).ok, false)

  // 四个建议都还 pending，units 没变
  assert.equal(store.counts().units, 0)
  for (const id of [qContent.id, qSummary.id, qNotWhen.id, 'sugg-title-path', qSlash.id]) {
    assert.equal(store.db.prepare('SELECT status FROM suggestions WHERE id = ?').get(id).status, 'pending')
  }

  // 对照：不含路径的同类建议改轨到 memory/global 通过
  const qClean = writeMemory({
    store,
    recall,
    cwd: CWD_A,
    queueOnly: true,
    input: { track: 'key', kind: 'decision', content: '第六条通用约定：提交前必须跑测试。' },
  })
  const ok = approveSuggestion({ store, id: qClean.id, overrides: { track: 'memory' } })
  assert.equal(ok.ok, true)
  assert.equal(ok.track, 'memory')
  assert.equal(ok.scope, 'global')
  assert.equal(store.getUnit(ok.id).scope, 'global')

  // 项目内采纳（scope 仍是项目）含路径也放行
  const qProject = writeMemory({
    store,
    recall,
    cwd: CWD_A,
    queueOnly: true,
    input: { track: 'project', kind: 'fact', content: `项目内记录：脚本放在 ${CWD_A}/scripts。` },
  })
  const okProject = approveSuggestion({ store, id: qProject.id, overrides: { track: 'project' }, projectScope: SCOPE_A })
  assert.equal(okProject.ok, true)
  assert.equal(okProject.scope, SCOPE_A)
  closeDb(db)
})

test('review promote-suggest 批准同门禁：含来源项目路径拒绝且源条不变；合法提级到 global', () => {
  const { db, store } = fixture()
  const badInserted = store.insertUnit({
    track: 'key',
    scope: SCOPE_A,
    kind: 'decision',
    content: `项目部署约定：产物输出到 ${CWD_A}/dist 目录。`,
    origin: 'tool',
  })
  const badSrc = store.getUnit(badInserted.id)
  store.insertSuggestion({
    id: 'review-promote-bad',
    kind: 'memory-review',
    target: 'key',
    payload: promotePayload(badSrc, { track: 'memory', scope: 'global' }),
  })
  const bad = approveReviewSuggestion({ store, id: 'review-promote-bad' })
  assert.equal(bad.ok, false)
  assert.match(bad.message, /含来源项目路径|提级/)
  const badAfter = store.getUnit(badSrc.id)
  assert.equal(badAfter.track, 'key', '被拒提级不改 track')
  assert.equal(badAfter.scope, SCOPE_A, '被拒提级不改 scope')
  assert.equal(store.db.prepare('SELECT status FROM suggestions WHERE id = ?').get('review-promote-bad').status, 'pending')

  const goodInserted = store.insertUnit({
    track: 'key',
    scope: SCOPE_A,
    kind: 'decision',
    content: '通用协作约定：提交前必须跑全量测试并保持改动最小。',
    origin: 'tool',
  })
  const goodSrc = store.getUnit(goodInserted.id)
  store.insertSuggestion({
    id: 'review-promote-good',
    kind: 'memory-review',
    target: 'key',
    payload: promotePayload(goodSrc, { track: 'memory', scope: 'global' }),
  })
  const good = approveReviewSuggestion({ store, id: 'review-promote-good' })
  assert.equal(good.ok, true, good.message)
  const goodAfter = store.getUnit(goodSrc.id)
  assert.equal(goodAfter.track, 'memory')
  assert.equal(goodAfter.scope, 'global')
  closeDb(db)
})

test('findProjectPaths 并入 projects 全表 cwd；rememberProjectCwd 安全 no-op 与规范化写入', () => {
  const { db, store } = fixture({ seed: false })
  assert.equal(store.listProjects().length, 0)
  for (const bad of [null, undefined, '', '   ', '/a', '/a/', 123, {}]) {
    assert.equal(rememberProjectCwd(store, bad), false, `非法 cwd 应 no-op：${String(bad)}`)
  }
  assert.equal(store.listProjects().length, 0)
  assert.equal(rememberProjectCwd(store, `${CWD_A}/`), true)
  const row = store.db.prepare('SELECT hash, cwd FROM projects WHERE cwd = ?').get(CWD_A)
  assert.ok(row, '应写入规范化后的 cwd（去尾斜杠）')
  assert.equal(row.hash, projectHash(`${CWD_A}/`), 'hash 与 scopeForProject({cwd: raw}) 同口径')
  store.putProject({ hash: projectHash(CWD_B), cwd: `${CWD_B}/` })

  // sourceScope 的 hash 不在表里 / 未传 sourceCwd：projects 全表兜底照样拦住已知项目路径
  const paths = findProjectPaths(store, { sourceScope: 'project:ffffffffffff', sourceCwd: null })
  assert.ok(paths.includes(CWD_A) && paths.includes(CWD_B), `全表兜底应含所有已知项目路径：${JSON.stringify(paths)}`)
  const blocked = checkPortability({
    store,
    texts: { content: `跨项目引用 ${CWD_B}/deploy 目录。`, summary: null, title: null, notWhen: null },
    sourceScope: 'project:ffffffffffff',
    sourceCwd: null,
    targetTrack: 'memory',
    targetScope: 'global',
  })
  assert.equal(blocked.ok, false)
  assert.ok(blocked.hits.includes(CWD_B))
  closeDb(db)
})

test('projects 表为空：sourceCwd 直接拦住；writeMemory 自动记住 cwd 并拒绝含路径 global 写入，全表兜底生效', () => {
  const { db, store, recall } = fixture({ seed: false })
  assert.equal(store.listProjects().length, 0)
  // 空表 + sourceCwd（会话 cwd / 调用方传入）就能拦
  const direct = checkPortability({
    store,
    texts: { content: `部署在 ${CWD_A}/deploy 目录。`, summary: null, title: null, notWhen: null },
    sourceScope: 'project:ffffffffffff',
    sourceCwd: CWD_A,
    targetTrack: 'memory',
    targetScope: 'global',
  })
  assert.equal(direct.ok, false)
  assert.ok(direct.hits.includes(CWD_A))
  assert.equal(store.listProjects().length, 0)

  // writeMemory 拿到 cwd 会先记住项目（projects 由空变非空），再做门禁
  const rejected = writeMemory({
    store,
    recall,
    cwd: CWD_A,
    force: true,
    input: { track: 'memory', kind: 'fact', content: `部署固定写到 ${CWD_A}/deploy 目录。` },
  })
  assert.equal(rejected.status, 'rejected')
  assert.match(rejected.reason, /含来源项目路径/)
  const proj = store.db.prepare('SELECT hash, cwd FROM projects WHERE hash = ?').get(projectHash(CWD_A))
  assert.ok(proj, 'writeMemory 应把 cwd 记入 projects')
  assert.equal(proj.cwd, CWD_A)

  // 之后 cwd=null 的写入也能靠 projects 全表兜底拦住含已知项目路径的 global user/memory
  const viaAll = writeMemory({ store, recall, cwd: null, force: true, input: { track: 'memory', kind: 'fact', content: `跨项目引用 ${CWD_A}/secret 目录。` } })
  assert.equal(viaAll.status, 'rejected')
  assert.match(viaAll.reason, /含来源项目路径/)
  const viaAllUser = writeMemory({ store, recall, cwd: null, force: true, input: { track: 'user', kind: 'preference', content: `偏好：路径 ${CWD_A}` } })
  assert.equal(viaAllUser.status, 'rejected')

  // 项目内写入放行
  const okProject = writeMemory({ store, recall, cwd: CWD_A, force: true, input: { track: 'key', kind: 'env', content: `本项目脚本在 ${CWD_A}/scripts 目录。` } })
  assert.equal(okProject.status, 'written')
  assert.equal(store.getUnit(okProject.id).scope, SCOPE_A)
  closeDb(db)
})

test('promote-suggest：正常运行时（无手工 putProject）writeMemory 记住 cwd 后提级仍被拦住', () => {
  const { db, store, recall } = fixture({ seed: false })
  const src = writeMemory({
    store,
    recall,
    cwd: CWD_A,
    force: true,
    input: { track: 'key', kind: 'decision', content: `本项目部署约定：产物输出到 ${CWD_A}/dist 目录。` },
  })
  assert.equal(src.status, 'written')
  const unit = store.getUnit(src.id)
  assert.equal(unit.scope, SCOPE_A)
  assert.ok(store.db.prepare('SELECT 1 AS x FROM projects WHERE hash = ?').get(projectHash(CWD_A)), 'writeMemory 自动记住项目 cwd')
  store.insertSuggestion({
    id: 'review-promote-normal-runtime',
    kind: 'memory-review',
    target: 'key',
    payload: promotePayload(unit, { track: 'memory', scope: 'global' }),
  })
  const res = approveReviewSuggestion({ store, id: 'review-promote-normal-runtime' })
  assert.equal(res.ok, false)
  assert.match(res.message, /含来源项目路径|提级/)
  assert.equal(store.getUnit(unit.id).track, 'key')
  assert.equal(store.getUnit(unit.id).scope, SCOPE_A)
  assert.equal(store.db.prepare('SELECT status FROM suggestions WHERE id = ?').get('review-promote-normal-runtime').status, 'pending')
  closeDb(db)
})

test('mem_update 工具：结果态可移植性门禁拒绝把 CWD 路径写进 global memory/user；content=null 不改正文', async () => {
  const { db, store, recall } = fixture({ seed: false })
  const runtime = {
    writer: {
      writeMemory: (a) => writeMemory({ store, recall, ...a }),
      approveSuggestion: (a) => approveSuggestion({ store, ...a }),
    },
  }
  const tools = buildTools({ store, recall, host: {}, config: {}, runtime })
  const update = tools.find((t) => t.name === 'mem_update')
  const exec = { agent: { session: { id: 's-port-tool', header: { cwd: CWD_A } } } }
  const unit = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '干净正文：通用规则说明。', origin: 'tool' })
  const before = store.getUnit(unit.id)

  const byContent = await update.execute({ id: unit.id, content: `把产物放到 ${CWD_A}/deploy 目录。` }, exec)
  assert.equal(byContent.ok, false)
  assert.match(byContent.text, /含来源项目路径|不可跨项目提级/)
  assert.equal(store.getUnit(unit.id).content, before.content, '被拒编辑不得落库')
  assert.equal(store.getUnit(unit.id).version, before.version)

  const byNotWhen = await update.execute({ id: unit.id, notWhen: `仅当目录为 ${CWD_A} 时` }, exec)
  assert.equal(byNotWhen.ok, false)
  assert.match(byNotWhen.text, /含来源项目路径|不可跨项目提级/)
  assert.equal(store.getUnit(unit.id).not_when, null)

  // 结果态 track 变更：原 row track=key/scope=global 已有路径，改 track=memory 同样拦
  const legacy = store.insertUnit({ track: 'key', scope: 'global', kind: 'fact', content: `遗留正文包含 ${CWD_A}/legacy 路径。`, origin: 'tool' })
  const byTrack = await update.execute({ id: legacy.id, track: 'memory' }, exec)
  assert.equal(byTrack.ok, false)
  assert.match(byTrack.text, /含来源项目路径|不可跨项目提级/)
  assert.equal(store.getUnit(legacy.id).track, 'key')

  // 干净编辑放行
  const clean = await update.execute({ id: unit.id, content: '干净正文：改写后的通用规则。' }, exec)
  assert.equal(clean.ok, true)
  const current = store.getUnit(unit.id).content
  // content:null 保持「未修改」语义（不得写成 "null"）
  const nullEdit = await update.execute({ id: unit.id, content: null }, exec)
  assert.equal(nullEdit.ok, true)
  assert.equal(store.getUnit(unit.id).content, current)
  // 无 cwd 的会话编辑：projects 已记住 CWD_A（上一轮 edit 写入），全表兜底仍拦
  const noCwdExec = { agent: { session: { id: 's-port-nocwd', header: { cwd: null } } } }
  const viaAll = await update.execute({ id: unit.id, content: `无 cwd 也写入 ${CWD_A}/x 路径。` }, noCwdExec)
  assert.equal(viaAll.ok, false)
  assert.match(viaAll.text, /含来源项目路径|不可跨项目提级/)
  closeDb(db)
})

function apiHarness() {
  const root = mkdtempSync(join(tmpdir(), 'memcore-portability-api-'))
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
  return { db, store, recall, call }
}

test('API /memory/update：编辑 global memory/user 含项目路径被拒（body.cwd 与 projects 全表兜底）；content=null 不改正文', async () => {
  const h = apiHarness()
  const unit = h.store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: 'API 干净正文：通用规则。', origin: 'tool' })
  const userUnit = h.store.insertUnit({ track: 'user', scope: 'global', kind: 'preference', content: '用户偏好干净正文。', origin: 'tool' })
  const before = h.store.getUnit(unit.id)

  const withCwd = await h.call('POST', '/memory-core/api/memory/update', { id: unit.id, content: `产物放在 ${CWD_A}/deploy 目录。`, cwd: CWD_A })
  assert.equal(withCwd.status, 400)
  assert.equal(withCwd.json.ok, false)
  assert.match(withCwd.json.message, /含来源项目路径|不可跨项目提级/)
  assert.equal(h.store.getUnit(unit.id).content, before.content)
  assert.equal(h.store.getUnit(unit.id).version, before.version)

  // body.cwd 已被 rememberProjectCwd 记住 → 后续不带 cwd 的路径编辑也靠全表兜底拦住
  const noCwd = await h.call('POST', '/memory-core/api/memory/update', { id: userUnit.id, content: `用户偏好里写入 ${CWD_A}/src 路径。` })
  assert.equal(noCwd.status, 400)
  assert.match(noCwd.json.message, /含来源项目路径|不可跨项目提级/)
  assert.equal(h.store.getUnit(userUnit.id).content, '用户偏好干净正文。')

  const notWhenPath = await h.call('POST', '/memory-core/api/memory/update', { id: userUnit.id, notWhen: `仅当目录是 ${CWD_A} 时`, cwd: CWD_A })
  assert.equal(notWhenPath.status, 400)
  assert.equal(h.store.getUnit(userUnit.id).not_when, null)

  // 结果态 track 变更：key/global 含路径行改 user 同样拒绝
  const legacy = h.store.insertUnit({ track: 'key', scope: 'global', kind: 'fact', content: `遗留正文含 ${CWD_A}/legacy 路径。`, origin: 'tool' })
  const trackChange = await h.call('POST', '/memory-core/api/memory/update', { id: legacy.id, track: 'memory' })
  assert.equal(trackChange.status, 400)
  assert.equal(h.store.getUnit(legacy.id).track, 'key')

  const clean = await h.call('POST', '/memory-core/api/memory/update', { id: unit.id, content: 'API 干净正文：改写后的规则。' })
  assert.equal(clean.status, 200)
  const current = h.store.getUnit(unit.id).content
  const nullEdit = await h.call('POST', '/memory-core/api/memory/update', { id: unit.id, content: null })
  assert.equal(nullEdit.status, 200)
  assert.equal(h.store.getUnit(unit.id).content, current, 'content:null 保持未修改语义')
  closeDb(h.db)
})

test('CLI update：把当前项目 cwd 路径写进 global memory 被拒；content=null 场景不写 "null"', () => {
  const root = mkdtempSync(join(tmpdir(), 'memcore-portability-cli-'))
  const dbPath = join(root, 'mem.db')
  const repoCwd = process.cwd()
  let db = openDb(dbPath)
  migrate(db)
  let store = new Store(db)
  const unit = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: 'CLI 干净正文：通用规则。', origin: 'tool' })
  const legacy = store.insertUnit({ track: 'key', scope: 'global', kind: 'fact', content: `CLI 遗留正文含 ${repoCwd}/legacy 路径。`, origin: 'tool' })
  closeDb(db)
  const run = (args) => spawnSync(process.execPath, [BIN, 'update', ...args], { encoding: 'utf8' })

  const blocked = run([unit.id, '--db', dbPath, '--content', `部署脚本放在 ${repoCwd}/deploy 目录。`])
  assert.notEqual(blocked.status, 0)
  assert.match(blocked.stderr, /含来源项目路径|不可跨项目提级/)
  db = openDb(dbPath)
  migrate(db)
  store = new Store(db)
  assert.equal(store.getUnit(unit.id).content, 'CLI 干净正文：通用规则。', '被拒 CLI 编辑不得落库')
  assert.equal(store.getUnit(unit.id).version, 1)
  closeDb(db)

  const byTrack = run([legacy.id, '--db', dbPath, '--track', 'memory'])
  assert.notEqual(byTrack.status, 0)
  assert.match(byTrack.stderr, /含来源项目路径|不可跨项目提级/)
  db = openDb(dbPath)
  migrate(db)
  store = new Store(db)
  assert.equal(store.getUnit(legacy.id).track, 'key')
  closeDb(db)

  const clean = run([unit.id, '--db', dbPath, '--content', 'CLI 干净正文：改写后的规则。'])
  assert.equal(clean.status, 0, clean.stderr)
  db = openDb(dbPath)
  migrate(db)
  store = new Store(db)
  assert.equal(store.getUnit(unit.id).content, 'CLI 干净正文：改写后的规则。')
  closeDb(db)
})
