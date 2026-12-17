/**
 * 存储层：units / todos / suggestions / skills / changes 的统一写入口（设计 §4、§5）。
 *
 * 约定：
 *   - 一切写入走单写者队列（`WriteQueue`），事务内完成；
 *   - 每次写入同步维护 FTS5 行与 `changes`（同步日志），并推进 lamport 时钟；
 *   - 普通写入默认 `record: true`：进变更日志，作为跨设备同步的载体；
 *     **导入基线**（legacy/快照回灌）显式传 `record: false`，否则会把历史重放成刚发生的变更。
 */
import { deviceId, getMeta, setMeta } from './db.js'
import { deriveEntryId, sha1 } from './paths.js'
import { tokensField } from './tokens.js'
import { sessionIdFromOrigin } from './writer.js'

const FTS_INSERT = `
  INSERT INTO units_fts (rowid, content, tokens)
  SELECT rowid, content, tokens FROM units WHERE id = ?
`

/** 非空字符串（回填时的兜底判空）。 */
function nonEmptyString(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  return s.length > 0 ? s : null
}

/** 可空文本列的归一：null/undefined/空白 → NULL，其余 trim 后落库。 */
function optionalText(v) {
  if (v === null || v === undefined) return null
  const s = String(v).trim()
  return s.length > 0 ? s : null
}

export class Store {
  constructor(db, { device = null } = {}) {
    this.db = db
    this.device = device ?? deviceId(db)
    const row = db.prepare('SELECT COALESCE(MAX(lamport), 0) AS m FROM changes').get()
    this.lamport = Number(row?.m ?? 0)
  }

  tick() {
    this.lamport += 1
    setMeta(this.db, 'lamport', String(this.lamport))
    return this.lamport
  }

  /**
   * 观测远端时钟（Lamport 规则）：本地时钟至少不低于见过的最大值。
   * 少了这一步，**只导入不写入**的设备会拿着过小的时钟去改条目，
   * 于是"更晚的本地编辑"在 LWW 里反而输给对端——冲突也会被误判成旧值。
   */
  observeLamport(remote) {
    const n = Number(remote ?? 0)
    if (n > this.lamport) {
      this.lamport = n
      setMeta(this.db, 'lamport', String(this.lamport))
    }
    return this.lamport
  }

  // --- meta / projects -----------------------------------------------------

  getMeta(key, fallback = null) {
    return getMeta(this.db, key, fallback)
  }

  setMeta(key, value) {
    setMeta(this.db, key, value)
  }

  /**
   * 推进「units.meta 纪元」（P0-2 的可见性修复）。
   *
   * 为什么需要它：检索语料的版本戳只覆盖 `units` 的**列**（行数/rowid/updated_at/重要度/取回次数…），
   * 而 rescan / unquarantine 这类操作**只改 `meta` 列、不动 `updated_at`**（刻意不动，避免把它们
   * 变成"刚改过"而影响 recency 与排序）。后果是：写进去了，但正在运行的进程用的还是旧语料 ——
   * 实测 `doc.quarantined` 在同一个进程里依然是 false，回填等于没生效。
   * 所以用一个 O(1) 的纪元计数把这类"纯 meta 写入"也纳入版本戳。
   */
  bumpMetaEpoch() {
    const next = Number(this.getMeta('units:meta_epoch', '0')) + 1
    this.setMeta('units:meta_epoch', String(next))
    return next
  }

  putProject({ hash, cwd = null, remote = null, label = null }) {
    this.db
      .prepare(
        `INSERT INTO projects (hash, cwd, remote, label, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(hash) DO UPDATE SET
           cwd = COALESCE(excluded.cwd, projects.cwd),
           remote = COALESCE(excluded.remote, projects.remote),
           label = COALESCE(excluded.label, projects.label),
           updated_at = excluded.updated_at`,
      )
      .run(hash, cwd, remote, label, Date.now())
  }

