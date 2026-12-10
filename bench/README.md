# bench —— dsh-memory-core 的评测载体（M1）

**它是什么**：一个能对着**本插件真实代码**跑「写入 → 检索 → 注入 → 判分 → 报告」的离线评测载体。
`bench/harness/dry-run.mjs` 会真的调用 `lib/writer.js` 写入、`lib/recall.js` 检索、
`lib/inject.js` 渲染，并经 `lib/bench-control.js` 记账，最后出 A 组（记忆开）/ B 组（记忆关）对照报告。

**它不是什么**：
- 不是"模型准确率基准"。dry-run 的抽取与判分都是**确定性 stub**（不调模型），
  所以它的准确率衡量的是**检索+注入管线**，不是模型的回答能力。
- 不是 DSH-MemBench 的移植。它的 runner 绑定 prime 的插件 id、会话事件形状与
  `records/*.jsonl` 观测面，那三样在本插件里都不成立（差异见下文「与 DSH-MemBench 的差异取舍」）。

## 目录

```
bench/
├─ README.md                 # 本文件：字段表 + 口径 + 差异取舍
├─ LICENSE-NOTICE.md         # 场景结构的 MIT 出处与许可原文
├─ scenarios/
│  ├─ dialog-food.json       # 对话记忆：多轮教学 → 改版 → 提问
│  └─ workflow-release.json  # 工作流：任务延续 + 流程更新（v1 → v2）
└─ harness/
   ├─ lib.mjs                # 场景装载/校验、抽取 stub、判分 stub、报告渲染
   ├─ dry-run.mjs            # 离线全链路（零 token，退出码即闸门）
   └─ live.mjs               # 真跑入口（骨架：只做参数校验与计划输出）
```

## 快速开始

```bash
# 1) 离线全链路（零 token、临时库、退出码就是闸门结论）
node bench/harness/dry-run.mjs

# 报告另存一份
node bench/harness/dry-run.mjs --out bench/out

# 2) 负控：跳过写入，证明闸门真的会红（预期退出码 1）
node bench/harness/dry-run.mjs --break-capture

# 3) 真跑入口（骨架）：参数校验 + 计划输出
node bench/harness/live.mjs --provider deepseek-official --model deepseek-v4-flash --dry
```

退出码（**脚本契约**，不要改语义）：

| 命令 | 0 | 1 | 2 | 3 | 4 |
|---|---|---|---|---|---|
| `dry-run.mjs` | 管线通 + 闸门过 | 闸门不过 | 用法/场景不合格 | 内部异常 | — |
| `live.mjs` | `--help` / `--dry` 计划完成 | — | 用法/场景不合格 | 缺 API key（明确拒绝） | 参数齐全但真跑通道未接线 |

## 场景 JSON 字段

一个场景 = 一段**会话序列** + 一组**探题**。校验在 `lib.mjs` 的 `validateScenario()` 里，
不合格时 dry-run 直接退出码 2 并列出每条问题与 Fix。

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `id` | ✓ | string | 全局唯一（跨文件重复会被拒），报告按它聚合 |
| `family` | ✓ | `dialog` \| `workflow` | 决定赛道与报告分栏 |
| `marker` |  | string | 该场景独有的词，用于将来检测跨场景污染 |
| `sessions[].kind` | ✓ | `teach` \| `reinforce` \| `change` \| `probe` | `probe` 会话只用于真跑（离线不写入） |
| `sessions[].messages` | ✓ | string[] | 教学/改版的原话（真跑时喂给 Agent） |
| `sessions[].facts` |  | string[] | **抽取 stub 的输入**：作者显式写下的候选记忆事实；省略时 stub 按句末标点切 `messages` |
| `probes[].type` | ✓ | string | 题型标签（`extraction`/`multihop`/`temporal`/`update`/`scene`/`abstention`/`workflow-*`…），只用于分栏统计 |
| `probes[].q` | ✓ | string | 探题原文（也是召回的查询） |
| `probes[].gold` |  | string[] | 应命中的要点；`contains-all` 必填 |
| `probes[].stale` |  | string[] | 已作废/不该复活的信息（`update` 类用；出现即泄漏） |
| `probes[].judge` | ✓ | `contains-all` \| `llm` \| `abstain-llm` | 离线判据见下 |
| `sandboxFiles` |  | object | 工作流赛道的沙箱初始文件（**离线不执行**，留给真跑） |
| `checks` |  | object[] | 工作流产物校验 `{file, contains[]}`（**离线不执行**，留给真跑） |

