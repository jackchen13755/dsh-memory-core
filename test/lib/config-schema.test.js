/**
 * T1：声明式配置 schema（`lib/index.js` 的 `Config` / `CONFIG_SCHEMA` / `validateConfig`）
 * + T3：`vectors` 死表删除与新老库兼容。
 *
 * 这两件事放同一个文件，因为它们共用同一个断言底座：**"声明面"必须与"行为面"一致**。
 *   - T1 的失败模式：schema 写了、宿主看得见，但 `apply()` 不读它 → 又一个"声明了但没人读"的假配置
 *     （本仓 §0.4 反复踩过的同型病）。所以这里既有**纯函数边界用例**，也有**接线断言**。
 *   - T3 的失败模式：DDL 删了，但老库启动路径依赖它 / 或顺手升了 `SCHEMA_VERSION`
 *     把 `scripts/verify-features.mjs` 弄红。
 *
 * 铁律：不碰真实库（$DSH_HOME/memory-core/mem.db），一律 mkdtemp 临时库。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, currentVersion, migrate, openDb, quickCheck } from '../../lib/db.js'
import { apply, CONFIG_DEFAULTS, CONFIG_SCHEMA, Config, validateConfig } from '../../lib/index.js'
import { LEGACY_EMPTY_TABLES, MIGRATIONS, SCHEMA_VERSION } from '../../lib/schema.js'
import { Store } from '../../lib/store.js'

const ROOT = new URL('../..', import.meta.url).pathname

/** 归一：收集告警，静音 console（测试输出不该被 warn 淹没）。 */
function norm(raw) {
  const warnings = []
  const { config } = validateConfig(raw, { warn: (m) => warnings.push(m) })
  return { config, warnings }
}

// ─────────────────────────────────────────────────────────────
// 一、T1：config schema 的边界输入
// ─────────────────────────────────────────────────────────────

test('空输入：{} / undefined / null 都得到完整默认值且**零告警**', () => {
  for (const raw of [{}, undefined, null]) {
    const { config, warnings } = norm(raw)
    assert.deepEqual(warnings, [], `空输入不应告警：${JSON.stringify(raw)}`)
    assert.equal(config.db, null)
    for (const group of ['extract', 'recall', 'skeleton', 'evolve', 'review']) {
      assert.deepEqual(config[group], { ...CONFIG_DEFAULTS[group] }, `${group} 默认值不一致`)
    }
  }
  // 缺省的组也要补齐（下游 `{...EXTRACT_DEFAULTS, ...config.extract}` 因此永远拿到完整键集）
  assert.deepEqual(norm({ extract: {} }).config.extract, { ...CONFIG_DEFAULTS.extract })
})

test('类型错：布尔/数字/字符串写错类型一律回落默认，并各留一条 warn', () => {
  const cases = [
    ['extract.enabled', { extract: { enabled: 'yes' } }, 'enabled', true],
    ['extract.auto', { extract: { auto: 1 } }, 'auto', true],
    ['recall.persistSeen', { recall: { persistSeen: 'true' } }, 'persistSeen', true],
    ['skeleton.enabled', { skeleton: { enabled: null } }, 'enabled', true],
    ['evolve.enabled', { evolve: { enabled: {} } }, 'enabled', true],
    ['review.enabled', { review: { enabled: 'yes' } }, 'enabled', true],
    ['review.dryRun', { review: { dryRun: 0 } }, 'dryRun', true],
    ['review.allowModelDecide', { review: { allowModelDecide: 'false' } }, 'allowModelDecide', false],
    ['review.dailyBudget', { review: { dailyBudget: 'abc' } }, 'dailyBudget', 20],
    ['recall.maxCorpusDocs', { recall: { maxCorpusDocs: 'abc' } }, 'maxCorpusDocs', 20000],
    ['extract.maxMessages', { extract: { maxMessages: NaN } }, 'maxMessages', 200],
    ['extract.idleMinutes', { extract: { idleMinutes: Infinity } }, 'idleMinutes', 3],
  ]
  for (const [name, raw, field, expected] of cases) {
    const { config, warnings } = norm(raw)
    const group = name.split('.')[0]
    assert.equal(config[group][field], expected, `${name} 应回落 ${expected}`)
    assert.equal(warnings.filter((w) => w.includes(name)).length, 1, `${name} 应恰好 1 条告警：${JSON.stringify(warnings)}`)
  }
  // 顶层整体类型错：不抛，整份按默认
  const bad = norm('不是对象')
  assert.deepEqual(bad.config.extract, { ...CONFIG_DEFAULTS.extract })
  assert.equal(bad.warnings.length, 1)
  // db 类型错
  const dbBad = norm({ db: 123 })
  assert.equal(dbBad.config.db, null)
  assert.match(dbBad.warnings[0], /`db` 应为非空字符串或 null/)
})

