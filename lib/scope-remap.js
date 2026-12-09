/**
 * 项目 scope 重映射（`dsh-mem remap-scope` 的实现，供 CLI 与面板/脚本复用）。
 *
 * 要解决的问题：作用域 = `project:<sha1(cwd)[:12]>`（见 paths.js:54），cwd 一变
 * （目录改名 / 换位置 / 接手别人的工作区），历史记忆就整体"失联"——数据还在库里，
 * 但当前项目查不到。这个模块把旧 scope 的行迁到新 scope。
 *
 * 四条纪律：
 *   1. **先出计划再动手**：`buildRemapPlan` 只读库（dry-run 就是它），`applyRemapPlan` 才写；
 *   2. **唯一索引会撞车**：`units (content_hash, track, scope)` 冲突时按 `updated_at`
 *      保留较新的一条，删掉的条数如实记账（`duplicateRowsDeleted`），绝不静默丢数据；
 *   3. **事件日志不动**：`changes.payload` 是同步/审计用的历史事件，改写它等于篡改历史；
 *      `units_fts` 只索引 content/tokens 且 rowid 与 units 一一对应，所以 **scope 的 UPDATE**
 *      不换 rowid、无需碰 FTS；但 **删除行必须成对删它的 FTS 行**（先按 rowid 删 FTS 再删 units），
 *      否则留下孤儿索引行，将来复用到该 rowid 时下一次写入会 UNIQUE constraint failed；
 *   4. **动库前先备份**：`applyRemapPlan` 先做一份 `mem-pre-remap-<时间戳>.db`
 *      （`VACUUM INTO`，在线一致快照；不可用时退回复制 mem.db 及 -wal/-shm）。
 */
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { legacyMemoryDir, projectHash } from './paths.js'

const PREFIX = 'project:'

/** 从 `project:<slug>@<hash>` / `project:<hash>` 里取 hash（与 snapshot.js 同口径）。 */
export function scopeHash(scope) {
  const s = String(scope ?? '')
  if (!s.startsWith(PREFIX)) return null
  const rest = s.slice(PREFIX.length)
  const at = rest.lastIndexOf('@')
  return at === -1 ? rest : rest.slice(at + 1)
}

/** 是否是 `project:` 作用域（非空）。 */
export function isProjectScope(value) {
  return typeof value === 'string' && value.startsWith(PREFIX) && value.length > PREFIX.length
}

/**
 * 读新 cwd 的 origin remote（scope 里将来可能要带 slug 时用；读不到返回 null）。
 * 用 execFileSync 传数组参数，避免路径里有空格/引号时的转义坑。
 */
export function remoteOf(cwd) {
  try {
    const out = execFileSync('git', ['-C', String(cwd), 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    })
    const text = String(out ?? '').trim()
    return text || null
  } catch {
    return null
  }
}

/**
 * Markdown 合并：目标已存在时**追加**，不覆盖。
 * 中间留一个空行（去掉两侧多余换行后拼 `\n\n`），结尾保持换行，便于人读与 diff。
 */
export function mergeMarkdown(previous, incoming) {
  const head = String(previous ?? '').replace(/\n+$/, '')
  const tail = String(incoming ?? '').replace(/^\n+/, '')
  if (!head) return tail.endsWith('\n') ? tail : `${tail}\n`
  if (!tail) return `${head}\n`
  return `${head}\n\n${tail}${tail.endsWith('\n') ? '' : '\n'}`
}

const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== ''

function splitPairText(text) {
  const s = String(text ?? '')
  const at = s.indexOf('=')
  if (at <= 0 || at === s.length - 1) return null
  return { old: s.slice(0, at), newPart: s.slice(at + 1) }
}

/** 归一化 cwd 映射：接受 `{oldCwd,newCwd}` / `{old,new}` / `"old=new"`。 */
function normalizeCwdMappings(mappings, issues) {
  const out = []
  const list = mappings == null ? [] : Array.isArray(mappings) ? mappings : [mappings]
  for (const raw of list) {
    let pair = null
    if (typeof raw === 'string') {
      const split = splitPairText(raw)
      if (split) pair = { old: split.old, newPart: split.newPart }
    } else if (raw && typeof raw === 'object') {
      pair = { old: raw.oldCwd ?? raw.old, newPart: raw.newCwd ?? raw.new }
    }
    if (!pair || !isNonEmptyString(pair.old) || !isNonEmptyString(pair.newPart)) {
      issues.push({
        level: 'error',
        code: 'bad-mapping',
        message: `--map 条目无法解析（要 \`<旧cwd>=<新cwd>\` 或 {oldCwd,newCwd}）：${JSON.stringify(raw) ?? String(raw)}`,
      })
      continue
    }
    out.push({ oldCwd: resolve(pair.old), newCwd: resolve(pair.newPart) })
  }
  return out
}

