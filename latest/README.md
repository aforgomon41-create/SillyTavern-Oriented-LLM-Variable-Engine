# SOLVE · 酒馆变量引擎

**SOLVE 0.11.1** 为 SillyTavern 1.19.x 的单角色聊天管理变量。角色卡或预设作者定义要记录的内容，模型在回复里写出变化，SOLVE 校验、执行并保存结果。

[下载正式版](https://github.com/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine/releases/latest) · [在线加载](https://aforgomon41-create.github.io/SillyTavern-Oriented-LLM-Variable-Engine/) · [作者指南](docs/authoring.md) · [接口文档](docs/debug-api.md) · [MIT 许可](LICENSE)

本版优化了连续保存和长聊天的动作查重，沿用 0.11.0 的存档格式。[性能与限制](docs/performance.md)

**从 0.11.0 之前的版本升级时，请备份聊天，并先更新所有读取同一份存档的设备和脚本。** 本版能读取旧档。首次按新布局保存后，0.11.0 之前的内核无法打开新档。需要回退时，请恢复升级前的备份。 [查看存档说明](docs/storage-format.md) · [了解工作流程](docs/workflow.md)

## 一次购买如何记账

假设作者定义了金币和药水数量。角色用 30 枚金币买下 1 瓶药水，模型可以在回复中附上这段指令。

```text
<solve_operate>
{"$group":[
  {"$inc":{"gold":-30}},
  {"$inc":{"potions":1}}
]}
</solve_operate>
```

如果角色原有 50 枚金币和 2 瓶药水，执行后就有 20 枚金币和 3 瓶药水。`$group` 把扣款和收货放在同一组，任一步执行失败，整组都会撤回。

SOLVE 将变化记在对应的回复上。切换候选回复、进入分支或重新打开聊天时，它会根据选中的历史恢复变量。脚本可以读取单个字段、订阅变化，也可以查询一条回复改动了什么。

## 怎么开始

**使用现成角色卡或预设**时，先看作者的安装说明。已经集成 SOLVE 的预设通常无需再装一份。SOLVE 不附带默认人物属性、背包或状态栏，变量结构和显示方式由作者提供。已有聊天需要匹配的定义，使用前请备份。

**自己写预设或脚本**时，按需要选一种接入方式。

| 使用场景 | 下载包 | 接入方式 |
| --- | --- | --- |
| 脚本自行管理变量和模型输入 | `SOLVE-kernel` | [加载 Kernel v1](docs/kernel-components.md)，为脚本开辟独立的变量空间 |
| 在酒馆内共享运行环境 | `SOLVE-native` | 将 `solve` 文件夹放到自定义扩展目录，重载酒馆 |
| 从网址加载脚本 | `SOLVE-dynamic` | 托管整个 `solve` 目录，从 `dynamic.js` 导入并调用 `install()` |
| 把运行环境随卡分发 | `SOLVE-embedded` | 在酒馆助手中导入 `tavern-helper-script.json` |

[各安装包的详细步骤](docs/distributions.md) · [完整源码与校验文件](https://github.com/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine/releases/latest)

## 作者示例

在酒馆助手的角色脚本中运行以下代码。它为当前打开的单角色聊天注册上面用到的两个字段。请在测试角色的新聊天里试用。

```js
const { install } = await import(
  'https://aforgomon41-create.github.io/SillyTavern-Oriented-LLM-Variable-Engine/latest/dynamic.js'
);
const solve = await install();
const { z } = solve;
const ctx = window.parent.SillyTavern.getContext();

await solve.register({
  id: 'shop-demo',
  version: '1.0.0',
  schema: z.object({
    gold: z.number().int().min(0).default(50),
    potions: z.number().int().min(0).default(2)
  }),
  initialData: {}
}, { characters: [ctx.characters[ctx.characterId].avatar] });
```

在预设中加入 `{{solve_SOP}}` 让模型看到操作规则，用 `{{solve_json}}` 提供当前状态，用 `{{solve_feedback}}` 提供上一轮的执行反馈。只想读取金币时，可以使用 `{{solve_val::gold}}`。

- [定义变量和规则](docs/authoring.md) · [读取、提交与恢复](docs/debug-api.md) · [存档格式](docs/storage-format.md)
- [文档目录](docs/README.md) · [构建与验证](CONTRIBUTING.md) · [授权说明](docs/licensing.md)


## 许可

SOLVE 采用 [MIT 许可](LICENSE)，允许商用、修改和闭源集成。分发副本或重要部分时，请保留版权声明与许可全文。第三方依赖遵循各自的许可。