test('越界值：夹到边界（不是回默认），非整数的整数键取整；每条都留 warn', () => {
  const { config, warnings } = norm({
    extract: { minTurns: 0, maxMessages: 3.7, maxItemsPerRun: 999, maxTranscriptChars: 1 },
    recall: { maxCorpusDocs: 1e9, decayConfidence: 5 },
    evolve: { intervalMinutes: 0 },
    skeleton: { maxMessages: -3 },
    review: { dailyBudget: 999, batchSize: 0, staleDays: 0, autoArchiveDays: -1 },
  })
  assert.equal(config.extract.minTurns, 1) // 下界
  assert.equal(config.extract.maxMessages, 4) // 3.7 → 4
  assert.equal(config.extract.maxItemsPerRun, 100) // 上界
  assert.equal(config.extract.maxTranscriptChars, 1000) // 下界
  assert.equal(config.recall.maxCorpusDocs, 1000000) // 上界
  assert.equal(config.recall.decayConfidence, 1) // 上界（>1 会越权折价）
  assert.equal(config.evolve.intervalMinutes, 1) // 下界（0 会让巡演每次 tick 都跑）
  assert.equal(config.skeleton.maxMessages, 1) // 下界
  assert.equal(config.review.dailyBudget, 200) // 上界
  assert.equal(config.review.batchSize, 1) // 下界
  assert.equal(config.review.staleDays, 1) // 下界
  assert.equal(config.review.autoArchiveDays, 0) // 下界（0 = 不清扫）
  assert.ok(warnings.length >= 8, `每条越界都应有告警，实际 ${warnings.length}`)
  // 上下界闭合：合法边界值原样通过、不告警
  const atBounds = norm({
    recall: { decayConfidence: 0, maxCorpusDocs: 1 },
    evolve: { intervalMinutes: 1440 },
    review: { dailyBudget: 0, batchSize: 1, staleDays: 365, autoArchiveDays: 0 },
  })
  assert.deepEqual(atBounds.warnings, [], '边界值本身必须合法')
  assert.equal(atBounds.config.recall.decayConfidence, 0)
  assert.equal(atBounds.config.review.dailyBudget, 0, 'dailyBudget=0 = 不发任何评审请求，必须原样通过')
})