/** 归一化 scope 映射：接受 `{oldScope,newScope}` / `{old,new}` / `"old=new"`。 */
function normalizeScopeMappings(scopeMappings, issues) {
  const out = []
  const list = scopeMappings == null ? [] : Array.isArray(scopeMappings) ? scopeMappings : [scopeMappings]
  for (const raw of list) {
    let pair = null
    if (typeof raw === 'string') {
      const split = splitPairText(raw)
      if (split) pair = { old: split.old, newPart: split.newPart }
    } else if (raw && typeof raw === 'object') {
      pair = { old: raw.oldScope ?? raw.old, newPart: raw.newScope ?? raw.new }
    }
    if (!pair || !isNonEmptyString(pair.old) || !isNonEmptyString(pair.newPart)) {
      issues.push({
        level: 'error',
        code: 'bad-scope-mapping',
        message: `--scope 条目无法解析（要 \`<旧scope>=<新scope>\` 或 {oldScope,newScope}）：${JSON.stringify(raw) ?? String(raw)}`,
      })
      continue
    }
    out.push({ oldScope: pair.old.trim(), newScope: pair.newPart.trim() })
  }
  return out
}

const countScoped = (db, table, scope) =>
  Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE scope = ?`).get(scope)?.n ?? 0)

/** 目标 scope 已有的 (track, content_hash) → {id, updatedAt}，用于判冲突。 */
function loadScopeKeys(db, scope) {
  const map = new Map()
  for (const row of db.prepare('SELECT id, track, content_hash, updated_at FROM units WHERE scope = ?').all(scope)) {
    map.set(`${row.track}\u0000${row.content_hash}`, { id: row.id, updatedAt: Number(row.updated_at ?? 0) })
  }
  return map
}

/** Markdown 计划：`<memoriesDir>/projects/<oldHash>/` → `<newHash>/`，逐文件给动作。 */
function planMarkdownEntry(memoriesDir, oldHash, newHash, issues) {
  if (!memoriesDir || !oldHash || !newHash || oldHash === newHash) return null
  const oldDir = join(memoriesDir, 'projects', oldHash)
  const newDir = join(memoriesDir, 'projects', newHash)
  if (!existsSync(oldDir)) return null
  const files = []
  for (const entry of readdirSync(oldDir, { withFileTypes: true })) {
    if (!entry.isFile()) {
      issues.push({
        level: 'warn',
        code: 'markdown-subdir',
        message: `Markdown 目录里有子目录，跳过：${join(oldDir, entry.name)}（手工确认后再处理）`,
      })
      continue
    }
    files.push({ name: entry.name, action: existsSync(join(newDir, entry.name)) ? 'append' : 'move' })
  }
  return { oldDir, newDir, files }
}

/**
 * 生成重映射计划（**只读**，不写库、不动文件）。
 *
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db 已打开的库（含 schema）
 * @param {Array<{oldCwd: string, newCwd: string}|string>} [opts.mappings] cwd 映射
 * @param {Array<{oldScope: string, newScope: string}|string>} [opts.scopeMappings] 脏 scope 映射（没有 cwd）
 * @param {string|null} [opts.memoriesDir] Markdown 根目录；缺省 `legacyMemoryDir()`（$DSH_HOME/memories）
 * @param {boolean} [opts.allowRename] 目录名不同时是否放行
 * @param {string|null} [opts.dbFile] 库文件路径（apply 备份要用；CLI 会显式给）
 * @returns {{ dbFile: string|null, memoriesDir: string, allowRename: boolean, pairs: Array<object>,
 *             issues: Array<{level: 'error'|'warn', code: string, message: string}>,
 *             markdown: Array<{oldDir: string, newDir: string, files: Array<{name: string, action: 'move'|'append'}>}>,
 *             deletes: { units: string[] }, summary: object, notes: string[] }}
 *
 * `pairs[].units` = 旧 scope 里**将被改写**到新 scope 的行数；
 * `pairs[].duplicates` = 因 `(content_hash, track)` 冲突而删除的行数（可能删的是目标侧那条）。
 */
export function buildRemapPlan({
  db,
  mappings = [],
  scopeMappings = [],
  memoriesDir = null,
  allowRename = false,
  dbFile = null,
} = {}) {
  if (!db) throw new Error('buildRemapPlan 需要已打开的 db 句柄（先用 openDb + migrate）')
  const issues = []
  const dir = memoriesDir ? resolve(String(memoriesDir)) : legacyMemoryDir()
  const pairs = []
  const targetHashes = new Set()

  for (const { oldCwd, newCwd } of normalizeCwdMappings(mappings, issues)) {
    const oldHash = projectHash(oldCwd)
    const newHash = projectHash(newCwd)
    if (oldHash === newHash) {
      issues.push({ level: 'warn', code: 'same-scope', message: `旧/新 cwd 指向同一个项目 hash（${oldHash}），跳过：${oldCwd}` })
      continue
    }
    const pairIssues = []
    if (!existsSync(newCwd) || !statSync(newCwd).isDirectory()) {
      pairIssues.push({
        level: 'error',
        code: 'new-cwd-missing',
        message: `新目录不存在：${newCwd}（项目搬走后要给真实绝对路径；只迁作用域请用 --scope）`,
      })
    }
    if (basename(oldCwd) !== basename(newCwd) && !allowRename) {
      pairIssues.push({
        level: 'error',
        code: 'rename-not-allowed',
        message: `目录名不同（${basename(oldCwd)} → ${basename(newCwd)}）；确认是有意改名就加 --allow-rename`,
      })
    }
    if (pairIssues.length > 0) {
      issues.push(...pairIssues)
      continue
    }
    pairs.push({
      kind: 'cwd',
      oldCwd,
      newCwd,
      oldHash,
      newHash,
      oldScope: `${PREFIX}${oldHash}`,
      newScope: `${PREFIX}${newHash}`,
    })
    targetHashes.add(newHash)
  }

  for (const { oldScope, newScope } of normalizeScopeMappings(scopeMappings, issues)) {
    if (!isProjectScope(newScope)) {
      issues.push({
        level: 'error',
        code: 'bad-new-scope',
        message: `新 scope 必须以 project: 开头（got \`${newScope}\`）；例：--scope s360-mobile=project:71550a132dc4`,
      })
      continue
    }
    if (oldScope === newScope) {
      issues.push({ level: 'warn', code: 'same-scope', message: `旧/新 scope 相同，跳过：${oldScope}` })
      continue
    }
    const oldHash = scopeHash(oldScope)
    const newHash = scopeHash(newScope)
    pairs.push({ kind: 'scope', oldCwd: null, newCwd: null, oldHash, newHash, oldScope, newScope })
    if (newHash) targetHashes.add(newHash)
  }

  // 链式/环状映射会让"先搬再搬"把 A 的条目多搬一次（A→B、B→C 时 A 会落到 C）。
  // 这类计划直接判 error，要求拆成两次执行。
  const oldScopes = new Set(pairs.map((p) => p.oldScope))
  const seenOldScope = new Set()
  for (const pair of pairs) {
    if (seenOldScope.has(pair.oldScope)) {
      issues.push({
        level: 'error',
        code: 'duplicate-old-scope',
        message: `同一个旧 scope 给了多个目标：${pair.oldScope}（一次只留一条，拆成多次执行）`,
      })
    }
    seenOldScope.add(pair.oldScope)
  }
  for (const pair of pairs) {
    if (oldScopes.has(pair.newScope)) {
      issues.push({
        level: 'error',
        code: 'chained-mapping',
        message: `${pair.newScope} 既是某条映射的目标又是另一条的源（链式搬运会把条目多搬一次）；拆成两次命令执行`,
      })
    }
  }

  // 唯一索引冲突：先按 (content_hash, track) 求交集，再决定留哪一条。
  const deleteUnits = new Set()
  const scopeKeys = new Map()
  for (const pair of pairs) {
    const rows = db
      .prepare('SELECT id, track, content_hash, updated_at FROM units WHERE scope = ? ORDER BY (updated_at IS NULL), updated_at, rowid')
      .all(pair.oldScope)
    pair._oldIds = rows.map((r) => r.id)
    pair._conflicts = 0
    if (!scopeKeys.has(pair.newScope)) scopeKeys.set(pair.newScope, loadScopeKeys(db, pair.newScope))
    const target = scopeKeys.get(pair.newScope)
    for (const row of rows) {
      const key = `${row.track}\u0000${row.content_hash}`
      const clash = target.get(key)
      if (!clash) {
        target.set(key, { id: row.id, updatedAt: Number(row.updated_at ?? 0) })
        continue
      }
      pair._conflicts += 1
      if (Number(row.updated_at ?? 0) > Number(clash.updatedAt ?? 0)) {
        deleteUnits.add(clash.id) // 旧 scope 这条更新：删目标侧那条
        target.set(key, { id: row.id, updatedAt: Number(row.updated_at ?? 0) })
      } else {
        deleteUnits.add(row.id) // 目标侧已经更新（或同刻，目标侧优先，行为确定）
      }
    }
  }

  for (const pair of pairs) {
    pair.units = pair._oldIds.filter((id) => !deleteUnits.has(id)).length
    pair.duplicates = pair._conflicts
    pair.todos = countScoped(db, 'todos', pair.oldScope)
    pair.sessions = countScoped(db, 'sessions', pair.oldScope)
    pair.suggestions = 0
    delete pair._oldIds
    delete pair._conflicts
  }

  // 建议队列：scope 藏在 payload JSON 里（suggestions 没有 scope 列）。
  const byOldScope = new Map(pairs.map((p) => [p.oldScope, p]))
  for (const row of db.prepare('SELECT id, payload FROM suggestions ORDER BY rowid').all()) {
    let payload = null
    try {
      payload = JSON.parse(row.payload)
    } catch {
      issues.push({ level: 'warn', code: 'bad-suggestion-payload', message: `建议 ${row.id} 的 payload 不是合法 JSON，跳过（apply 时也不动它）` })
      continue
    }
    if (!payload || typeof payload !== 'object') continue
    const pair = typeof payload.scope === 'string' ? byOldScope.get(payload.scope) : null
    if (pair) pair.suggestions += 1
  }

  // 库里的作用域带 remote 后缀（project:<slug>@<hash>）时，只用 --map 会 0 命中——直接给出该用的 --scope。
  for (const pair of pairs) {
    if (pair.kind !== 'cwd' || pair.units > 0) continue
    const slugs = db
      .prepare("SELECT DISTINCT scope FROM units WHERE scope LIKE 'project:%@' || ? LIMIT 5")
      .all(pair.oldHash)
      .map((r) => r.scope)
    if (slugs.length > 0) {
      issues.push({
        level: 'warn',
        code: 'slug-scope-detected',
        message: `库里的作用域带 remote 后缀：${slugs.join('、')}；改用 --scope ${slugs[0]}=${pair.newScope}`,
      })
    }
  }

  const markdown = []
  const seenMarkdown = new Set()
  for (const pair of pairs) {
    const entry = planMarkdownEntry(dir, pair.oldHash, pair.newHash, issues)
    if (!entry) continue
    const key = `${entry.oldDir}→${entry.newDir}`
    if (seenMarkdown.has(key)) continue
    seenMarkdown.add(key)
    markdown.push(entry)
  }

  const sum = (key) => pairs.reduce((n, p) => n + Number(p[key] ?? 0), 0)
  const summary = {
    pairs: pairs.length,
    units: sum('units'),
    todos: sum('todos'),
    sessions: sum('sessions'),
    suggestions: sum('suggestions'),
    duplicates: sum('duplicates'),
    markdownFiles: markdown.reduce((n, m) => n + m.files.length, 0),
  }

  return {
    dbFile: dbFile ? resolve(String(dbFile)) : null,
    memoriesDir: dir,
    allowRename: Boolean(allowRename),
    pairs,
    issues,
    markdown,
    deletes: { units: [...deleteUnits] },
    summary,
    notes: [
      'changes.payload 是事件日志（同步/审计用），按设计不改写；units/todos/sessions 才是事实源。',
      'units_fts 只索引 content/tokens，scope 变更无需重建 FTS。',
      'Markdown 快照的 scope 只编码在目录名里，按"搬到新 hash 目录 + 已存在则追加"处理。',
      '本次不写 changes / 不动 lamport：scope 迁移是本地重定位，不产生同步事件（别的设备各自执行）。',
    ],
  }
}