  listProjects() {
    return this.db.prepare('SELECT * FROM projects ORDER BY hash').all()
  }

  // --- units ---------------------------------------------------------------

  /**
   * 写入一条记忆单元（幂等：同 track/scope/content 已存在则跳过）。
   * @returns {{ id: string, inserted: boolean }}
   */
  insertUnit(
    {
      id = null,
      track,
      scope,
      kind = null,
      content,
      meta = null,
      day = null,
      ord = null,
      sourceFile = null,
      createdAt = null,
      gitBranch = null,
      importance = 0.5,
      pinned = 0,
      status = 'active',
      origin = 'import',
      notWhen = null,
      correctsId = null,
    },
    { record = true } = {}, // 普通写入一律记变更日志（同步载体）；导入基线显式传 record:false
  ) {
    const text = String(content ?? '').trim()
    if (!text) return { id: null, inserted: false }
    const hash = sha1(text)
    const existing = this.db
      .prepare('SELECT id FROM units WHERE content_hash = ? AND track = ? AND scope = ?')
      .get(hash, track, scope)
    if (existing) return { id: existing.id, inserted: false }

    const entryId = id ?? deriveEntryId(track, scope, text)
    const ts = createdAt ?? Date.now()
    this.db
      .prepare(
        `INSERT INTO units (id, track, scope, kind, content, tokens, content_hash, meta, day, ord, source_file,
                            created_at, updated_at, git_branch, importance, pinned, status, origin, lamport,
                            not_when, corrects_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entryId,
        track,
        scope,
        kind,
        text,
        tokensField(text),
        hash,
        meta ? JSON.stringify(meta) : null,
        day,
        ord,
        sourceFile,
        ts,
        ts,
        gitBranch,
        importance,
        pinned,
        status,
        origin,
        record ? this.tick() : 0,
        optionalText(notWhen),
        optionalText(correctsId),
      )
    this.db.prepare(FTS_INSERT).run(entryId)
    if (record) {
      this.logChange('unit', entryId, 'upsert', { track, scope, kind, content: text, status })
    }
    return { id: entryId, inserted: true }
  }

  /**
   * 修改一条记忆：version++ → 旧版本进 `unit_history` → 重算 FTS → 记 changes。
   *
   * 字段语义：`content/kind/meta/track/importance/status/scope` 缺省（undefined/null）保持原值；
   * `notWhen`/`correctsId`/`supersededBy` 三列支持显式清空：undefined = 不变，null（或空串）= 清为 NULL。
   * history 仍只留旧 content/meta/track/kind 快照。
   *
   * `content: null` 按「未提供」处理（绝不写成字符串 "null"）；若一次调用所有字段都与现值相同，
   * 则是 no-op：不 bump version、不写 history/changes，返回 `{ok:true,id,version:row.version,unchanged:true}`。
   * `force: true` 仅供 lifecycle 的版本恢复使用（即使恢复出的正文与当前相同也必须 version++ 留历史）。
   */
  updateUnit(
    id,
    {
      content,
      kind,
      meta,
      track,
      importance,
      status,
      scope,
      supersededBy,
      notWhen,
      correctsId,
      reason = null,
      editedBy = 'user',
      force = false,
    },
  ) {
    const row = this.db.prepare('SELECT * FROM units WHERE id = ?').get(id)
    if (!row) return { ok: false, message: `未找到条目 ${id}` }
    const nextContent = content !== undefined && content !== null ? String(content).trim() : row.content
    const nextKind = kind ?? row.kind
    const nextMeta = meta !== undefined && meta !== null ? JSON.stringify(meta) : row.meta
    const nextTrack = track ?? row.track
    const nextImportance = importance ?? row.importance
    const nextStatus = status ?? row.status
    const nextScope = scope ?? row.scope
    const nextSupersededBy = supersededBy === undefined ? row.superseded_by : optionalText(supersededBy)
    const nextNotWhen = notWhen === undefined ? row.not_when : optionalText(notWhen)
    const nextCorrectsId = correctsId === undefined ? row.corrects_id : optionalText(correctsId)
    const changed =
      nextContent !== row.content ||
      (nextKind ?? null) !== (row.kind ?? null) ||
      nextMeta !== row.meta ||
      nextTrack !== row.track ||
      Number(nextImportance) !== Number(row.importance) ||
      nextStatus !== row.status ||
      nextScope !== row.scope ||
      (nextSupersededBy ?? null) !== (row.superseded_by ?? null) ||
      (nextNotWhen ?? null) !== (row.not_when ?? null) ||
      (nextCorrectsId ?? null) !== (row.corrects_id ?? null)
    if (!changed && !force) return { ok: true, id, version: row.version, unchanged: true }
    const nextVersion = row.version + 1
    const lamport = this.tick()

    this.db.exec('BEGIN')
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO unit_history (id, version, content, meta, track, kind, edited_by, edited_at, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, row.version, row.content, row.meta, row.track, row.kind, editedBy, Date.now(), reason)
      this.db
        .prepare(
          `UPDATE units SET content = ?, content_hash = ?, tokens = ?, kind = ?,
                            meta = ?, track = ?, importance = ?, status = ?, scope = ?,
                            superseded_by = ?, not_when = ?, corrects_id = ?,
                            version = ?, updated_at = ?, lamport = ? WHERE id = ?`,
        )
        .run(
          nextContent,
          sha1(nextContent),
          tokensField(nextContent),
          nextKind,
          nextMeta,
          nextTrack,
          nextImportance,
          nextStatus,
          nextScope,
          nextSupersededBy,
          nextNotWhen,
          nextCorrectsId,
          nextVersion,
          Date.now(),
          lamport,
          id,
        )
      this.db.prepare('DELETE FROM units_fts WHERE rowid = (SELECT rowid FROM units WHERE id = ?)').run(id)
      this.db.prepare(FTS_INSERT).run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      return { ok: false, message: error.message }
    }
    this.logChange('unit', id, 'upsert', { track: nextTrack, content: nextContent, version: nextVersion })
    return { ok: true, id, version: nextVersion }
  }

  getUnit(id) {
    const row = this.db.prepare('SELECT * FROM units WHERE id = ?').get(id)
    return row ?? null
  }

  /** 廉价的变更戳（条数 + 最新更新时间 + rowid 上界）：用于语料/常驻段的缓存失效判断。 */
  stamp() {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS m, COALESCE(MAX(updated_at), 0) AS t FROM units')
      .get()
    return `${row.n}:${row.m}:${row.t}`
  }

  listUnits({ track = null, scope = null, status = 'active', limit = 200, offset = 0 } = {}) {
    const where = []
    const args = []
    if (track) (where.push('track = ?'), args.push(track))
    if (scope) (where.push('scope = ?'), args.push(scope))
    if (status) (where.push('status = ?'), args.push(status))
    const sql = `SELECT * FROM units ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY created_at DESC LIMIT ? OFFSET ?`
    return this.db.prepare(sql).all(...args, limit, offset)
  }

  // --- todos ---------------------------------------------------------------

  insertTodo(todo) {
    const id = todo.id ?? deriveEntryId('todo', todo.track, todo.content)
    const exists = this.db.prepare('SELECT id FROM todos WHERE id = ?').get(id)
    if (exists) return { id, inserted: false }
    const ts = todo.createdAt ?? Date.now()
    this.db
      .prepare(
        `INSERT INTO todos (id, track, scope, day, content, quadrant, due, status, category,
                            important, urgent, created_at, updated_at, done_at, origin, lamport)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        todo.track,
        todo.scope ?? null,
        todo.day ?? null,
        todo.content,
        todo.quadrant ?? null,
        todo.due ?? null,
        todo.status ?? 'pending',
        todo.category ?? null,
        todo.important ?? null,
        todo.urgent ?? null,
        ts,
        ts,
        todo.doneAt ? Date.parse(todo.doneAt) || null : null,
        todo.origin ?? 'import',
        todo.record ? this.tick() : 0,
      )
    if (todo.record) this.logChange('todo', id, 'upsert', todo)
    return { id, inserted: true }
  }