test('未知键：**原样保留 + warn**，绝不丢弃（保留是刻意的，见 index.js 文件头第 2 条）', () => {
  const raw = {
    // 顶层：代码真的在读、但不在 6 组声明面里的键
    residentOrder: 601,
    recent: { enabled: false },
    prompts: { seed: false },
    skillsDir: '/tmp/skills',
    writeGuard: 5,
    // 组内：`extract.distill` 是 README 文档化的（reasoningEffort 等），必须活着出去
    extract: { distill: { reasoningEffort: 'low', maxTokens: 900 } },
    recall: { channels: { graph: { enabled: false } } },
  }
  const { config, warnings } = norm(raw)
  // review 现在是第 6 组声明键：不再按「未声明键」原样保留，而是归一成补齐 7 个默认键的完整对象
  assert.deepEqual(config.review, { ...CONFIG_DEFAULTS.review })
  assert.equal(config.residentOrder, 601)
  assert.deepEqual(config.recent, { enabled: false })
  assert.deepEqual(config.prompts, { seed: false })
  assert.equal(config.skillsDir, '/tmp/skills')
  assert.equal(config.writeGuard, 5)
  assert.deepEqual(config.extract.distill, { reasoningEffort: 'low', maxTokens: 900 })
  assert.deepEqual(config.recall.channels, { graph: { enabled: false } })
  // 每个未声明的键都点名告警（发现性：不静默）
  for (const needle of ['`residentOrder`', '`recent`', '`prompts`', '`skillsDir`', '`writeGuard`', '`extract.distill`', '`recall.channels`']) {
    assert.ok(warnings.some((w) => w.includes(needle)), `未对 ${needle} 告警：${JSON.stringify(warnings)}`)
  }
  assert.ok(!warnings.some((w) => w.includes('`review`')), `review 已声明，不应再被告警：${JSON.stringify(warnings)}`)
  // 声明键仍按规则归一（未被"保留"逻辑吞掉）
  assert.equal(config.extract.enabled, true)
})

test('review 组声明：默认值、逐字段类型/边界、部分配置补齐（第 6 组键）', () => {
  // 默认值（lead 决定：默认开启，但只产生 pending 建议；任何模式都不改 units）
  assert.deepEqual(CONFIG_DEFAULTS.review, {
    enabled: true,
    dryRun: true,
    dailyBudget: 20,
    batchSize: 8,
    staleDays: 30,
    autoArchiveDays: 14,
    allowModelDecide: false,
  })
  assert.ok(CONFIG_SCHEMA.review, 'review 必须已声明为第 6 组键')
  assert.deepEqual(Object.keys(CONFIG_SCHEMA.review.fields).sort(), Object.keys(CONFIG_DEFAULTS.review).sort(), 'schema 字段与默认值键集必须一致')
  for (const [field, spec] of Object.entries(CONFIG_SCHEMA.review.fields)) {
    assert.equal(spec.default, CONFIG_DEFAULTS.review[field], `review.${field} 的 schema default 与 CONFIG_DEFAULTS 不一致`)
  }
  assert.equal(CONFIG_SCHEMA.review.fields.dailyBudget.min, 0)
  assert.equal(CONFIG_SCHEMA.review.fields.dailyBudget.max, 200)
  assert.equal(CONFIG_SCHEMA.review.fields.batchSize.min, 1)
  assert.equal(CONFIG_SCHEMA.review.fields.batchSize.max, 50)
  assert.equal(CONFIG_SCHEMA.review.fields.staleDays.min, 1)
  assert.equal(CONFIG_SCHEMA.review.fields.staleDays.max, 365)
  assert.equal(CONFIG_SCHEMA.review.fields.autoArchiveDays.min, 0)
  assert.equal(CONFIG_SCHEMA.review.fields.autoArchiveDays.max, 365)

  // 部分配置：补齐全 7 键、不告警、不改其它组
  const partial = norm({ review: { autoArchiveDays: 3 } })
  assert.deepEqual(partial.warnings, [])
  assert.deepEqual(partial.config.review, { ...CONFIG_DEFAULTS.review, autoArchiveDays: 3 })
  // 显式关闭评审：enabled 原样通过（用户可 opt-out）
  const off = norm({ review: { enabled: false } })
  assert.deepEqual(off.warnings, [])
  assert.equal(off.config.review.enabled, false)
  // 非整数/越界收敛
  const raw = norm({ review: { dailyBudget: 1.6, batchSize: 100 } })
  assert.equal(raw.config.review.dailyBudget, 2)
  assert.equal(raw.config.review.batchSize, 50)
  assert.equal(raw.warnings.length, 2)
  // 整组类型错：回落整组默认 + 1 条告警
  const bad = norm({ review: 'on' })
  assert.deepEqual(bad.config.review, { ...CONFIG_DEFAULTS.review })
  assert.equal(bad.warnings.length, 1)
})