离线判据（`judgeProbe`，全部确定性）：

| judge | 判 pass 的条件 |
|---|---|
| `contains-all` | `gold` 的每个要点都被**记忆载荷**覆盖（多词要点要求全部出现） |
| `llm` | 离线退化为同一套覆盖判据；真跑由 `live.mjs` 换成模型判卷 |
| `abstain-llm` | 记忆载荷里**不出现** `gold` 或 `stale` 中的任何要点（正确拒答） |

> 「记忆载荷」= 注入文本里的卡片正文行，**不含**段标题。段标题带 `query: <探针原文>`，
> 拿整段判分等于让题面给自己判对（拒答题会系统性假通过）。见 `lib.mjs` 的 `memoryPayload()`。

## 指标口径

| 指标 | 定义 | 口径边界 |
|---|---|---|
| 严格准确率 | 全要点覆盖的探题 / 总探题 | 管线指标，不是模型准确率（判分是 stub） |
| 要点覆盖率 | 覆盖要点数 / 要点总数 | 区分"差一个要点"与"完全没召回" |
| 注入 token | `lib/inject.js` 的 `estimateTokens` 对注入文本求和 | **与插件同口径**（不另写一个 bench 版估算器），仍是估算而非供应商上报 |
| 注入字符 | 注入文本 `length` 之和 | 含卡片标记行与指针行 |
| 每场景耗时 | 该场景 capture+recall+judge 的 `performance.now()` 增量 | 进程内 CPU 时间，不含宿主/模型 |
| 注入轮/求值轮 | `benchControl` 服务账：有注入的轮 / 求值过的轮 | 按 `会话\|轮次` 去重，同轮多次组装只算一轮 |

闸门（`decideGate`，**必须能红**）：A 组注入 token > 0、B 组注入 token == 0、A 组严格通过数 > B 组。
任一条不满足即退出码 1 —— `--break-capture` 就是它的负控。

## `benchControl`：插件侧的注入记账开关（T1）

默认**关闭**。关闭时 `createBenchControl()` 返回 null：不包渲染回调、不注册服务、不写任何 meta 键，
生产路径与改造前逐位一致（`test/lib/bench-control.test.js` 用真跑 `apply()` 的逐字节对照钉住这一点）。

开启方式（只用于评测 profile，不要留在日常 profile 里）：

```yaml
- id: memory-core
  config:
    db: /tmp/memcore-bench/run-1/mem.db
    benchControl: true
```

> **会看到一条告警是设计如此**：`[memory-core] config: 未声明的配置键 'benchControl' 已原样保留`。
> 本仓的 `CONFIG_SCHEMA` 刻意只声明 `db/extract/recall/skeleton/evolve` 五组，且
> `test/lib/config-schema.test.js` 钉住「`cordis.patch.yml` 的 config 块 == `CONFIG_DEFAULTS`」；
> 把 `benchControl` 加进 schema 就必须同时改 patch 默认值（等于给所有用户开一个评测开关）。
> 未声明键的语义是「原样保留 + warn」，所以它照样能生效，且不影响任何现有配置。

服务名与接口（`ctx.get('memory-core-bench')`）：

| 方法 | 返回 |
|---|---|
| `getRecallInjections()` | `{ turns, injectedTurns, injectedChars, totalChars, lastSegments, droppedTurns }` |
| `getDistillUsage()` | `lib/cost-ledger.js` 的 `summary(store)`：`{ runs, input_chars, output_tokens, reasoning_tokens, byLayer, unknown, first_at, last_at }` |
| `reset()` | 清空注入账（**不**清成本账本 —— 成本账是持久化旁路数据，抹掉等于让评测丢掉"这次花了多少"） |

边界（都已单测）：只有 `benchControl === true` 生效（`'true'` / `1` / `{}` 一律不生效）；
`recordSegment` 永不抛错（记账失败只丢那一笔）；轮次表上限 4096，超出丢最旧并计入 `droppedTurns`。

## 与 DSH-MemBench 的差异取舍

