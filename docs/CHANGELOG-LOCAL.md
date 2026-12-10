# 本地文档对账记录（LOCAL）

> 这份文件**只记"文档 vs 代码"的对账**，不是发版 changelog（发版信息看 `package.json` 的 `version` 与 git log）。
> 每次发现"README 说的和代码做的不一样"，就在这里记一条：**漂移是什么 / 代码在哪 / 怎么改的 / 还剩什么没实现**。
> 判据始终是代码，不是上一版文档。

## 2026-12-10：一批已知漂移的对账

只改 `README.md` / `docs/*.md`；**代码侧随后按评审意见又改了一轮**（`lib/*.js`、`cordis.patch.yml` 的 config 块、`package.json` 的 `description` 都动了），所以下面每条 `file:line` 已按改后代码重核一遍。

| # | 文档原来说 | 代码实际 | 现在的写法 |
|---|---|---|---|
| 1 | 「四通道检索」 | **5 条**：`lexical` / `sparse` / `granularity` / `graph` / `temporal`（`lib/recall.js:40-44`，全部默认 `enabled: true`） | README「检索通道（5 条）」：逐条列权重、配置键与落点，并说明基线保底席位**只**由 C1+C2 决定（`lib/recall.js:1411-1412`） |
| 2 | 尾部「工具面（规划）」只列 5 个 | **12 个** `mem_*`（`lib/tools.js:1376` 的返回数组） | README「工具面（12 个 `mem_*`）」：名字 + 行号 + 顶层参数 + 一句话，另附 `bin/mem.js` 的 CLI 子命令清单 |
| 3 | 没有 `as_of` / `include_expired` / `follow_supersede` | 前两个在 `mem_search` 与 `mem_recall` 都有；`follow_supersede` **只在 `mem_search`**（`nodes` 表没有后继语义，硬加＝假开关） | README「时间旅行」：三参数语义与默认值、`parseAsOf` 四条解析规则、三条已知限制、以及为什么入口不一致 |
| 4 | 没有 session-modes | `lib/session-modes.js`：`capture` / `recall` 两维 × `on|off|inherit`，存 `meta` KV `session-mode:<id>`。**读侧两处闸门已接线，写入口未接线**（工具/API/CLI/面板都没有设置入口） | README「会话级记忆开关」：说清现状、为什么不进同步（`ENTITIES` 只有 `unit/todo/skill`，`lib/sync.js:111`） |
| 5 | 没有声明式配置 | `CONFIG_SCHEMA` / `CONFIG_DEFAULTS` / `validateConfig`（`lib/index.js:80` `:106` `:207`），5 组键 | README「声明式配置（5 组键）」：逐键默认值与范围；**未声明的键原样保留 + 一条 warn，不是忽略**（`lib/index.js:236-245` `:259-292`） |
| 6 | 无 | `lib/obsolete-notices.js`（过时播报）/ `lib/cost-ledger.js`（token 账本）/ `lib/inject.js` 的退化通告 | README「过时播报 / token 成本账本 / 召回退化可见性」：**消费端已接线、生产端未接**的两处（`enqueue` 无调用方；`summary()` 只被评测控制面用）如实写出来 |
| 7 | 「C2' 可选稠密通道」 | `lib/schema.js` 已不再创建 `vectors` 表（`:58-71`，全仓零读写），**稠密通道未实现** | README「检索通道（5 条）」里原文写明老库兼容：留着空表可随时 `DROP TABLE vectors`，删与不删都不影响功能 |
| 8 | `docs/DESIGN-ROFM-ALIGN-v1.md` 结论段写「P1-2 / P1-3 / P1-4 / P2 均未动」 | P1-1~P1-5 **已落地**（落点见 §11）；**P2 四项至今未实施** | 该节保留原文并逐条标 ✅/🚧 + `file:line`；P2 四条给出"为什么判定未做"的 grep 依据 |
| 9 | `lib/index.js:15` 引用 `DESIGN.md §16`，但仓库里没有这个文件（git 历史也没有） | 设计意图的实际载体是 `README.md` + `docs/` 下两份文档 | README「设计文档在哪」：列出三个载体，并给出两条能自证"文件不存在"的命令 |

### 本轮仍然"未实现"的清单（文档里已如实标注，不要当已有能力用）

| 能力 | 现状 | 缺什么 |
|---|---|---|
| 会话级开关的**设置入口** | 只能代码调 `setSessionMode` / `clearSessionMode` 导出 | 工具参数 / HTTP 路由 / CLI 子命令 / 面板开关，四者皆无 |
| 过时播报的**生产者** | 消费端（注入侧 drain + 渲染）已接线 | `supersede` 判定处没有调 `enqueue()`，outbox 永远是空的 |
| 成本账本的**读侧** | 记账已接线（`lib/extract.js:451`） | `mem_status` 未展示，`summary()` 只有评测控制面在用 |
| ROFM 那轮的 **P2 四项** | 全部未做 | 面板召回质量视图 / `mem.js report` / 元数据不进快照用例 / `mem_recall` 未命中提示 |

### 数字对账命令（改了通道数或工具数就跑一次）

无输出 = 一致；打印 `DRIFT` = 文档又漂了。命令全文见 README「设计文档在哪」一节
（它从 `lib/recall.js` 的 `channels` 块数通道、从 `lib/tools.js` 数 `mem_*`，再与 README 标题里的数字比）。