test('归一幂等：合法配置再归一一次 → 逐键相等且**不再出现归一告警**（否则每次启动都刷 warn）', () => {
  const first = norm({ extract: { auto: false, minTurns: 5 }, recall: { decayConfidence: 0.3 } })
  const second = norm(first.config)
  assert.deepEqual(second.warnings, [], '无需归一的配置不该再告警')
  assert.deepEqual(second.config, first.config)

  // 未声明的键是**刻意保留**的，所以第二轮仍会为它告警一次（每次装配一次，不是每回合）——
  // 这是"发现性"的代价，代价有界（每个键一条），但值必须逐键不变。
  const withExtra = norm({ review: { autoArchiveDays: 7 }, extract: { distill: { maxTokens: 900 } } })
  const again = norm(withExtra.config)
  assert.deepEqual(again.config, withExtra.config)
  assert.deepEqual(
    again.warnings.map((w) => w.replace(/^.*`([^`]+)`.*$/, '$1')).sort(),
    ['extract.distill'],
    `第二轮只该剩未声明键的告警：${JSON.stringify(again.warnings)}`,
  )
  assert.equal(withExtra.config.review.autoArchiveDays, 7, 'review 是声明组：部分字段要保留并补齐默认')
})

test('原型污染面：`__proto__` / `constructor` / `prototype` 被丢弃并告警（配置来自 JSON 反序列化）', () => {
  // JSON.parse 会造出**自有** `__proto__`；若原样保留，归一结果的原型就被改了，
  // 下游所有 `config.xxx` 都会凭空多出属性。这是"未声明键一律保留"必须配的护栏。
  const raw = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"extract":{"__proto__":{"nested":true}}}')
  const { config, warnings } = norm(raw)
  assert.equal({}.polluted, undefined, '全局原型不得被污染')
  assert.equal(Object.prototype.hasOwnProperty.call(config, '__proto__'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(config, 'constructor'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(config.extract, '__proto__'), false)
  assert.equal({}.nested, undefined)
  assert.equal(config.extract.enabled, true, '声明键照常归一')
  for (const needle of ['`__proto__`', '`constructor`', '`extract.__proto__`']) {
    assert.ok(warnings.some((w) => w.includes(needle)), `未对 ${needle} 告警：${JSON.stringify(warnings)}`)
  }
})

test('告警有上界：不因一条脏配置刷屏（>50 条后省略）', () => {
  const raw = {}
  for (let i = 0; i < 80; i += 1) raw[`unknown${i}`] = i
  const { warnings } = norm(raw)
  assert.ok(warnings.length <= 51, `告警应有上界，实际 ${warnings.length}`)
})

// ─────────────────────────────────────────────────────────────
// 二、T1：宿主 cordis 约定（Standard Schema v1）
// ─────────────────────────────────────────────────────────────

/**
 * 逐字复刻 `@deepseek-ai/cordis` 的 `resolveConfig()`（该包 lib/index.js:244）：
 *   `const result = runtime.Config['~standard'].validate(config)`
 *   `if ('then' in result) throw TypeError`；`result.issues` → ValidationError；否则用 `result.value`。
 * 复刻而不是 import：宿主可能不存在（headless），但契约必须被钉住。
 */
function cordisResolveConfig(runtime, config) {
  if (!runtime.Config) return config
  const result = runtime.Config['~standard'].validate(config)
  if ('then' in result) throw new TypeError('Async config validation is not supported')
  if (result.issues) throw new Error(`ValidationError: ${JSON.stringify(result.issues)}`)
  return result.value
}

test('Config 是 Standard Schema v1：version=1、validate 同步、**永不给 issues**', () => {
  const std = Config['~standard']
  assert.equal(std.version, 1)
  assert.equal(typeof std.validate, 'function')
  for (const raw of [{}, undefined, null, 'x', 0, [], { db: 1 }, { extract: 'nope' }, { recall: { decayConfidence: 'NaN' } }]) {
    const result = std.validate(raw)
    assert.equal(typeof result.then, 'undefined', 'validate 不得返回 Promise（cordis 会直接 throw）')
    assert.equal(result.issues, undefined, `非法输入也不得给 issues（否则整个插件树加载失败）：${JSON.stringify(raw)}`)
    assert.equal(typeof result.value, 'object')
  }
  // 复刻宿主解析：任何合法/非法配置都能装配，且得到归一后的完整形状
  const resolved = cordisResolveConfig({ Config }, { extract: { maxMessages: 'oops' }, junk: 1 })
  assert.equal(resolved.extract.maxMessages, 200)
  assert.equal(resolved.junk, 1)
})

test('接线：apply() 真的用归一后的 config（否则就是一个"声明了但没人读"的假 schema）', () => {
  const src = readFileSync(join(ROOT, 'lib/index.js'), 'utf8')
  assert.match(src, /export function apply\(ctx, rawConfig = \{\}\) \{/, 'apply 的形参应改名为 rawConfig（避免与归一结果同名遮蔽）')
  const applyBody = src.slice(src.indexOf('export function apply('))
  assert.match(applyBody.slice(0, 2000), /const config = validateConfig\(rawConfig/, 'apply 必须在最前归一配置')
})

// ─────────────────────────────────────────────────────────────
// 三、T1：cordis.patch.yml 的 config 块与单一事实源一致（防漂移）
// ─────────────────────────────────────────────────────────────

/**
 * 极简 yml 解析：只吃**我们自己写的那种形状**（缩进层级 + `key: 标量` + `#` 行内注释）。
 * 刻意不引 yaml 依赖：本仓零 dependencies，为一条漂移断言引依赖不值得。
 */
function parsePatchConfig(text) {
  const lines = text.split('\n')
  const start = lines.findIndex((l) => /^\s*config:\s*$/.test(l))
  assert.notEqual(start, -1, 'cordis.patch.yml 必须含 config: 块')
  const baseIndent = lines[start].match(/^(\s*)/)[1].length
  const root = {}
  const stack = [{ indent: baseIndent, node: root }]
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) continue
    const indent = line.match(/^(\s*)/)[1].length
    if (indent <= baseIndent) break
    const m = /^\s*([A-Za-z0-9_]+):\s*(.*)$/.exec(line)
    assert.ok(m, `config 块里有解析不了的行：${JSON.stringify(line)}`)
    const [, key, rawValue] = m
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1].node
    const value = rawValue.split('#')[0].trim()
    if (value === '') {
      parent[key] = {}
      stack.push({ indent, node: parent[key] })
      continue
    }
    if (value === 'null') parent[key] = null
    else if (value === 'true') parent[key] = true
    else if (value === 'false') parent[key] = false
    else if (/^-?\d+(\.\d+)?$/.test(value)) parent[key] = Number(value)
    else parent[key] = value.replace(/^['"]|['"]$/g, '')
  }
  return root
}

test('patch 的 config 块 == CONFIG_DEFAULTS（改一边不改另一边必须红）', () => {
  const text = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  const parsed = parsePatchConfig(text)
  assert.deepEqual(parsed, JSON.parse(JSON.stringify(CONFIG_DEFAULTS)))
  // schema 声明的每个键都必须在 patch 里出现（发现性：默认值不能只活在代码里）
  for (const [group, spec] of Object.entries(CONFIG_SCHEMA)) {
    if (group === 'db') continue
    for (const field of Object.keys(spec.fields)) {
      assert.notEqual(parsed[group]?.[field], undefined, `patch 缺少 ${group}.${field}`)
    }
  }
})

test('判定逻辑不在配置文件里：patch 只留数据，不许出现判定表达式', () => {
  const text = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  for (const pattern of ['\\.every(', '\\.some(', '\\.filter(', '\\.includes(', 'new Set(', '??', '||']) {
    assert.ok(!text.includes(pattern), `cordis.patch.yml 出现判定表达式 ${pattern}：判定必须留在 validateConfig()`)
  }
  // 反证：判定确实存在于可 require 的模块里（不是被搬到哪里藏起来了）
  assert.equal(typeof validateConfig, 'function')
  assert.equal(typeof CONFIG_SCHEMA, 'object')
})

// ─────────────────────────────────────────────────────────────
// 四、T3：vectors 死表删除 + 老库兼容
// ─────────────────────────────────────────────────────────────

function tmpDbPath(tag) {
  return join(mkdtempSync(join(tmpdir(), `memcore-${tag}-`)), 'mem.db')
}

test('T3：新库不再创建 vectors（DDL 已从 V1 删除）', () => {
  assert.ok(LEGACY_EMPTY_TABLES.includes('vectors'), 'vectors 应登记在 LEGACY_EMPTY_TABLES')
  // 行首锚定：注释里提到这句 SQL（"这里曾有 …"）不算 DDL，真 DDL 才该红
  assert.ok(!/^\s*CREATE\s+TABLE[^;]*\bvectors\b/im.test(MIGRATIONS[0].sql), 'V1 里不得再有 vectors 的 DDL')
  const db = openDb(tmpDbPath('t3-fresh'))
  migrate(db)
  const leftovers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vectors'").all()
  assert.deepEqual(leftovers.map((r) => r.name), [], '新库不该有 vectors 表')
  // 四通道需要的表都在
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all().map((r) => r.name))
  for (const required of ['units', 'units_fts', 'edges', 'recall_log', 'nodes', 'node_edges']) {
    assert.ok(names.has(required), `缺表 ${required}`)
  }
  assert.equal(quickCheck(db).ok, true)
  closeDb(db)
})

test('T3：老库（v6 + 残留 vectors 表）再启动不炸，表原样留着、数据不丢、版本不跳', () => {
  const path = tmpDbPath('t3-legacy')
  // ① 造一个"老库"：跑完最新（v6）迁移，再手动补上老版本会建的 vectors 空表
  let db = openDb(path)
  migrate(db)
  db.exec(`CREATE TABLE vectors (id TEXT NOT NULL, embedder_id TEXT NOT NULL, dim INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, embedder_id))`)
  db.prepare("INSERT INTO units (id, track, scope, kind, content, tokens, content_hash, created_at, updated_at, importance, pinned, access_count, status, version, lamport) VALUES ('u-old','memory','global','fact','老库里的记忆','x','h-old',1,1,0.5,0,0,'active',1,0)").run()
  closeDb(db)

  // ② 新版本启动路径：openDb + migrate（这就是 index.js 的 openStore 干的事）
  db = openDb(path)
  const res = migrate(db) // 不抛就是核心断言
  assert.equal(res.applied, 0, '已是最新（v6），不应重放任何迁移')
  assert.equal(res.from, res.to)
  assert.equal(currentVersion(db), SCHEMA_VERSION)
  const vectors = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vectors'").all()
  assert.equal(vectors.length, 1, '老库残留的 vectors 表应原样留着（不 DROP，不可逆操作不放进启动路径）')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 0, '它应当一直是空表（全仓零写入）')
  // 老数据仍可读、写入路径仍可用
  assert.equal(db.prepare("SELECT content FROM units WHERE id = 'u-old'").get().content, '老库里的记忆')
  const store = new Store(db)
  const fresh = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: '新库路径写一条' })
  assert.ok(fresh?.id, '老库升级后仍必须能写')
  assert.equal(quickCheck(db).ok, true)
  closeDb(db)
})