/** 备份：优先 `VACUUM INTO`（在线一致快照），失败再退回复制 mem.db（含 -wal/-shm）。 */
export function backupDatabase(db, dbFile, dir, now = new Date()) {
  const at = now instanceof Date ? now : new Date(Number(now) || Date.now())
  const stamp = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, '0')}${String(at.getDate()).padStart(2, '0')}${String(
    at.getHours(),
  ).padStart(2, '0')}${String(at.getMinutes()).padStart(2, '0')}${String(at.getSeconds()).padStart(2, '0')}`
  const target = join(dir, `mem-pre-remap-${stamp}.db`)
  mkdirSync(dir, { recursive: true })
  if (existsSync(target)) rmSync(target)
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
    return target
  } catch (error) {
    if (!dbFile || !existsSync(dbFile)) {
      throw new Error(`备份失败：VACUUM INTO 报了 "${error.message}"，且拿不到库文件路径（请显式传 dbFile）`)
    }
    copyFileSync(dbFile, target)
    for (const ext of ['-wal', '-shm']) {
      if (existsSync(`${dbFile}${ext}`)) copyFileSync(`${dbFile}${ext}`, `${target}${ext}`)
    }
    return target
  }
}

function probeDbFile(db) {
  try {
    if (typeof db?.location === 'function') return db.location()
    if (typeof db?.name === 'string') return db.name
    if (typeof db?.filename === 'string') return db.filename
    if (typeof db?.file === 'string') return db.file
  } catch {
    /* 探测失败就当拿不到 */
  }
  return null
}

/** 建议队列里 scope 需要改写的行（payload JSON）；顺带把非法 JSON 的 id 带出来告警。 */
function suggestionHits(db, pairs) {
  const byOldScope = new Map(pairs.map((p) => [p.oldScope, p]))
  const hits = []
  const bad = []
  for (const row of db.prepare('SELECT id, payload FROM suggestions ORDER BY rowid').all()) {
    let payload = null
    try {
      payload = JSON.parse(row.payload)
    } catch {
      bad.push(row.id)
      continue
    }
    if (!payload || typeof payload !== 'object') continue
    if (typeof payload.scope !== 'string') continue
    const pair = byOldScope.get(payload.scope)
    if (!pair) continue
    hits.push({ id: row.id, payload: JSON.stringify({ ...payload, scope: pair.newScope }) })
  }
  return { hits, bad }
}

/** 计划执行后 projects 表要做的写操作（旧 hash 删行、新 hash upsert）。 */
function projectOps(db, pairs) {
  const targetHashes = new Set(pairs.map((p) => p.newHash).filter(Boolean))
  const deletes = []
  const seen = new Set()
  for (const pair of pairs) {
    if (!pair.oldHash || pair.oldHash === pair.newHash) continue
    if (targetHashes.has(pair.oldHash)) continue // 这个 hash 是别的映射的目标，别删
    if (seen.has(pair.oldHash)) continue
    seen.add(pair.oldHash)
    if (db.prepare('SELECT hash FROM projects WHERE hash = ?').get(pair.oldHash)) deletes.push(pair.oldHash)
  }
  const upserts = []
  for (const pair of pairs) {
    if (!pair.newCwd || !pair.newHash) continue
    const row = db.prepare('SELECT cwd FROM projects WHERE hash = ?').get(pair.newHash)
    if (!row || String(row.cwd ?? '') !== pair.newCwd) upserts.push(pair)
  }
  return { deletes, upserts }
}

const freshCounters = () => ({
  units: 0,
  todos: 0,
  sessions: 0,
  projects: 0,
  suggestions: 0,
  duplicateRowsDeleted: 0,
  markdownMoved: 0,
  markdownAppended: 0,
})

/**
 * 执行计划（写库 + 搬 Markdown）。
 *
 * 顺序：备份 → 事务内删冲突行 / 改 scope / 写 projects / 改建议 payload → COMMIT → 搬 Markdown。
 * Markdown 在事务外（文件系统不在 SQLite 事务里），失败只告警不回滚——源文件仍在，不会丢。
 *
 * @returns {{ ok: boolean, applied: object, backupPath: string|null, warnings: Array<object>, skipped?: string }}
 * @throws 计划里有 error（拒绝执行）、或事务失败（已 ROLLBACK，库未改动）
 */
export function applyRemapPlan({ db, plan, backupDir = null, now = new Date(), dbFile = null } = {}) {
  if (!db) throw new Error('applyRemapPlan 需要已打开的 db 句柄')
  if (!plan || typeof plan !== 'object') {
    throw new Error('applyRemapPlan 需要 buildRemapPlan 的计划对象（先跑一次 dry-run 看一眼）')
  }
  const issues = Array.isArray(plan.issues) ? plan.issues.filter(Boolean) : []
  const errors = issues.filter((i) => i.level === 'error')
  if (errors.length > 0) {
    const detail = errors.map((e) => `  · ${e.code}: ${e.message}`).join('\n')
    const error = new Error(`计划里有 ${errors.length} 个错误，拒绝执行（先 dry-run 修掉它们）：\n${detail}`)
    error.code = 'PLAN_HAS_ERRORS'
    error.issues = errors
    throw error
  }

  const pairs = (Array.isArray(plan.pairs) ? plan.pairs : []).filter((p) => p && p.oldScope && p.newScope)
  const markdown = Array.isArray(plan.markdown) ? plan.markdown : []
  const deleteIds = new Set(Array.isArray(plan.deletes?.units) ? plan.deletes.units : [])
  const applied = freshCounters()
  const warnings = []

  const countedUnits = []
  for (const pair of pairs) {
    const rows = db.prepare('SELECT id FROM units WHERE scope = ?').all(pair.oldScope)
    countedUnits.push(rows.filter((r) => !deleteIds.has(r.id)).length)
  }
  const suggestions = suggestionHits(db, pairs)
  const projects = projectOps(db, pairs)
  // 空目录的清理也算一件活，否则 dry-run 说"清理"、apply 却因 work===0 提前跳过
  const markdownFiles = markdown.reduce((n, m) => {
    const files = Array.isArray(m?.files) ? m.files.length : 0
    return n + files + (files === 0 ? 1 : 0)
  }, 0)
  const work =
    deleteIds.size + // 只有"删重复行"一件事时也得执行，否则 dry-run 永远报 duplicates 却清不掉
    countedUnits.reduce((n, v) => n + v, 0) +
    pairs.reduce((n, p) => n + countScoped(db, 'todos', p.oldScope) + countScoped(db, 'sessions', p.oldScope), 0) +
    suggestions.hits.length +
    projects.deletes.length +
    projects.upserts.length +
    markdownFiles

  if (work === 0) {
    // 幂等路径：旧 scope 已空、Markdown 已搬完 → 不备份、不写库。
    return { ok: true, applied, backupPath: null, warnings, skipped: 'nothing-to-do' }
  }

  const resolvedDbFile = dbFile ? resolve(String(dbFile)) : plan.dbFile ? resolve(String(plan.dbFile)) : probeDbFile(db)
  const targetBackupDir = backupDir ? resolve(String(backupDir)) : resolvedDbFile ? join(dirname(resolvedDbFile), 'backups') : null
  let backupPath = null
  if (targetBackupDir) {
    try {
      backupPath = backupDatabase(db, resolvedDbFile, targetBackupDir, now)
    } catch (error) {
      const failed = new Error(`备份失败，已中止（库未改动）：${error.message}；检查 --backup 目录是否可写`)
      failed.code = 'BACKUP_FAILED'
      failed.cause = error
      throw failed
    }
  } else {
    warnings.push({
      level: 'warn',
      code: 'no-backup',
      message: '拿不到库文件路径，本次没有备份；建议显式传 backupDir / dbFile 后再 apply',
    })
  }

  const at = now instanceof Date ? now : new Date(Number(now) || Date.now())
  const nowMs = at.getTime()

  db.exec('BEGIN')
  try {
    // 1) 冲突行先删，否则下面 UPDATE 会撞 units_content_hash 唯一索引。
    //    FTS 行必须**先按 rowid 删**：units_fts 只有 content/tokens 列（没有 id 列），units 行删掉后
    //    就查不到 rowid 了；顺序反了会抛错并留下孤儿索引行。本仓 FTS 是手工维护（无触发器、无 rebuild），
    //    孤儿行一旦被复用的 rowid 命中，下一次 Store.insertUnit 就 UNIQUE constraint failed —— 等于所有
    //    记忆写入全挂。维护方式与 store.js:203 / sync.js:434 完全一致。
    if (deleteIds.size > 0) {
      const delFts = db.prepare('DELETE FROM units_fts WHERE rowid = (SELECT rowid FROM units WHERE id = ?)')
      const del = db.prepare('DELETE FROM units WHERE id = ?')
      for (const id of deleteIds) {
        delFts.run(id)
        applied.duplicateRowsDeleted += Number(del.run(id).changes ?? 0)
      }
    }
    // 2) scope 改写（不动 updated_at：搬迁不是内容修改，别让它变成"刚改过"）
    const updUnits = db.prepare('UPDATE units SET scope = ? WHERE scope = ?')
    const updTodos = db.prepare('UPDATE todos SET scope = ? WHERE scope = ?')
    const updSessions = db.prepare('UPDATE sessions SET scope = ? WHERE scope = ?')
    for (const pair of pairs) {
      if (pair.oldScope === pair.newScope) continue
      applied.units += Number(updUnits.run(pair.newScope, pair.oldScope).changes ?? 0)
      applied.todos += Number(updTodos.run(pair.newScope, pair.oldScope).changes ?? 0)
      applied.sessions += Number(updSessions.run(pair.newScope, pair.oldScope).changes ?? 0)
    }
    // 3) projects：删旧行 + upsert 新行（remote 读不到就留 null，label = basename）
    const delProject = db.prepare('DELETE FROM projects WHERE hash = ?')
    for (const hash of projects.deletes) applied.projects += Number(delProject.run(hash).changes ?? 0)
    const upsertProject = db.prepare(
      `INSERT INTO projects (hash, cwd, remote, label, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(hash) DO UPDATE SET cwd = excluded.cwd,
         remote = COALESCE(excluded.remote, projects.remote),
         label = excluded.label, updated_at = excluded.updated_at`,
    )
    for (const pair of projects.upserts) {
      const remote = remoteOf(pair.newCwd)
      upsertProject.run(pair.newHash, pair.newCwd, remote, basename(pair.newCwd), nowMs)
      applied.projects += 1
    }
    // 4) 建议队列：payload JSON 里的 scope
    const updSuggestion = db.prepare('UPDATE suggestions SET payload = ? WHERE id = ?')
    for (const hit of suggestions.hits) applied.suggestions += Number(updSuggestion.run(hit.payload, hit.id).changes ?? 0)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 已回滚 */
    }
    const wrapped = new Error(
      `重映射失败，已回滚（库未改动）：${error.message}。如果库刚被别的进程改过，重跑一次 dry-run 生成新计划`,
    )
    wrapped.code = 'REMAP_FAILED'
    wrapped.cause = error
    throw wrapped
  }

  for (const id of suggestions.bad) {
    warnings.push({ level: 'warn', code: 'bad-suggestion-payload', message: `建议 ${id} 的 payload 不是合法 JSON，未改写` })
  }

  // 5) Markdown：事务外搬文件（搬完才删空的旧目录）
  for (const entry of markdown) {
    if (!entry || !entry.oldDir || !entry.newDir) continue
    if (!existsSync(entry.oldDir)) continue
    try {
      mkdirSync(entry.newDir, { recursive: true })
    } catch (error) {
      warnings.push({ level: 'warn', code: 'markdown-mkdir-failed', message: `建目录失败：${entry.newDir}（${error.message}）` })
      continue
    }
    for (const file of Array.isArray(entry.files) ? entry.files : []) {
      const src = join(entry.oldDir, file.name)
      const dst = join(entry.newDir, file.name)
      if (!existsSync(src)) continue
      try {
        if (existsSync(dst)) {
          writeFileSync(dst, mergeMarkdown(readFileSync(dst, 'utf8'), readFileSync(src, 'utf8')), 'utf8')
          rmSync(src)
          applied.markdownAppended += 1
        } else {
          try {
            renameSync(src, dst)
          } catch {
            copyFileSync(src, dst) // 跨设备（EXDEV）时 rename 会失败
            rmSync(src)
          }
        }
        applied.markdownMoved += 1
      } catch (error) {
        warnings.push({ level: 'warn', code: 'markdown-failed', message: `搬 ${src} 失败（源文件保留）：${error.message}` })
      }
    }
    try {
      if (readdirSync(entry.oldDir).length === 0) rmdirSync(entry.oldDir)
    } catch {
      /* 目录已不存在，或还有残留（残留不动，交给人工） */
    }
  }

  return { ok: true, applied, backupPath, warnings, skipped: undefined }
}
