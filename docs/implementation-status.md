# SOLVE 当前实施状态

当前正式版为 0.11.1。上一正式版为 0.11.0。

本版以 Kernel v1 为主，保留三种宿主载体、提示词注入、变量恢复和诊断接口。内置结构和展示工具已移除。[组件与升级说明](kernel-components.md)

## 当前能力

| 范围 | 已完成内容 |
| --- | --- |
| 变量执行 | Zod 定义编译、十个原算子、有序原子组、实体与引用、模块、默认值和约束 |
| 作者编写 | 内联 author 入口、多文件 compose、世界书声明、版本化 Facet、可检查编译清单 |
| 操作指南 | 宏与 API 读取、状态条件筛选、全局与模块指南、世界书 when 表达式 |
| 历史与保存 | JSON Patch、不可变旧修订、同楼累计变更、回复分支、恢复与重放、失败草稿与重试 |
| 酒馆接入 | SillyTavern 1.18+ / 1.19.x 单角色聊天、按角色绑定或 `scope: 'all-chats'`、框架检测与避让、轻量原生保存对齐、无感历史自愈与平滑升级 |
| 微内核与多命名空间 | SOLVE Kernel v1（`dist/kernel.min.js`，gzip ≤ 512 KiB）与 Layer 1A 拆分、ABI v1 握手、`openNamespace` / `upgradeToFull`、四条并发红线（联合保存护栏、Swipe 单次位移、拦截/等待/隐藏按策略聚合、IndexedDB 命名空间隔离） |
| 调试与分发 | 状态、操作、历史、上下文和诊断接口，原生扩展、动态导入、卡内单文件、无头 Kernel v1 与参考 Loader |

作者接入说明覆盖最小定义、原子购买、多文件和世界书示例。当前调用约定与保存结构分别集中在接口和存储文档中。[作者接入](authoring.md) · [调试与恢复 API](debug-api.md) · [存储格式](storage-format.md)

## 最近完成的改动

- **0.11.1 连续保存和查重** 合并相邻普通提交，减少重复通知和完整响应解析，按当前分支查重。沿用 0.11.0 的存档格式。[测量结果与限制](performance.md)
- **0.11.0 候选变量与离线启动** 新存档从候选变量槽读取记录，保留旧档兼容和自动纠错。新布局要求全部读写端升级。[工作流程](workflow.md) · [离线入口](kernel-components.md)

- **0.10.2 变量恢复** 改善了切换候选、重新生成、删楼和补写变量操作后的自动重算。保存失败后，草稿只在原候选及其上游记录一致时重试。[验证记录](verification.md)

- **内核接口 v1.1** 支持多个脚本联合保存。模型多块输入会按序合并、跳过无法解析的独立块并提供位置。重放支持批量保存、进度、取消和同页继续，快照可从最近的有效祖先补算。内核压缩上限调整为 512 KiB，在线清单使用带内容摘要的脚本名。[接口用法](debug-api.md) · [本轮性能对照](performance.md)