test('T3：SCHEMA_VERSION === 6（verify-features 的临时库硬断言与真实库期望必须同进退）', () => {
  // schemas v6（记忆提纯 P0–P2）：新增 units.not_when / units.corrects_id / review_state 表。
  // 临时库功能自检里硬断言 v === 6；真实库只读快照的期望版本从 SCHEMA_VERSION 取值（低于期望只告警）。
  assert.equal(SCHEMA_VERSION, 6)
  const verifySrc = readFileSync(join(ROOT, 'scripts/verify-features.mjs'), 'utf8')
  assert.match(verifySrc, /v === 6/, 'verify-features 的临时库断言必须硬断言 6 —— 两者必须同进退')
  assert.match(verifySrc, /SCHEMA_VERSION === 6/, 'verify-features 必须断言 SCHEMA_VERSION === 6')
  assert.match(verifySrc, /const expectedSchema = SCHEMA_VERSION/, '真实库快照期望版本必须跟 SCHEMA_VERSION 同源')
})

// ───────── F9：同一次加载里未声明键只该告警一次（两路 warn = 预算被吃一半）────

/** 最小假 ctx：只为让 `apply()` 走到配置归一与装配完成（不注册任何真实能力）。 */
function fakeApplyCtx() {
  const disposers = []
  const toolsCtx = {
    get: () => undefined,
    tools: { register: () => () => {} },
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return d
    },
  }
  const ctx = {
    get: (name) => (name === 'tools' ? toolsCtx.tools : undefined),
    on: () => {},
    provide: () => () => {},
    inject: (deps, cb) => {
      if (Array.isArray(deps) && deps.includes('tools')) cb(toolsCtx)
    },
    effect: (fn) => {
      const d = typeof fn === 'function' ? fn() : undefined
      if (typeof d === 'function') disposers.push(d)
      return d
    },
  }
  return { ctx, disposers }
}