已核实的四处不兼容（不重新发现，直接按结论处理）：

| # | DSH-MemBench 的做法 | 本仓为什么不能照做 | 本仓的处理 |
|---|---|---|---|
| 1 | patch 钉插件 id `dsh-memory` 与 config 键 `dataDir` / `extract.minMessages` / `llm.provider` | 本插件 id 是 `memory-core`，配置已声明式（`CONFIG_DEFAULTS`/`CONFIG_SCHEMA`/`validateConfig`），键名不同 | 场景与 harness 只读本仓自己的配置；`benchControl` 走未声明键（见上）；不改 `cordis.patch.yml` |
| 2 | 注入检测扫 `user/message` 的 `source.form === 'recall'` | 本插件三段注入走 `systemPrompt.context`，事件里**没有** `form === 'recall'` → 注入召回率恒为 0 | 由插件侧 `lib/bench-control.js` 在渲染回路上自记账，harness 读服务；dry-run 同时直接读 `renderRecallSection` 的返回值 |
| 3 | 轮询 `<dataDir>/records/*.jsonl` 行数判断蒸馏落袋 | 本插件是 SQLite 单事实源，没有 `records/` 目录 | dry-run 在进程内同步写（stub 抽取），不需要轮询；真跑应改为读 `units` 表 `COUNT(*)` + `cost:ledger` |
| 4 | `retrieval-metrics.mjs` `import { MemoryDb } from '../../dist/store/sqlite.js'` 并读其表布局（`l1_fts`/`record_id`） | 本仓没有 `dist/`，表布局是 `units` + FTS5 影子表，检索参数也不同 | **本轮不做检索层离线复现**（见「已知边界」）；注入 token / 注入轮次已能作为第一信号 |

其它取舍：
- **A/B 都在一个进程里跑**（各开一个临时库），而不是 prime 的"两个 profile 双进程"。
  代价：没测宿主侧的真实会话驱动；收益：零配置、可离线、退出码即结论。真跑骨架 `live.mjs` 里写清了离开这一点还需要什么。
- **探题之间用独立会话**：同一会话里第二次问同一件事会被注入账本的 `seen` 去重挡住，
  那测到的不是检索能力而是"第二轮不重复推"。
- 不复制 prime 的 `--flood` 灌水曲线 / lifecycle / 面板：它们依赖 prime 的重建与 L0 语义，本插件没有对应物。

## 已知边界（读数字前必知）

1. **dry-run 的准确率不是模型准确率**：抽取是 `facts` 直写（或按标点切句），判分是词面覆盖。
   真跑要接 ②③④（见 `live.mjs` 的退出码 4 输出）。当前 dry-run 的典型结果是 A 组 5/8、B 组 1/8、
   A 组注入约 900–1000 token —— 用来判断"接线有没有断"，不用来判断"模型答得好不好"。
2. **没有 recall@k / MRR 的离线复现**：prime 那份实现直接 import 它的 `dist` 并写死 `l1_fts` 表名与阈值，
   本仓 `units` 表 + `lib/recall.js` 的通道融合是另一套形态。要做必须对着 `lib/recall.js` 重写，
   属于下一轮（M2）的活；本轮先用"注入 token / 注入轮次 / 严格准确率"作为信号。
3. **LLM 判卷未接**：`judge: llm` 在离线里退化成词面覆盖。语义题（时序推理、同义改写）会被系统性判低，
   这正是 dry-run 里 `temporal` / `multihop` 常红的原因，不是召回坏了。
4. **真实模型一次都没跑**：本轮硬约束禁真调模型，所以"memory 开 vs 关在真实对话里差多少"这个结论**未验证**。
5. **B 组的 1/8 不是噪声**：`abstention` 题在"没有任何记忆"时天然通过（沉默即正确拒答）。
   闸门因此只要求"A 组严格通过数 > B 组"，并要求 B 组注入 token 为 0（证明记忆关真的关干净了）。

## 场景来源与许可

`bench/scenarios/` 的两个场景结构与题型派生自 **DSH-MemBench**（作者 drscrewdriver，MIT）。
逐文件的出处、改动内容与 MIT 许可原文见 [`LICENSE-NOTICE.md`](./LICENSE-NOTICE.md)。
