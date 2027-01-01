# SOLVE 0.9.0 内核与可选组件

## 如何选择

- 已用预设或角色卡自带的变量系统，按作者说明安装即可，无需再装一份。
- 要给自己的预设或脚本接入变量引擎，选 SOLVE-kernel-0.9.0.zip 或在线加载器。
- 需要现成状态栏、结构制作和调试面板，选完整版。原生扩展、动态导入、卡内嵌按使用环境三选一。

## 内核接入

内核包解压后得到 `kernel-v1/`。它供脚本调用，不能作为酒馆原生扩展安装。自托管时，把该目录放在 HTTPS 服务上，允许酒馆页面跨域读取。保留 `kernel-loader.min.js`、`kernel-manifest.json`、`kernel.min.js` 的文件名及相对位置。随包的 SOURCE_CODE.zip 包含项目完整源码，不会在聊天中执行。

以下示例只检查内核和已打开的命名空间，不改聊天。命名空间让多个脚本在同一聊天里分别保存自己的变量。将 base 改成自托管目录即可使用自己的镜像。

```js
const base = 'https://cdn.jsdelivr.net/gh/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine@gh-pages/kernel-v1/';
const { loadSolveKernel } = await import(base + 'kernel-loader.min.js');
const kernel = await loadSolveKernel({ sources: [base] });
console.log(kernel.version, kernel.abiVersion, kernel.abiMinor, kernel.listNamespaces());
```

默认在线通道跟随兼容 Kernel v1 的更新。省略 sources 可使用加载器内置的多个来源。加载器可复用已运行的内核或本机已校验缓存，更新后请核对实际版本。要固定版本，使用独立目录托管对应版本，并避免在同一页面混用旧内核。

作者使用 `kernel.openNamespace('my_story')` 获取自己的会话，使用 `lease.sessions.register(definition, { characters: ['角色文件名.png'] })` 注册定义，通过 `lease.controller` 访问当前控制器，卸载时调用 `await lease.dispose()`。其中 lease 是 openNamespace 的返回值。请使用自己的唯一名称。没有绑定匹配的角色时，控制器可能不存在。

默认继续写格式 3。只有所有设备均已更新到支持格式 4 的版本，才建议显式开启 `storageVersion: 4`。升级前请备份聊天。

## 内核实际包含什么

按本版 kernel.min.js 的构建输入核对。接口版本为 1.1，主版本通道仍为 kernel-v1。

- 变量定义、字段规则、实体和引用、操作解析与执行、作者声明、世界书读取、条件指南、变量投影与模型更新。
- 聊天绑定、候选切换、删楼与分支恢复、变更历史、完整快照、草稿重试、存储格式兼容、IndexedDB 缓存。
- 多脚本隔离、跨命名空间联合提交、局部读取与订阅、诊断数据、性能记录。加载器单独负责下载、校验和缓存内核文件。

## 内核之外的功能清单

本版保留以下能力。最后一列是后续维护建议，尚未移除或停用任何一项。

| 组件 | 当前用途 | 主要代码 | 后续建议 |
| --- | --- | --- | --- |
| 原生扩展 | 安装一次，供多张卡使用，提供完整界面 | src/extension.ts、src/host/install.ts | 保留为玩家版主入口 |
| 动态导入、auto.js | 在线引入完整版，或直接绑定官方结构 | src/dynamic.ts、src/auto.ts | 保留现有网址，单独维护兼容性 |
| 卡内嵌脚本 | 角色卡附带独立引擎，可离线运行 | src/embedded-entry.ts | 保留已有卡兼容，按需求决定后续更新频率 |
| 结构选择和设置预设 | 首次进入选择结构，保存、套用模块和设置 | src/host/gate.tsx、src/host/presets.ts | 跟随玩家版，纯脚本接入由作者绑定 |
| 状态栏与交互 | 查看、编辑、预演、撤销和执行自定义操作 | src/host/statusbar.tsx、src/ui/statusbar、src/interact.ts | 保留为可选显示层，作者可自制界面 |
| 自动提示词注入 | 根据位置配置把操作说明、结构、指南、变量与反馈发给模型 | src/host/inject.ts | 保留兼容，已有预设接管提示词时避免重复注入 |
| 官方数据结构 | 人物、关系、物品等现成规则和布局，供 auto.js 和制作器使用 | src/official、src/structure.ts | 独立维护为可选模板，保留原有存档定义 |
| 调试面板、旧工作台 | 查看历史、诊断、预演、重放和排错 | src/ui/debug、src/debug | 保留诊断与恢复入口，核对功能覆盖后再合并重复界面 |
| 可视化结构制作器 | 编辑字段、模块、布局及开局数据，导出 JS 或 JSON | src/ui/builder | 适合作为独立作者工具，不随每个聊天加载 |
| 生图、配乐与快捷修复 | 连接图片插件、播放背景音乐、提供输入框上方的聊天修复按钮 | src/host/images.ts、src/host/bgm.ts、src/host/buttons.ts | 生图和配乐可选，保留修复入口和通用数据接口 |
| 示例、界面预览、测试和发布工具 | 作者上手、验证兼容性、生成和校验发行附件 | examples、design、tests、scripts | 留在源码和开发工具中，示例按需分发 |

## 取舍时的依赖

1. 官方结构被一键导入和部分旧存档使用。若拆分，先保留原定义的加载入口，验证旧聊天可恢复。
2. 玩家版依赖结构选择、状态栏和提示词注入。自定义预设可以自行提供这些功能。内核已有生成所需文本的能力，自动放置的位置和界面设置由完整版负责。
3. 诊断、历史和恢复接口属于内核。即使合并调试界面也要保留这些接口。播放器、图片插件和界面库目前不会进入纯内核脚本。
4. 三种完整版共享运行时代码。减少一种交付方式主要节省兼容测试和维护工作，对纯内核下载量没有直接影响。
