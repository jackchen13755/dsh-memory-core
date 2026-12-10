# 第三方代码与场景的来源声明（MIT）

本目录（`bench/`）的场景结构、题型设计与报告口径参考了 **DSH-MemBench**：

- 项目：DSH-MemBench（`bench/` 目录），随 [dsh-prime-memory](https://github.com/drscrewdriver/dsh-memory) 一同发布
- 作者：**drscrewdriver**
- 许可：**MIT License**

我们没有逐行复制它的 harness（其 runner 绑定 prime 的插件 id、会话事件形状与 SQLite 表布局），
只沿用了**场景 JSON 的字段结构**与**题型分类**，并按本插件的实际接口重写了全部评测代码。
被派生（改写）的两个场景文件在文件内 `note` 字段逐条标注了出处：

| 本仓文件 | 派生自 |
|---|---|
| `bench/scenarios/dialog-food.json` | DSH-MemBench `bench/scenarios/chat-food.json` |
| `bench/scenarios/workflow-release.json` | DSH-MemBench `bench/scenarios-workflow/wf-release-steps.json` |

改动内容：把 prime 依赖的 `dataDir`/`records/*.jsonl` 观测面换成"显式 `facts` 作为离线抽取 stub 的输入"；
新增 `judge: abstain-llm` 的确定性判据；工作流场景保留 `sandboxFiles`/`checks` 但离线阶段不执行（留给真跑）。

---

## MIT License（原文，保留以符合许可条件）

```
MIT License

Copyright (c) 2026 drscrewdriver

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

本仓自身代码（`bench/harness/*.mjs`、`lib/bench-control.js`）按本仓 `LICENSE`（MIT）发布。