test('F9：{residentOrder:[], recent:{}} 过完整链路（resolveConfig → apply）后每键只告警 1 次', () => {
  const dbFile = join(mkdtempSync(join(tmpdir(), 'memcore-f9-')), 'mem.db')
  const raw = { db: dbFile, residentOrder: [], recent: {} }

  // 告警捕获必须**覆盖整条链路**：只在 apply 那一段捕获的话，声明面重复告警会藏在捕获窗口之外，
  // 反而让这条断言失去判别力（实测：mutant 能在那种写法下漏过）。
  const warns = []
  const originalWarn = console.warn
  const fake = fakeApplyCtx()
  console.warn = (msg) => warns.push(String(msg))
  let resolved
  try {
    // ① 宿主的声明面：cordis 的 resolveConfig 会先调它，且**可能反复调**（热重载 / 面板预校验）
    resolved = cordisResolveConfig({ Config }, raw)
    cordisResolveConfig({ Config }, raw)
    assert.deepEqual(warns, [], `声明面必须是纯的、不许告警（可能被宿主反复调用）：${warns.join(' | ')}`)

    // 归一语义不变：未声明键原样保留、声明键补默认
    assert.deepEqual(resolved.review, { ...CONFIG_DEFAULTS.review }, 'review 是声明组，必须补齐 7 个默认键')
    assert.deepEqual(resolved.residentOrder, [])
    assert.deepEqual(resolved.recent, {}, '未声明键必须原样保留（不许因为去重告警而丢掉它）')
    assert.equal(resolved.extract.maxMessages, CONFIG_DEFAULTS.extract.maxMessages)
    assert.equal(resolved.db, dbFile)

    // ② 装配面：apply() 是告警的唯一出口 → 它才该各说一次
    apply(fake.ctx, resolved)
  } finally {
    console.warn = originalWarn
    for (const dispose of fake.disposers) {
      try {
        dispose()
      } catch {
        /* 清理失败不影响断言 */
      }
    }
  }

  for (const key of ['residentOrder', 'recent']) {
    const hits = warns.filter((w) => w.includes(`\`${key}\``))
    assert.equal(hits.length, 1, `未声明键 ${key} 应恰好 1 条告警，实际 ${hits.length} 条；全部告警：${warns.join(' | ')}`)
  }
  assert.equal(warns.filter((w) => w.includes('`review`')).length, 0, `review 已声明，不应告警：${warns.join(' | ')}`)
})
