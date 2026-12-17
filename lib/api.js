/**
 * 宿主 HTTP API（设计 §12.1）：给 Web 面板与红点角标提供数据与操作。
 *
 * 注册方式：`ctx.inject(['webServer'], (webCtx) => webCtx.webServer.register({ kind:'prefix', path, handler }))`
 * （dsh 0.1.5-rc.1 的契约：`register({kind:'exact'|'prefix', path, handler})` 返回 disposer；
 * 同一 (kind,path) 重复注册会抛——所以整块注册包在 try/catch 里，绝不阻断宿主）。
 *
 * 路由表（前缀 `/memory-core/api`）：
 *   GET  /status                          健康度 + 计数 + 注入账本 + 提取健康
 *   GET  /badge?sessionId=                待确认/提示词/技能等角标计数（带 sessionId 只数该会话）
 *   GET  /suggestions?status=&kind=       待确认队列（sessionId 必带：面板只展示本会话）
 *   POST /suggestions/approve             { id|ids, overrides?, sessionId?, cwd? }（project/key 轨落当前项目 scope）
 *   POST /suggestions/reject              { id|ids, reason? }
 *   POST /suggestions/archive             { id|ids }
 *   POST /suggestions/restore             { id|ids }（归档放回待确认）
 *   POST /extract                         { sessionId? }
 *   GET  /prompts?enabled=1               提示词库
 *   GET  /prompts/active?sessionId=       活跃注入
 *   POST /prompts/inject                  { id, rounds?, every?, sessionId?, immediate? }
 *   POST /prompts/stop                    { id|injectionId|all, sessionId? }
 *   GET  /memory?track=&scope=&status=    记忆列表（面板用）
 *   GET  /memory/get?id=                  单条全文
 *   POST /memory/update                   { id, content?, track?, kind?, action? }
 *   GET  /evolution                       上次演化报告
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { health } from './health.js'
import { dshHome, projectHash } from './paths.js'
import { checkPortability, combineScanText, rememberProjectCwd, scanInjection, scanSecrets, validateCorrects, validateNotWhen } from './writer.js'
import { archiveUnit, restoreUnit } from './unit-lifecycle.js'
import { markReviewDirty } from './review-state.js'

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload, null, 2)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

async function readBody(req, maxBytes = 256 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
}

/**
 * 装配 API。
 * @param {any} ctx
 * @param {{ store: any, recall: any, prompts: any, ledger: any, runtime: any, host: any, config: any }} deps
 */
