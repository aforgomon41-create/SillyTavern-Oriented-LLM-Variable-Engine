# SOLVE · SillyTavern-Oriented-LLM-Variable-Engine

[![License: AGPL-3.0-only](https://img.shields.io/badge/License-AGPL--3.0--only-365c49.svg)](LICENSE)
当前开发版为 **0.10.0-dev.1**，面向 SillyTavern 1.19.x 单角色聊天。SOLVE 负责校验和执行模型给出的变量操作，保存变更历史，并在切换回复、分支或重开聊天时恢复状态。

## 接入

- **预设和脚本作者**优先使用 [Kernel v1](docs/kernel-components.md)。每个调用方可以使用独立的命名空间。
- 也可以使用[原生扩展、动态导入或卡内嵌脚本](docs/distributions.md)。这些入口提供共享运行时、提示词注入和快捷修复，数据结构由作者注册。
- 使用已集成 SOLVE 的预设时，请遵循对应的安装说明，避免重复加载。

## 从 v0.9.0 升级

当前开发分支已移除内置数据结构、auto.js、两套调试台、状态栏、结构制作器、图片与音乐集成、示例工程和设计预览。现有聊天文件不会因此被清空。旧聊天若依赖内置结构，请先备份并继续使用 [v0.9.0](https://github.com/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine/releases/tag/v0.9.0)，直到有兼容的作者定义。自定义定义中的图片和音乐链接可作为普通变量保留。

作者使用 [定义与世界书接口](docs/authoring.md) 注册数据结构，通过 [控制器 API](docs/debug-api.md) 读取、订阅、提交和恢复变量。需要自己处理展示和交互。

## 变量操作

模型在 `<solve_operate>` 里输出一个操作对象或按顺序执行的对象数组。实体用 `@ID` 开头定位（`@erin.items.gold.count`），其他数据从根写起（`meta.weather`）。

| 算子 | 写法 | 作用 |
| --- | --- | --- |
| `$set` | `{路径: 值}` | 写入；对象只合并写到的键。集合下写新 ID 等于新建实体 |
| `$inc` | `{路径: 数}` | 加减数值 |
| `$transfer` | `{来源: {目标: 数}}` | 从来源转给目标，总数守恒（付钱、交易、存取） |
| `$push` / `$pull` | `{数组路径: 元素}` | 追加 / 删除数组元素 |
| `$createEntity` | `{"集合.新ID": {字段}}` | 新建实体；`$from` 以模板或预制为底 |
| `$move` / `$swap` | `{路径A: 路径B}` | 搬移 / 交换 |
| `$unset` / `$deleteEntity` | `"路径"` 或数组 | 删除字段 / 删除实体 |
| `$group` | `[操作对象, …]` | 按顺序执行，全部成功才生效，否则整组撤回 |

任何值都可以写 `{"$valueOf": "路径", "$mul": 系数}` 读取已有的值。数值上下限、单次变化上限、清单上限、独一无二的物品由引擎按结构处理，被修正或失败的操作会在下一轮反馈给模型。完整说明就是 `{{solve_SOP}}` 的内容，可在调试工作台的「上下文预览」里查看。

```json
{"$group":[
  {"$transfer":{"@erin.items.gold.count":{"@mira.items.gold.count":30}}},
  {"$inc":{"@erin.items.healing_draught.count":1}}
]}
```

## 宏

| 宏 | 内容 |
|---|---|
| `{{solve_SOP}}` | 怎么写 `<solve_operate>`：每个算子的用法、执行规则和示例 |
| `{{solve_schema}}` | 数据结构：开启模块里每个可写字段的键名、类型、取值范围和说明（字段的 `hint`，没有时用 `desc`）。用 Zod 直接写、没有结构声明的定义输出空 |
| `{{solve_guide}}` | 跨字段的规则：总指南、开启模块的规则、满足条件的指南，以及迁移和清单整理提示 |
| `{{solve_toon}}` / `{{solve_json}}` | 当前启用模块的状态（同一投影，两种格式） |
| `{{solve_toon::narrative}}` / `{{solve_json::narrative}}` | 去除 internal 字段 |
| `{{solve_toon::operator}}` / `{{solve_json::operator}}` | 去除 readonly 字段 |
| `{{solve_toon::@erin.condition, meta.weather}}` | 局部投影 |
| `{{solve_val::@erin.condition}}` | 单值 |
| `{{solve_feedback}}` | 上一轮的反馈 |

readonly/internal 是披露策略，不是写权限。`@` 只标记投影中的实体，真实键不带 `@`。宏只读已归档且对应当前选中历史的状态。

## 给作者

可用 `compileStructure` 编译自定义字段树，也可以直接注册 Zod 定义。注册后按角色和定义指纹匹配聊天。已有存档需要兼容的数据结构，不能仅靠安装引擎恢复。

作者函数与历史：输入 schema 的 transform 只在输入边界运行；跨字段规则用 `validateState`。时间、随机数、远程结果在调用前准备并以 authorInputs 归档，Replay 复用这些值，Restore 不执行作者函数或模型请求。函数行为变化时必须更新定义版本。

## 酒馆助手变量

在酒馆助手的变量面板展开 `solve`：

| 位置 | 字段 | 内容 |
| --- | --- | --- |
| 楼层变量 | `solve.operations` | 此回复的有序动作记录，含来源与操作指令 |
| 楼层变量 | `solve.dataPatch` / `solve.enginePatch` | 数据与引擎状态的实际变化 |
| 楼层变量 | `solve.commit` | 短提交编号、父提交、校验索引与绑定 |
| 楼层变量 | `solve.feedback` / `solve.aliases` | 执行反馈与实体别名 |
| 聊天变量 | `solve.data` / `solve.engineState` | 当前已确认的数据快照与引擎状态 |
| 聊天变量 | `solve.headId` / `solve.stateHash` / `solve.ready` | 快照对应提交、校验值和是否可用于当前聊天 |

切换回复会同步活跃快照；预演不写入。保存失败时保留上次确认状态，`ready` 标为 false。楼层默认格式为 3，也可在所有设备升级后选择[精简格式 4](docs/storage-format.md)，JSON Patch 是唯一正式变更格式；旧聊天自动无损迁移。请通过操作 API 修改正式状态，脚本读取方式见 [调试 API](docs/debug-api.md#酒馆助手标准变量)。

## 开发与验证

需要 Node.js 22 或更新版本。在仓库根目录运行 `npm ci` 和 `npm run check:portable`。运行 `npm run build:pages`、`npm run package`、`npm run test:release` 可生成并核对分发包。

[文档目录](docs/README.md) · [存储格式](docs/storage-format.md) · [性能记录](docs/performance.md) · [贡献指南](CONTRIBUTING.md) · [许可](LICENSE)