  listTodos({ track = null, scope = null, status = null, day = null, limit = 500 } = {}) {
    const where = []
    const args = []
    if (track) (where.push('track = ?'), args.push(track))
    if (scope) (where.push('scope = ?'), args.push(scope))
    if (status) (where.push('status = ?'), args.push(status))
    if (day) (where.push('day = ?'), args.push(day))
    const sql = `SELECT * FROM todos ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`
    return this.db.prepare(sql).all(...args, limit)
  }

  // --- suggestions ---------------------------------------------------------

  insertSuggestion({ id = null, kind, target = null, payload, sessionId = null, createdAt = null, status = 'pending' }) {
    /**
     * 去重键必须只由**稳定主体**派生（踩过的坑）：
     * 之前用整个 payload，而 payload 里含 `origin`（= `session:<id>#<seq>`）、`cwd`、
     * `relation.candidates`（实时检索结果的 float 相似度 + 摘要）。
     * 于是"同一句话第一次在 A 会话提、第二次在 B 会话提"得到**两个不同 id**，
     * 各 support=1 —— 而这恰恰是支持度机制最该覆盖的场景（用户纠正了三次），
     * 结果三行全在 14 天后被一刀切归档，功能在真实路径上等于空转。
     * 现在收窄成 `kind + target + 主体文本哈希`：内容和轨道相同就是同一件事。
     */
    const subject = String(payload?.content ?? payload?.body ?? payload?.description ?? payload?.name ?? '').trim()
    const sid = id ?? deriveEntryId('suggestion', kind, String(target ?? ''), subject ? sha1(subject) : sha1(JSON.stringify(payload ?? {})))
    const exists = this.db.prepare('SELECT id FROM suggestions WHERE id = ?').get(sid)
    if (exists) {
      /**
       * 支持度（2026-10-29）：同一件事被**再次**提出时不静默丢弃、也不产生第二行，
       * 而是记一次 support 并刷新 last_seen_at。
       * 噪声不会凭空涨支持度（只有同主体重复写入才累加），所以这条豁免不会撑爆队列。
       */
      // 归属会话跟着"最后一次提出"走：面板只显示本会话，若一直挂在首个会话上，
      // 后面两个会话（最该处理它的人）根本看不到它。
      this.db
        .prepare('UPDATE suggestions SET support = support + 1, last_seen_at = ?, session_id = COALESCE(?, session_id) WHERE id = ?')
        .run(Date.now(), sessionId ?? null, sid)
      return { id: sid, inserted: false, incremented: true }
    }
    const now = createdAt ?? Date.now()
    this.db
      .prepare(
        `INSERT INTO suggestions (id, kind, target, payload, session_id, created_at, status, support, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(sid, kind, target, JSON.stringify(payload ?? {}), sessionId, now, status, now)
    return { id: sid, inserted: true }
  }

  /**
   * 列建议。`sessionId` 给定时只看该会话的产物（面板"本会话"视图）；
   * 传 `'all'` 或省略则不按会话过滤。`'orphan'` 只看没有会话归属的历史数据。
   * 排序：support 降序在前（被反复提出的先看到），再按新旧。
   */
  listSuggestions({ status = 'pending', kind = null, sessionId = null, limit = 200 } = {}) {
    const where = ['status = ?']
    const args = [status]
    if (kind) (where.push('kind = ?'), args.push(kind))
    if (sessionId && sessionId !== 'all') {
      if (sessionId === 'orphan') where.push('session_id IS NULL')
      else (where.push('session_id = ?'), args.push(sessionId))
    }
    return this.db
      .prepare(`SELECT * FROM suggestions WHERE ${where.join(' AND ')} ORDER BY support DESC, created_at DESC LIMIT ?`)
      .all(...args, limit)
  }

  /**
   * 回填建议归属会话（历史数据修复，幂等）。
   * 早期两条写入路径都没把归属会话落到 `session_id` 上，但 payload 里留着线索：
   * `origin` 写着 `extract:<会话>`（会话提取路径）或 `session:<会话>`（mem_write 等工具路径）；
   * 实在没有就退到 payload 自带的会话 id 字段。用它把 session_id 补回来，
   * 面板才能按会话区分待确认（否则这些历史条目会永远只出现在「全部」里）。
   */
  backfillSuggestionSessions() {
    const rows = this.db.prepare("SELECT id, payload FROM suggestions WHERE session_id IS NULL OR session_id = ''").all()
    let fixed = 0
    const upd = this.db.prepare('UPDATE suggestions SET session_id = ? WHERE id = ?')
    for (const row of rows) {
      let payload = null
      try {
        payload = JSON.parse(row.payload)
      } catch {
        payload = null
      }
      const sid = sessionIdFromOrigin(payload?.origin) ?? nonEmptyString(payload?.sessionId) ?? nonEmptyString(payload?.session_id)
      if (!sid) continue
      upd.run(sid, row.id)
      fixed += 1
    }
    return fixed
  }

  // --- skills --------------------------------------------------------------

  upsertSkill({ name, path, source = 'user', description = null, enabled = 1, hash = null, bytes = null, updatedAt = null }) {
    this.db
      .prepare(
        `INSERT INTO skills (name, path, source, description, enabled, hash, bytes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           path = excluded.path, source = excluded.source, description = excluded.description,
           enabled = excluded.enabled, hash = excluded.hash, bytes = excluded.bytes,
           updated_at = excluded.updated_at`,
      )
      .run(name, path, source, description, enabled, hash, bytes, updatedAt ?? Date.now())
  }

  listSkills({ enabled = null } = {}) {
    // 排序统一为「最新在上」：按最后更新时间倒序（同刻再按名字）
    if (enabled === null) return this.db.prepare('SELECT * FROM skills ORDER BY updated_at DESC, name').all()
    return this.db.prepare('SELECT * FROM skills WHERE enabled = ? ORDER BY updated_at DESC, name').all(enabled ? 1 : 0)
  }

  // --- changes / stats -----------------------------------------------------

  logChange(entity, entityId, op, payload) {
    this.db
      .prepare('INSERT INTO changes (entity, entity_id, op, payload, device, lamport, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(entity, entityId, op, JSON.stringify(payload ?? {}), this.device, this.lamport, Date.now())
  }

  counts() {
    const one = (sql, ...args) => Number(this.db.prepare(sql).get(...args)?.n ?? 0)
    const byTrack = {}
    for (const row of this.db.prepare('SELECT track, COUNT(*) AS n FROM units GROUP BY track').all()) {
      byTrack[row.track] = Number(row.n)
    }
    return {
      units: one('SELECT COUNT(*) AS n FROM units'),
      unitsActive: one("SELECT COUNT(*) AS n FROM units WHERE status = 'active'"),
      byTrack,
      fts: one('SELECT COUNT(*) AS n FROM units_fts'),
      todos: one('SELECT COUNT(*) AS n FROM todos'),
      suggestions: one('SELECT COUNT(*) AS n FROM suggestions'),
      skills: one('SELECT COUNT(*) AS n FROM skills'),
      projects: one('SELECT COUNT(*) AS n FROM projects'),
      history: one('SELECT COUNT(*) AS n FROM unit_history'),
      changes: one('SELECT COUNT(*) AS n FROM changes'),
    }
  }
}