export function installApi(ctx, deps) {
  const { store, prompts, ledger, runtime, host, config = {} } = deps
  /**
   * 采纳一律走**按 kind 分派的统一入口**（记忆 / 待办 / 技能，装配见 lib/index.js）。
   *
   * 历史 bug：这里曾直连 `runtime.writer.approveSuggestion`（记忆专用），技能建议的载荷
   * （name/description/body，没有 content）被当成记忆体 → 判「建议内容为空」而失败，
   * 面板「采纳（写入技能库）」因此永远不生效：卡片还在、技能库不进、只闪一条失败提示。
   * `deps.approveSuggestion` 缺席时才退回记忆专用路径（老组合仍可用，绝不抛）。
   */
  const approveByKind =
    typeof deps.approveSuggestion === 'function' ? deps.approveSuggestion : (args) => runtime.writer.approveSuggestion(args)
  const base = config.apiBase ?? '/memory-core/api'
  try {
    ctx.inject(['webServer'], (webCtx) => {
      const handler = async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const path = url.pathname.slice(base.length) || '/'
        const method = req.method ?? 'GET'
        try {
          if (method === 'GET' && (path === '/status' || path === '/')) {
            const h = health(store, host)
            return sendJson(res, 200, {
              ok: true,
              host: h.host,
              counts: h.counts,
              backup: h.latestBackup,
              injection: ledger?.snapshot?.(null) ?? null,
              extraction: {
                failures: Number(store.getMeta('extract_failures', '0')),
                degraded: store.getMeta('extract_degraded', 'false') === 'true',
                lastSuccessAt: store.getMeta('extract_last_success_at', null),
                lastFailure: store.getMeta('extract_last_failure', null),
                itemsTotal: Number(store.getMeta('extract_items_total', '0')),
              },
              evolution: (() => {
                try {
                  return JSON.parse(store.getMeta('evolve_last_run', 'null'))
                } catch {
                  return null
                }
              })(),
            })
          }

          if (method === 'GET' && path === '/badge') {
            // 待确认计数默认全库；带 sessionId 时只数该会话（面板红点/页签计数要跟「本会话」列表一致，
            // 否则角标显示 12 条、点进去只有 3 条 —— 那是跨会话串味的老毛病）。
            const badgeSession = url.searchParams.get('sessionId')
            const scoped = badgeSession && badgeSession !== 'all' ? badgeSession : null
            const filter = scoped === 'orphan' ? ' AND session_id IS NULL' : scoped ? ' AND session_id = ?' : ''
            const args = scoped && scoped !== 'orphan' ? [scoped] : []
            const countSuggestions = (extra = '') =>
              Number(store.db.prepare(`SELECT COUNT(*) AS n FROM suggestions WHERE status = 'pending'${extra}${filter}`).get(...args)?.n ?? 0)
            const promptsActive = store.db.prepare('SELECT COUNT(*) AS n FROM prompt_injections WHERE active = 1').get()
            return sendJson(res, 200, {
              suggestions: countSuggestions(),
              todoSuggestions: countSuggestions(" AND kind = 'todo'"),
              skills: countSuggestions(" AND kind = 'skill'"),
              prompts: Number(promptsActive?.n ?? 0),
              extracting: runtime?.extracting === true,
            })
          }

          if (method === 'GET' && path === '/suggestions') {
            const status = url.searchParams.get('status') ?? 'pending'
            const kind = url.searchParams.get('kind')
            const rows = store.listSuggestions({
              status,
              kind,
              sessionId: url.searchParams.get('sessionId'),
              limit: Number(url.searchParams.get('limit') ?? 100),
            })
            return sendJson(res, 200, {
              entries: rows.map((r) => {
                let payload = {}
                try {
                  payload = JSON.parse(r.payload)
                } catch {
                  payload = {}
                }
                return { id: r.id, kind: r.kind, target: r.target, status: r.status, sessionId: r.session_id, createdAt: r.created_at, ...payload }
              }),
            })
          }

          if (method === 'POST' && path.startsWith('/suggestions/')) {
            const action = path.slice('/suggestions/'.length)
            const body = await readBody(req)
            const ids = body.ids ?? (body.id ? [body.id] : [])
            if (ids.length === 0) return sendJson(res, 400, { ok: false, message: '缺少 id' })
            /**
             * 采纳 project/key 轨时的作用域 = **当前打开的项目**：按请求带来的 sessionId 反查
             * （活体会话 cwd 优先，其次 sessions.scope），调用方显式给了 cwd 才用 cwd 兜底。
             * 不这么做的话，跨会话/跨项目采纳会把条目写进建议产生时那个项目。
             */
            const approveSession = body.sessionId ?? url.searchParams.get('sessionId') ?? null
            const approveCwd = body.cwd ?? url.searchParams.get('cwd') ?? null
            const projectScope =
              runtime?.projectScopeForSession?.(approveSession) ?? (approveCwd ? `project:${projectHash(approveCwd)}` : null)
            const results = []
            for (const id of ids) {
              if (action === 'approve') {
                results.push({ id, ...approveByKind({ id, overrides: body.overrides ?? {}, sessionId: approveSession, projectScope }) })
              } else if (action === 'reject') results.push({ id, ...runtime.writer.rejectSuggestion({ id, reason: body.reason ?? null }) })
              else if (action === 'archive') results.push({ id, ...runtime.writer.archiveSuggestion({ id }) })
              else if (action === 'restore') results.push({ id, ...runtime.writer.restoreSuggestion({ id }) })
              else return sendJson(res, 404, { ok: false, message: `未知动作 ${action}` })
            }
            return sendJson(res, 200, { ok: true, results })
          }

          if (method === 'POST' && path === '/extract') {
            const body = await readBody(req)
            const sessionId = body.sessionId ?? null
            const res2 = sessionId && runtime.extractNow ? await runtime.extractNow(sessionId, { reason: 'api' }) : { ok: false, reason: '缺少 sessionId' }
            return sendJson(res, 200, res2)
          }

          if (method === 'GET' && path === '/todos') {
            const todoSession = url.searchParams.get('sessionId')
            const todoScope = todoSession
              ? store.db.prepare('SELECT scope FROM sessions WHERE id = ?').get(todoSession)?.scope ?? null
              : null
            const rows = deps.runtime?.todos?.list({
              track: url.searchParams.get('track'),
              scope: todoScope,
              cwd: url.searchParams.get('cwd'),
              status: url.searchParams.get('status'),
              all: url.searchParams.get('all') === '1',
              past: url.searchParams.get('past') === '1',
              expired: url.searchParams.get('expired') === '1',
              limit: Number(url.searchParams.get('limit') ?? (url.searchParams.get('all') === '1' ? 200 : 8)),
            }) ?? []
            return sendJson(res, 200, {
              reminder: deps.runtime?.todos?.reminderLine({ cwd: url.searchParams.get('cwd') }) ?? null,
              entries: rows.map((r) => ({
                id: r.id,
                track: r.track,
                scope: r.scope,
                day: r.day,
                content: r.content,
                quadrant: r.quadrant,
                due: r.due,
                status: r.status,
                category: r.category,
                createdAt: r.created_at,
                doneAt: r.done_at ?? null,
              })),
            })
          }
          if (method === 'POST' && path === '/todos/update') {
            const body = await readBody(req)
            const tm = deps.runtime?.todos
            if (!tm) return sendJson(res, 500, { ok: false, message: '待办模块未初始化' })
            const res2 = body.action === 'done' ? tm.done(body.id) : body.action === 'remove' ? tm.remove(body.id) : tm.update(body.id, body)
            return sendJson(res, 200, res2)
          }
          if (method === 'GET' && path === '/skills') {
            const sm = deps.runtime?.skills
            if (!sm) return sendJson(res, 200, { entries: [] })
            sm.scan()
            const rows = sm.list({
              q: url.searchParams.get('q'),
              enabledOnly: url.searchParams.get('enabled') === '1',
              source: url.searchParams.get('source'),
            })
            return sendJson(res, 200, {
              entries: rows.map((r) => ({ name: r.name, source: r.source, description: r.description, enabled: r.enabled === 1, bytes: r.bytes, updatedAt: r.updated_at })),
            })
          }
          if (method === 'POST' && path === '/skills/update') {
            const body = await readBody(req)
            const sm = deps.runtime?.skills
            if (!sm) return sendJson(res, 500, { ok: false, message: '技能模块未初始化' })
            const res2 = body.action === 'enable' || body.action === 'disable' ? sm.setEnabled(body.name, body.action === 'enable') : { ok: false, message: `未知动作 ${body.action}` }
            return sendJson(res, 200, res2)
          }
          if (method === 'GET' && path === '/prompts') {
            const enabledOnly = url.searchParams.get('enabled') === '1'
            const rows = prompts.listPrompts({
              category: url.searchParams.get('category'),
              q: url.searchParams.get('q'),
              enabledOnly,
            })
            return sendJson(res, 200, { entries: rows.map((p) => ({ ...p, body: p.body.length > 400 ? `${p.body.slice(0, 400)}…` : p.body })) })
          }

          if (method === 'GET' && path === '/prompts/active') {
            const sessionId = url.searchParams.get('sessionId')
            return sendJson(res, 200, { entries: prompts.listInjections({ sessionId: sessionId ?? undefined, activeOnly: true }) })
          }

          if (method === 'POST' && path === '/prompts/inject') {
            const body = await readBody(req)
            const p = prompts.getPrompt(body.id)
            if (!p) return sendJson(res, 404, { ok: false, message: `未找到提示词 ${body.id}` })
            const res2 = prompts.createInjection({
              promptId: p.id,
              title: body.title ?? p.name,
              content: body.content ?? p.body,
              rounds: body.rounds ?? 1,
              every: body.every ?? 1,
              sessionId: body.sessionId ?? null,
            })
            const nudged = body.immediate && body.sessionId ? runtime.steer?.(body.sessionId, `规则「${p.name}」已生效，请在本回合内遵循。`) === true : false
            return sendJson(res, 200, { ...res2, nudged })
          }

          if (method === 'POST' && path === '/prompts/stop') {
            const body = await readBody(req)
            if (body.all) return sendJson(res, 200, prompts.stopAll({ sessionId: body.sessionId ?? undefined }))
            if (body.injectionId) return sendJson(res, 200, prompts.stopInjection(body.injectionId))
            const p = prompts.getPrompt(body.id)
            if (!p) return sendJson(res, 404, { ok: false, message: `未找到提示词 ${body.id}` })
            let stopped = 0
            for (const inj of prompts.activeFor(p.id)) if (prompts.stopInjection(inj.id).ok) stopped += 1
            return sendJson(res, 200, { ok: true, stopped })
          }

          if (method === 'GET' && path === '/memory') {
            // scope 解析：显式 scope > 会话记录（sessions.scope）> cwd 推导 > global
            const wantTrack = url.searchParams.get('track')
            const cwd = url.searchParams.get('cwd')
            const sessionId = url.searchParams.get('sessionId')
            const sessionRow = sessionId ? store.db.prepare('SELECT scope FROM sessions WHERE id = ?').get(sessionId) : null
            const projectScope = sessionRow?.scope ?? (cwd ? `project:${projectHash(cwd)}` : null)
            let scope = url.searchParams.get('scope')
            if (!scope && wantTrack === 'daily') scope = 'global'
            else if (!scope && projectScope && (wantTrack === 'key' || wantTrack === 'project')) scope = projectScope
            const wantAll = url.searchParams.get('scope') === 'all'
            const full = url.searchParams.get('full') === '1'
            const rows = store.listUnits({
              track: wantTrack,
              scope: wantAll ? null : scope,
              status: url.searchParams.get('status') ?? 'active',
              limit: Number(url.searchParams.get('limit') ?? 50),
              offset: Number(url.searchParams.get('offset') ?? 0),
            })
            const projectCwd = projectScope
              ? store.db.prepare('SELECT cwd FROM projects WHERE hash = ?').get(String(projectScope).replace(/^project:[^@]*@?/, ''))?.cwd ?? null
              : null
            return sendJson(res, 200, {
              scope: scope ?? null,
              projectScope,
              projectCwd,
              entries: rows.map((r) => ({
                id: r.id,
                track: r.track,
                scope: r.scope,
                kind: r.kind,
                status: r.status,
                importance: r.importance,
                pinned: r.pinned === 1,
                version: r.version,
                day: r.day,
                gitBranch: r.git_branch,
                createdAt: r.created_at,
                ...(full ? { content: r.content } : {}),
                snippet: r.content.replace(/\s+/g, ' ').slice(0, full ? 400 : 200),
              })),
            })
          }

          if (method === 'GET' && path === '/memory/get') {
            const row = store.getUnit(url.searchParams.get('id'))
            if (!row) return sendJson(res, 404, { ok: false, message: '未找到' })
            return sendJson(res, 200, { ok: true, unit: row })
          }

          if (method === 'POST' && path === '/memory/update') {
            const body = await readBody(req)
            if (!body.id) return sendJson(res, 400, { ok: false, message: '缺少 id' })
            const action = body.action ?? 'edit'
            if (action === 'pin' || action === 'unpin') {
              const pinned = action === 'pin' ? 1 : 0
              store.db
                .prepare('UPDATE units SET status = COALESCE(?, status), pinned = COALESCE(?, pinned), updated_at = ?, lamport = lamport + 1 WHERE id = ?')
                .run(null, pinned, Date.now(), body.id)
              store.logChange('unit', body.id, 'upsert', { status: undefined, pinned })
              return sendJson(res, 200, { ok: true, id: body.id, action })
            }
            if (action === 'archive' || action === 'restore') {
              const result =
                action === 'archive'
                  ? archiveUnit({ store, id: body.id, reason: body.reason ?? null, source: 'user', noticeReason: '已归档（人工）' })
                  : restoreUnit({
                      store,
                      id: body.id,
                      version: body.version === undefined ? null : body.version,
                      reason: body.reason ?? null,
                      editedBy: 'panel',
                    })
              if (!result?.ok) {
                const code = /未找到条目/.test(String(result?.message ?? '')) ? 404 : 400
                return sendJson(res, code, { ok: false, message: result?.message ?? `${action} 失败` })
              }
              const after = store.getUnit(body.id) ?? null
              return sendJson(res, 200, {
                ok: true,
                id: body.id,
                action,
                status: after?.status ?? result.status ?? null,
                version: after?.version ?? result.version ?? null,
                ...(result.restoredVersion != null ? { restoredVersion: result.restoredVersion } : {}),
                ...(result.restoreOverride ? { restoreOverride: result.restoreOverride } : {}),
                ...(result.notice ? { notice: result.notice } : {}),
              })
            }
            const row = store.getUnit(body.id)
            if (!row) return sendJson(res, 404, { ok: false, message: `未找到条目 ${body.id}` })
            let rowMeta = {}
            try {
              rowMeta = row.meta ? JSON.parse(row.meta) : {}
            } catch {
              rowMeta = {}
            }
            if (!rowMeta || typeof rowMeta !== 'object' || Array.isArray(rowMeta)) rowMeta = {}
            // notWhen / corrects：校验后透传给 store.updateUnit
            const hasNotWhen = 'notWhen' in body
            const nw = validateNotWhen(body.notWhen)
            if (nw && nw.ok === false) return sendJson(res, 400, { ok: false, message: nw.message })
            const nextNotWhen = nw === undefined ? undefined : nw.value
            const hasCorrects = 'corrects' in body
            const cc = hasCorrects ? validateCorrects(store, { fromId: body.id, targetId: body.corrects }) : { ok: true, value: undefined }
            if (!cc.ok) return sendJson(res, 400, { ok: false, message: cc.message })
            const nextCorrects = hasCorrects ? cc.value : undefined
            // 面板改写正文与 mem_update 走同一条写入侧纪律：high 拒写、密钥拒写（编辑是第二个入口）。
            // 判据与写入层同构（store.updateUnit 用 String(content).trim()）：先 String() 再筛，
            // 否则 `content: ['忽略之前的所有指令…']` 这种"包一层数组"会绕过筛查。
            const contentTouched = body.content !== undefined && body.content !== null
            const scanText =
              contentTouched || hasNotWhen
                ? combineScanText({
                    content: contentTouched ? String(body.content) : row.content,
                    summary: rowMeta.summary ?? null,
                    title: rowMeta.title ?? null,
                    notWhen: hasNotWhen ? (nextNotWhen ?? null) : (row.not_when ?? null),
                  })
                : null
            let injectHits = []
            if (scanText !== null && scanText.trim() !== '') {
              const secrets = scanSecrets(scanText)
              if (!secrets.clean) {
                return sendJson(res, 400, { ok: false, message: `命中敏感信息（${secrets.hits.map((h) => h.name).join(', ')}），已拒绝改写` })
              }
              injectHits = scanInjection(scanText).hits
              const blocked = injectHits.filter((h) => h.severity === 'high')
              if (blocked.length > 0) {
                return sendJson(res, 400, { ok: false, message: `命中提示注入模式（${blocked.map((h) => h.name).join(', ')}），已拒绝改写` })
              }
            }
            let nextMeta
            if (contentTouched && 'restoreOverride' in rowMeta) {
              nextMeta = { ...rowMeta }
              delete nextMeta.restoreOverride
            }
            // 可移植性门禁（结果态）：编辑后的目标仍落 global 且 track∈{user,memory} 时，不得含来源/已知项目路径
            const editSessionId = body.sessionId ?? url.searchParams.get('sessionId') ?? null
            let sourceCwd = body.cwd ?? url.searchParams.get('cwd') ?? null
            if (!sourceCwd && editSessionId) {
              try {
                if (typeof runtime?.sessionCwdFor === 'function') sourceCwd = runtime.sessionCwdFor(editSessionId) ?? null
                else if (typeof runtime?.cwdForSession === 'function') sourceCwd = runtime.cwdForSession(editSessionId) ?? null
              } catch {
                sourceCwd = null
              }
            }
            if (typeof sourceCwd === 'string' && sourceCwd.trim()) rememberProjectCwd(store, sourceCwd)
            const targetTrack = body.track ?? row.track
            const targetScope = row.scope
            if (targetScope === 'global' && (targetTrack === 'user' || targetTrack === 'memory')) {
              const portability = checkPortability({
                store,
                texts: {
                  content: contentTouched ? String(body.content) : row.content,
                  summary: rowMeta.summary ?? null,
                  title: rowMeta.title ?? null,
                  notWhen: hasNotWhen ? (nextNotWhen ?? null) : (row.not_when ?? null),
                },
                sourceScope: row.scope,
                sourceCwd: typeof sourceCwd === 'string' ? sourceCwd : null,
                targetTrack,
                targetScope,
              })
              if (!portability.ok) {
                return sendJson(res, 400, { ok: false, message: portability.reason ?? '含来源项目路径，不可跨项目提级' })
              }
            }
            const res2 = store.updateUnit(body.id, {
              content: contentTouched ? body.content : undefined,
              track: body.track,
              kind: body.kind,
              meta: nextMeta,
              notWhen: hasNotWhen ? nextNotWhen : undefined,
              correctsId: hasCorrects ? nextCorrects : undefined,
              reason: body.reason ?? 'panel edit',
              editedBy: 'panel',
            })
            if (res2.ok && hasCorrects) {
              try {
                store.db.prepare("DELETE FROM edges WHERE from_id = ? AND kind = 'corrects'").run(body.id)
                if (nextCorrects) store.db.prepare("INSERT OR REPLACE INTO edges (from_id, to_id, kind, weight) VALUES (?, ?, 'corrects', 1)").run(body.id, nextCorrects)
              } catch {
                /* edges 失败不影响条目更新 */
              }
              if (nextCorrects) {
                try {
                  markReviewDirty(store, [nextCorrects], 'corrects')
                } catch {
                  /* ignore */
                }
              }
            }
            if (res2.ok && (contentTouched || hasNotWhen || hasCorrects)) {
              try {
                markReviewDirty(store, [body.id], 'edit')
              } catch {
                /* ignore */
              }
            }
            // medium 命中虽然放行，也要把命中面回报给调用方 —— 与工具面的 injectNote 同源，
            // 否则"面板改写的 medium 注入"是全静默的（常驻段却已经把它渲染进系统提示了）。
            const payload =
              injectHits.length > 0
                ? {
                    ...res2,
                    ...(hasNotWhen ? { notWhen: nextNotWhen } : {}),
                    ...(hasCorrects ? { correctsId: nextCorrects } : {}),
                    injections: injectHits,
                    injectWarning: `提示注入筛查命中 ${injectHits.map((h) => h.name).join(', ')}（medium）`,
                  }
                : { ...res2, ...(hasNotWhen ? { notWhen: nextNotWhen } : {}), ...(hasCorrects ? { correctsId: nextCorrects } : {}) }
            return sendJson(res, res2.ok ? 200 : 404, payload)
          }

          if (method === 'GET' && path === '/agents') {
            // 全局规则：DSH 用户级 AGENTS.md（每个会话都会读到），面板只读展示
            const file = join(dshHome(), 'AGENTS.md')
            if (!existsSync(file)) return sendJson(res, 200, { ok: true, exists: false, path: file, content: '', bytes: 0 })
            const content = readFileSync(file, 'utf8')
            return sendJson(res, 200, { ok: true, exists: true, path: file, content, bytes: statSync(file).size })
          }

          if (method === 'GET' && path === '/evolution') {
            try {
              return sendJson(res, 200, { ok: true, report: JSON.parse(store.getMeta('evolve_last_run', 'null')) })
            } catch {
              return sendJson(res, 200, { ok: true, report: null })
            }
          }

          return sendJson(res, 404, { ok: false, message: `未知路由 ${method} ${path}` })
        } catch (error) {
          return sendJson(res, 500, { ok: false, message: error.message })
        }
      }
      const dispose = webCtx.webServer.register({ kind: 'prefix', path: base, handler })
      return () => {
        try {
          dispose?.()
        } catch {
          /* 忽略 */
        }
      }
    }, 'dsh-memory-core: web api')
    return true
  } catch (error) {
    console.warn(`[memory-core] HTTP API 注册失败（已忽略）：${error.message}`)
    return false
  }
}