- **Kernel v1 无头微内核拆分（`feat/kernel-v1`）**：新增 `src/kernel-engine.ts`、`src/host/kernel.ts`、`src/kernel-entry.ts`、`src/kernel-loader.ts` 与 `scripts/kernel-build-plugin.mjs`；将 `UPDATE_PREFS` 迁出 `inject.ts` 至 `operator.ts`，把 `structure.ts` / `interact.ts` 留在上层 `src/index.ts`。完成 `parser.ts`、`projection.ts`（7 宏自定义前缀或 `false`）、`cache.ts`、`variables.ts`、`storage-pointers.ts`（`shiftSwipeVariables` + `rebindSwipeDeletionNamespace`）、`sillytavern.ts`、`native-save.ts`、`world-info.ts`、`controller.ts` 与 `sessions.ts` 全链路命名空间参数化；`install.ts` 改为通过 ABI v1 握手与 `upgradeToFull` 原地挂载 Layer 1A，保留 `window.SOLVE` 及 `'solve'` 命名空间。`build-pages.mjs` 同步输出 `_site/latest/` 与锁主版本 `_site/kernel-v1/`。
- dev.8 让运行时、保存适配、确认恢复和快照写入共用已验证结果。复用前核对实际 Genesis、完整祖先记录、定义身份和作者声明的摘要。
- 冷恢复在容量许可时保留末端与父状态，同楼连续操作据此复用原基准。每个验证器最多保留 4 份状态，估算状态 JSON 合计上限为 8 MiB。
- 当前提交与反馈按需读取，状态对齐只获取提交编号与父链。保存前固定候选，保存后核对归档、正文和变量。
- dev.7 修复同名聊天重新载入时的旧绑定，以及重复加载事件和聊天替换过渡期的就绪探测。
- dev.4 至 dev.5 完成条件指南、作者内联入口和 Facet 生命周期。版本变化与兼容处理见变更记录。[变更记录](../CHANGELOG.md)

## 验证范围

本轮内核优化通过 **329 项**自动测试，含多块容错、断点重放、祖先快照和联合保存。此前协作基线为 **308 项**（含 `0.9.0-preview.1` 基线 **291 项**既有测试、**7 项** Kernel v1 专项测试、**6 项** `adopt` 集合默认值平滑升级回归测试及 **4 项**删楼到 `#0`/外部脚本损毁楼层变量保存放行回归测试；`kernel.min.js` 实测 405,677 B / gzip 123,029 B，`kernel-loader.min.js` 实测 4,871 B / gzip 2,251 B）。协作基线提交前执行类型检查、全部 Node 回归、全部载体与 Kernel 构建、构建包运行和安装包校验，具体结果记录在验证文档中。[验证记录](verification.md)

早期开发版的实机记录来自 2026-10-28，环境为独立 SillyTavern 1.19.0、Edge 156 和构造的状态及回复。已覆盖作者入口与指南回调、固定世界书恢复、千楼与五千楼提交、保存回读、刷新、缓存损坏回退及载体接管。真实模型连接的历史记录属于 0.8.x 版本。

性能对照使用约 94 KB 状态与 5,000 楼历史，两个版本串行运行，每类操作取 3 个样本的中位数。

| 操作 | dev.7 | dev.8 |
| --- | ---: | ---: |
| 同楼修改 | 47.89 秒 | 8.29 秒 |
| 追加一楼 | 37.77 秒 | 7.47 秒 |

上表来自本机 Node、JSON 文件接口替身和 fake-indexeddb 的完整控制器流程。真实 Edge 的五千楼单次复测为提交约 6.95 秒、首次打开约 15.30 秒。环境、样本、阶段计时和页面长任务分别记录在性能文档中。[性能记录](performance.md)

原始 test-results 报告保存在验收者本机，Git 克隆包含实现、测试、基准脚本和整理后的文档。复测时按文档生成自己的夹具和报告。

## 优先接手的任务

1. 在真实浏览器中复测后台恢复、祖先快照与批量重放，继续降低聊天整包保存时的页面阻塞。
2. 扩大性能覆盖，测量更长历史、大状态、较多回复分支、低性能设备和内存使用。
3. 推进指南正文更新、宿主关键词触发与独立操作模型调度接入。
4. 完成 PNG 从浏览器下载取得后的文件往返，以及当前版本的真实模型连接复验。
5. 核对其他浏览器、第三方保存入口和跨客户端保存的支持范围。

当前以变量内核为主。调试台将另行设计。[早期开发规划](development-plan.md)仅供回顾。

## 接手与交付

构建输出为 dist，版本安装包输出为 artifacts/releases/0.11.1。仓库只保留 main 分支。安装包按交付指南检查版本与内容。许可记录集中在许可文档中。[协作指南](../CONTRIBUTING.md) · [交付指南](release-guide.md) · [许可说明](licensing.md)
