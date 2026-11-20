/**
 * M2「证据不灭 + 读时折价」的单测与集成断言。
 *
 * 落点说明：本仓库既有单测全部平铺在 `test/*.test.js`（`npm test` = `node --test test/`），
 * 这里沿用同一落点，不新增目录层级（否则 `node --test test/` 的收集面会变，需要额外验证）。
 *
 * 覆盖三块：
 *   ① 纯函数（`lib/decay-evidence.js`）：恒等、确定数值、状态机、边界、单调性；
 *   ② LEGACY 隔离：破坏式衰减的参数快照与语义标记（证明"另一套语义没被这次改动碰过"）；
 *   ③ 接线（`lib/recall.js`）：默认关闭逐位等价 / 开启后真的参与排序 / **过期不删除**。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeDb, migrate, openDb } from '../lib/db.js'
import { LEGACY_BREAKING_DECAY, clampDecay, confNow, confOf, evaporate, nextStale } from '../lib/decay-evidence.js'
import { EVOLVE_DEFAULTS } from '../lib/evolution.js'
import { recallConfigOf } from '../lib/index.js'
import { DEFAULT_CONFIG, Recall, decaySignalFor } from '../lib/recall.js'
import { Store } from '../lib/store.js'

const DAY = 86400000
const fixed = (x) => x.toFixed(6)

// ───────────────────────────── ① 纯函数 ─────────────────────────────

test('纯函数：decay=0 时 confNow 恒等于 confOf(n)（永不过期，浮点精确相等）', () => {
  const counts = [0, 1, 2, 3, 5, 10, 100, 1e6, 1e15]
  const stales = [0, 1, 7, 30, 365, 1e6, 1e15]
  for (const n of counts) {
    assert.equal(evaporate(0, 1e15), 1, 'decay=0 的折价因子必须是精确的 1')
    for (const stale of stales) {
      // 浮点精确相等，不是近似：decay=0 走的是 `evaporate → 1`，乘积必须逐位不变
      assert.equal(confNow(n, stale, 0), confOf(n), `n=${n} stale=${stale} 时 decay=0 未恒等`)
    }
  }
})

test('纯函数：decay=0.35 的确定数值（保留 6 位小数）', () => {
  // 手算/离线核对过的锚点，任一处公式漂移都会让这组数字变红
  assert.equal(fixed(confOf(0)), '0.500000')
  assert.equal(fixed(confOf(2)), '0.880797') // 0.5 + 0.5·tanh(1)
  assert.equal(fixed(confOf(10)), '0.999955') // 0.5 + 0.5·tanh(5)
  assert.equal(fixed(evaporate(0.35, 0)), '1.000000')
  assert.equal(fixed(evaporate(0.35, 1)), '0.650000')
  assert.equal(fixed(evaporate(0.35, 3)), '0.274625') // 0.65³
  assert.equal(fixed(confNow(10, 3, 0.35)), '0.637300') // 0.5 + 0.499955×0.274625
  assert.equal(fixed(confNow(2, 1, 0.35)), '0.747518') // 0.5 + 0.380797×0.65
  assert.equal(fixed(confNow(10, 0, 0.35)), '0.999955') // stale=0 不打折
})

test('纯函数：nextStale 逐轮累加、changed 清零、脏输入从 0 起算', () => {
  let stale = 0
  for (let i = 1; i <= 4; i += 1) {
    stale = nextStale(stale, false)
    assert.equal(stale, i, `第 ${i} 轮无变化应累加到 ${i}`)
  }
  assert.equal(nextStale(stale, true), 0, '有变化必须清零')
  assert.equal(nextStale(nextStale(0, true), false), 1, '清零后下一轮回到 1')
  assert.equal(nextStale(-100, false), 1, '负的 prevStale 当 0 起算（时钟回拨不留负账）')
  assert.equal(nextStale(Number.NaN, false), 1, 'NaN 当 0 起算')
  assert.equal(nextStale('abc', false), 1, '字符串当 0 起算')
  assert.equal(nextStale(3.9, false), 4, '小数先取整再累加')
  assert.equal(nextStale(2, 'yes'), 0, 'changed 用真值判断（非 boolean 也认）')
})

test('纯函数：n=0 是「不知道」而不是「否定」——置信度恒为 0.5', () => {
  assert.equal(confOf(0), 0.5)
  for (const stale of [0, 1, 30, 1e9]) {
    for (const decay of [0, 0.35, 1]) {
      assert.equal(confNow(0, stale, decay), 0.5, `n=0 时 stale=${stale} decay=${decay} 应恒为中性 0.5`)
    }
  }
})

test('纯函数：n 极大 → 趋近 1 但被 tanh 饱和（不溢出、不超过 1）', () => {
  for (const n of [1e6, 1e15, Number.MAX_VALUE]) {
    const c = confOf(n)
    assert.ok(Number.isFinite(c), `n=${n} 的置信度必须是有限数`)
    assert.ok(c <= 1 && c > 0.999999, `n=${n} 应饱和到 (0.999999, 1]，实际 ${c}`)
    const now = confNow(n, 0, 0.35)
    assert.ok(now > 0.999999 && now <= 1, `n=${n} stale=0 时也应饱和，实际 ${now}`)
  }
})

test('纯函数：stale 极大 → 折到中性 0.5，但永不到 0（证据不灭的数学表述）', () => {
  for (const n of [1, 2, 10, 1e6]) {
    const c = confNow(n, 1e9, 0.35)
    assert.ok(c >= 0.5, `confNow 不得低于 0.5，实际 ${c}`)
    assert.ok(c - 0.5 < 1e-12, `stale 极大时应收敛到 0.5，实际 ${c}`)
  }
  // 折价因子本身会到 0（效力耗尽），但 confNow 仍锁在 0.5 —— 这两件事必须区分开
  assert.equal(evaporate(0.35, 1e9), 0)
  assert.equal(confNow(10, 1e9, 0.35), 0.5)
})

test('纯函数：非法 n 抛 TypeError（NaN / 负数 / 字符串 / null / undefined）', () => {
  const bad = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0.5, '5', 'abc', null, undefined, {}, []]
  for (const value of bad) {
    assert.throws(() => confOf(value), TypeError, `confOf(${String(value)}) 应抛 TypeError`)
    assert.throws(() => confNow(value, 0, 0.35), TypeError, `confNow(${String(value)}, …) 应抛 TypeError`)
  }
  // 合法边界不被误伤
  assert.equal(confOf(0), 0.5)
  assert.equal(fixed(confOf(1)), '0.731059')
})

test('纯函数：decay 被夹到 [0,1]；stale 负数当 0', () => {
  assert.equal(evaporate(0, 5), 1, 'decay=0（含 -1 夹上来）→ 不折价')
  assert.equal(evaporate(-1, 5), 1)
  assert.equal(evaporate(-0.5, 5), 1)
  assert.equal(evaporate(1.5, 2), 0, 'decay>1 夹到 1 → 一次 stale 就耗尽')
  assert.equal(evaporate(1, 1), 0)
  assert.equal(evaporate(1, 0), 1, 'stale=0 时连 decay=1 都不打折（0 次方 = 1）')
  assert.equal(evaporate(0.35, -7), 1, '负 stale 当 0')
  assert.equal(evaporate(0.35, Number.NaN), 1, '非有限 stale 当 0（保守：不折价）')
  assert.equal(evaporate(Number.NaN, 3), 1, '非有限 decay 当 0（保守：保留证据效力）')
  // 夹取后的数值必须与"夹取前语义"一致
  assert.equal(confNow(10, 3, 1.5), confNow(10, 3, 1))
  assert.equal(fixed(confNow(10, 3, 1)), '0.500000')
  // clampDecay 被导出给接线层归因复用：同一条规则，不许两处各写一份
  assert.equal(clampDecay(5), 1)
  assert.equal(clampDecay(1), 1)
  assert.equal(clampDecay(0.35), 0.35)
  assert.equal(clampDecay(0), 0)
  assert.equal(clampDecay(-2), 0)
  assert.equal(clampDecay(Number.NaN), 0)
})

test('纯函数：单调性 —— n 越大越确信；stale 越大越靠近 0.5（严格单调，直到饱和）', () => {
  // 对 n 单调递增
  let prev = confOf(0)
  for (const n of [1, 2, 3, 4, 8, 16, 32]) {
    const cur = confOf(n)
    assert.ok(cur > prev, `confOf 应随 n 严格递增：n=${n} 得 ${cur} ≤ ${prev}`)
    prev = cur
  }
  // 对 stale 单调不增，且严格贴近 0.5
  const n = 6
  const base = confOf(n)
  let last = confNow(n, 0, 0.35)
  assert.equal(last, base, 'stale=0 时不打折')
  for (let stale = 1; stale <= 20; stale += 1) {
    const cur = confNow(n, stale, 0.35)
    assert.ok(cur < last, `confNow 应随 stale 严格递减：stale=${stale} 得 ${cur} ≥ ${last}`)
    assert.ok(cur > 0.5, `再久也高于中性：stale=${stale} 得 ${cur}`)
    last = cur
  }
  // decay 越大，同一 stale 折得越狠（夹取区间内）
  for (const stale of [1, 5, 20]) {
    const soft = confNow(n, stale, 0.1)
    const hard = confNow(n, stale, 0.9)
    assert.ok(soft > hard, `decay 更大应折得更狠：stale=${stale} soft=${soft} hard=${hard}`)
  }
})

// ───────────────────── ② LEGACY 破坏式衰减的隔离 ─────────────────────

test('LEGACY_BREAKING_DECAY：声明为「另一种语义」，且参数快照与 evolution.js 现状一致', () => {
  assert.equal(LEGACY_BREAKING_DECAY.semantics, 'destructive')
  assert.equal(LEGACY_BREAKING_DECAY.deletesEvidence, false, '归档 ≠ 删除：它不删证据，只是隐藏可见性')
  assert.match(LEGACY_BREAKING_DECAY.module, /evolution\.js$/)
  assert.ok(Object.isFrozen(LEGACY_BREAKING_DECAY), '必须是只读常量（它不是开关）')
  // 快照核对：不改 evolution.js 的参数，也不让"文档与代码"漂移
  assert.equal(EVOLVE_DEFAULTS.decayHalfLifeDays, LEGACY_BREAKING_DECAY.halfLifeDays)
  assert.equal(EVOLVE_DEFAULTS.decayGraceDays, LEGACY_BREAKING_DECAY.graceDays)
  assert.equal(EVOLVE_DEFAULTS.archiveBelow, LEGACY_BREAKING_DECAY.archiveBelow)
})

// ───────────────────── ③ 接线（lib/recall.js） ─────────────────────

function fixture(now = Date.now()) {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-decay-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const a = store.insertUnit({
    track: 'memory',
    scope: 'global',
    kind: 'fact',
    content: 'quebec 网关端口 9101 灰度 说明',
    createdAt: now,
  })
  const b = store.insertUnit({
    track: 'memory',
    scope: 'global',
    kind: 'fact',
    content: 'quebec 网关端口 9101 灰度 补充',
    createdAt: now,
  })
  // 只让 b 有证据量（n=50），且刚刚被确认过（stale=0）
  store.db.prepare('UPDATE units SET access_count = 50, last_accessed = ? WHERE id = ?').run(now, b.id)
  return { db, store, now, ids: { a: a.id, b: b.id } }
}

const DECAY_OFF = { boosts: { enabled: false, tieEpsilon: 1 } }

test('接线·默认关闭：decayConfidence 缺省为 0，全部命中 decay=null 且与显式 0 逐位一致', () => {
  const { db, store, now } = fixture()
  assert.equal(DEFAULT_CONFIG.decayConfidence, 0, '默认值必须是中性的 0')
  const plain = new Recall(store, DECAY_OFF)
  const explicit = new Recall(store, { ...DECAY_OFF, decayConfidence: 0 })
  for (const query of ['quebec 网关端口 9101', 'quebec 灰度']) {
    const a = plain.search({ query, scopes: ['global'], k: 5, log: false, now })
    const b = explicit.search({ query, scopes: ['global'], k: 5, log: false, now })
    assert.deepEqual(a.hits.map((h) => h.id), b.hits.map((h) => h.id), `id 序列不一致：${query}`)
    for (const h of a.hits) {
      assert.equal(h.decay, null, `默认关闭时 decays 归因必须为 null：${h.id}`)
      assert.equal(h.score, h.rrf * h.boost, `默认关闭时 score 必须仍是 rrf×boost：${h.id}`)
    }
    // 开启与非开启之间，rrf 本身绝不改变（折价只动 score）；次序会变，所以按 id 逐一比对
    const on = new Recall(store, { ...DECAY_OFF, decayConfidence: 0.35 })
    const c = on.search({ query, scopes: ['global'], k: 5, log: false, now })
    const rrfById = new Map(a.hits.map((h) => [h.id, h.rrf]))
    assert.deepEqual(c.hits.map((h) => h.id).sort(), a.hits.map((h) => h.id).sort(), `折价不得改变命中集合：${query}`)
    for (const h of c.hits) {
      assert.equal(h.rrf, rrfById.get(h.id), `折价不得改 rrf：${h.id}（${query}）`)
    }
  }
  closeDb(db)
})

test('接线·插件配置路径：config.recall.decayConfidence 真的被 Recall 读到（不是文档假开关）', () => {
  const { db, store, now, ids } = fixture()
  // 真实接线路径 = index.js:200 `new Recall(store, recallConfigOf(config))` —— 插件配置把检索参数
  // 放在 `recall` 下，所以这个键必须经由 recallConfigOf 透传；这里直接走同一条路径，防止"文档写了键、
  // 代码读不到"那种假开关（本仓库踩过 evidence.requireTwoChannel 的同一个坑）。
  const byPluginCfg = (cfg) => new Recall(store, recallConfigOf(cfg))
  const off = byPluginCfg({ recall: { ...DECAY_OFF } })
  const on = byPluginCfg({ recall: { ...DECAY_OFF, decayConfidence: 0.35 } })
  assert.equal(off.config.decayConfidence, 0, '省略时必须是默认 0')
  assert.equal(on.config.decayConfidence, 0.35, '插件配置 recall.decayConfidence 必须被读到')
  const q = 'quebec 网关端口 9101 灰度'
  const a = off.search({ query: q, scopes: ['global'], k: 5, log: false, now })
  const b = on.search({ query: q, scopes: ['global'], k: 5, log: false, now })
  assert.deepEqual(a.hits.map((h) => h.id), [ids.a, ids.b])
  assert.deepEqual(b.hits.map((h) => h.id), [ids.b, ids.a], '走插件配置路径也必须真的改变次序')
  closeDb(db)
})

test('接线·开启有效：decayFactor 进入 score，且能把近似平手的两条翻转次序', () => {
  const { db, store, now, ids } = fixture()
  const off = new Recall(store, DECAY_OFF).search({ query: 'quebec 网关端口 9101 灰度', scopes: ['global'], k: 5, log: false, now })
  const onRecall = new Recall(store, { ...DECAY_OFF, decayConfidence: 0.35 })
  const on = onRecall.search({ query: 'quebec 网关端口 9101 灰度', scopes: ['global'], k: 5, log: false, now })

  // 关闭：词面更强的 a（rrf 略高）在前
  assert.deepEqual(off.hits.map((h) => h.id), [ids.a, ids.b], '前提：关闭折价时 a 在前')
  // 开启：b 有证据量（n=50 → confOf≈1）而 a 无证据（n=0 → 0.5），a 的 score 腰斩 → 次序翻转
  assert.deepEqual(on.hits.map((h) => h.id), [ids.b, ids.a], '启用折价后应翻转为 b 在前')

  for (const hit of on.hits) {
    assert.ok(hit.decay, `启用后每条命中都必须带折价归因：${hit.id}`)
    const expect = decaySignalFor(onRecall.corpus.docs.get(hit.id), now, 0.35)
    assert.equal(hit.decay.n, expect.n)
    assert.equal(hit.decay.stale, expect.stale)
    assert.equal(hit.decay.factor, expect.factor, `factor 必须与纯函数一致：${hit.id}`)
    assert.equal(hit.decay.factor, confNow(expect.n, expect.stale, 0.35))
    assert.equal(hit.score, hit.rrf * hit.boost * hit.decay.factor, `score = rrf×boost×decayFactor：${hit.id}`)
  }
  // 具体数值：a 无证据 → 恰好 0.5；b 有 50 次证据且新鲜 → 饱和到 1
  const byId = new Map(on.hits.map((h) => [h.id, h]))
  assert.equal(byId.get(ids.a).decay.factor, 0.5)
  assert.equal(byId.get(ids.b).decay.factor, 1)
  assert.equal(byId.get(ids.a).decay.stale, 0, '同一时刻写入/读取 → stale=0')
  closeDb(db)
})

test('接线·归因口径：decayConfidence 越界时归因记录**夹取后**的值，与 factor 用的是同一个数', () => {
  const { db, store, now } = fixture()
  const q = 'quebec 网关端口 9101 灰度'
  // 配 5：factor 按 1 算（一次 stale 即归中性），归因也必须写 1 —— 写 5 会让复核者按 5 复算出别的数
  const over = new Recall(store, { ...DECAY_OFF, decayConfidence: 5 })
  assert.equal(over.config.decayConfidence, 5, '前提：config 里存的是原始值')
  for (const hit of over.search({ query: q, scopes: ['global'], k: 5, log: false, now }).hits) {
    assert.ok(hit.decay, '启用后必须有归因')
    assert.equal(hit.decay.decay, 1, `归因必须夹到 1，实际 ${hit.decay.decay}`)
    assert.equal(hit.decay.factor, confNow(hit.decay.n, hit.decay.stale, 1), 'factor 与归因必须同一个夹取后值')
    assert.equal(hit.score, hit.rrf * hit.boost * hit.decay.factor)
  }
  // 配负数 → 视为关闭：不进折价分支，归因恒 null（与默认一致）
  for (const hit of new Recall(store, { ...DECAY_OFF, decayConfidence: -3 }).search({ query: q, scopes: ['global'], k: 5, log: false, now }).hits) {
    assert.equal(hit.decay, null, '非正值 = 关闭，归因必须为 null')
  }
  closeDb(db)
})

test('接线·推断口径：stale = floor((now − last_accessed) / 1 天)，无 last_accessed 时回落 created_at', () => {
  const { db, store, now, ids } = fixture()
  // 注意：语料的版本戳（Corpus.ensure）覆盖 access_count / importance / status，**不含 last_accessed**；
  // 只改 last_accessed 不会让旧实例重建语料 —— 所以这里每条断言都用**新建的 Recall**（新 Corpus）。
  const freshRecall = () => new Recall(store, { decayConfidence: 0.35 })
  const sigOf = (recall, id) => decaySignalFor(recall.corpus.docs.get(id), now, 0.35)

  // b 的 last_accessed = now → stale 0；把 a 的 last_accessed 设成 45 天前 → stale 45
  store.db.prepare('UPDATE units SET access_count = 3, last_accessed = ? WHERE id = ?').run(now - 45 * DAY, ids.a)
  const r1 = freshRecall()
  r1.corpus.ensure()
  const a = sigOf(r1, ids.a)
  assert.equal(a.n, 3)
  assert.equal(a.stale, 45, `45 天前确认过的条目 stale 应为 45，实际 ${a.stale}`)
  assert.equal(a.factor, confNow(3, 45, 0.35))

  const b = sigOf(r1, ids.b)
  assert.equal(b.n, 50)
  assert.equal(b.stale, 0, '刚刚确认过 → stale=0')

  // 只有 created_at（从未取回）→ 用写入时间兜底，且 n=0
  const c = store.insertUnit({
    track: 'memory',
    scope: 'global',
    kind: 'fact',
    content: 'rome 端口 9201 从未取回',
    createdAt: now - 10 * DAY,
  })
  const r2 = freshRecall()
  r2.corpus.ensure()
  const cSig = sigOf(r2, c.id)
  assert.equal(cSig.n, 0, '从未取回过 → n=0')
  assert.equal(cSig.stale, 10, '回落 created_at 算 stale')
  assert.equal(cSig.factor, 0.5, 'n=0 时折价因子恰好是中性 0.5')
  closeDb(db)
})

test('接线·脏值不炸：access_count 非有限 / last_accessed 非法时按保守值处理', () => {
  // 纯函数对脏 n 抛错，热路径的边界归一化必须挡住它（否则一次检索整体失败）
  assert.equal(decaySignalFor({ accessCount: Number.NaN, lastAccessed: null, createdAt: 0 }, 0, 0.35).n, 0)
  assert.equal(decaySignalFor({ accessCount: 'abc', createdAt: 0 }, 0, 0.35).n, 0)
  assert.equal(decaySignalFor({ accessCount: -5, createdAt: 0 }, 0, 0.35).n, 0)
  assert.equal(decaySignalFor({ accessCount: 5, lastAccessed: 'x', createdAt: 0 }, 0, 0.35).stale, 0, '时间不可知 → stale=0')
  assert.equal(decaySignalFor(null, 0, 0.35).factor, 1, '没有条目 → 中性')
  assert.equal(decaySignalFor({ accessCount: 5 }, 0, 0).factor, 1, 'decay=0 → 恒 1')
  // 负 stale（时钟回拨）不允许出现
  assert.ok(decaySignalFor({ accessCount: 5, lastAccessed: 1000 }, 0, 0.35).stale >= 0)
})

test('集成·过期不删除：大 stale 之后原文仍能读回，且库里一行不少', () => {
  const now = Date.now()
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'memcore-decay-int-')), 'mem.db'))
  migrate(db)
  const store = new Store(db)
  const text = 'sierra 的证据不灭：这条记忆过期很久之后仍然必须能原样读回。'
  const { id } = store.insertUnit({ track: 'memory', scope: 'global', kind: 'fact', content: text, createdAt: now })
  store.db.prepare('UPDATE units SET access_count = 5, last_accessed = ? WHERE id = ?').run(now - 5000 * DAY, id)

  const countBefore = store.db.prepare('SELECT COUNT(*) AS n FROM units').get().n
  const recall = new Recall(store, { ...DECAY_OFF, decayConfidence: 0.35 })
  const res = recall.search({ query: 'sierra 证据不灭 过期', scopes: ['global'], k: 5, log: false, now })

  const hit = res.hits.find((h) => h.id === id)
  assert.ok(hit, '大 stale 的条目仍必须能召回（折价只降权，不驱逐）')
  assert.equal(hit.content, text, '召回正文必须与写入原文逐字节一致')
  assert.equal(hit.decay.stale, 5000, '推断口径：5000 天未确认')
  assert.equal(hit.decay.factor, 0.5, 'n=5 的证据在 5000 天后折到中性 0.5 —— 不是 0')
  assert.ok(hit.decay.factor >= 0.5, '折价永不低于 0.5')

  // 库层面：一行不少、状态未变、证据量未丢、原文仍在（"证据不灭"可核对的事实）
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM units').get().n, countBefore, '检索不得删除任何行')
  const row = store.getUnit(id)
  assert.ok(row, 'mem_get 路径（getUnit）仍能取到该条')
  assert.equal(row.status, 'active', '读时折价不得改 status')
  assert.equal(Number(row.access_count), 5, 'access_count 是证据量，只增不删')
  assert.equal(row.content, text)

  // 极端 stale 下同样成立（1e9 天）
  for (const days of [0, 1, 365, 100000, 1e6]) {
    store.db.prepare('UPDATE units SET last_accessed = ? WHERE id = ?').run(now - days * DAY, id)
    const again = new Recall(store, { ...DECAY_OFF, decayConfidence: 0.35 }).search({
      query: 'sierra 证据不灭 过期',
      scopes: ['global'],
      k: 5,
      log: false,
      now,
    })
    const h = again.hits.find((x) => x.id === id)
    assert.ok(h && h.content === text, `stale=${days} 天时仍必须读回原文`)
    assert.ok(h.decay.factor >= 0.5 && h.decay.factor <= 1, `stale=${days} 天时折价因子越界：${h.decay.factor}`)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM units').get().n, countBefore, `stale=${days} 天时行数变了`)
  }
  closeDb(db)
})
