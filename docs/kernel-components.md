# SOLVE Kernel v1 与运行时

## 如何选择

- 使用集成 SOLVE 的预设时，按作者说明安装即可。
- 需要独立管理变量和模型输入的作者可选内核包。要在酒馆加载共享运行时、注入提示词并提供快捷修复，可选择原生扩展、动态导入或卡内嵌。
- 所有入口都需要作者提供变量定义。依赖旧内置结构的聊天应先备份，并使用 v0.9.0 或配套定义读取。安装本版不会删除已有聊天或浏览器数据。

默认按角色绑定。新聊天优先使用角色自带的结构，也可使用明确指定的默认结构。没有匹配项时会等待注册，避免其他脚本先加载就写入不相关的变量。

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

接口版本为 1.1，主版本通道仍为 kernel-v1。

- 变量定义、字段规则、实体和引用、操作解析与执行、作者声明、世界书读取、条件指南、变量投影与模型更新。
- 聊天绑定、候选切换、删楼与分支恢复、变更历史、完整快照、草稿重试、存储格式兼容、IndexedDB 缓存。
- 多脚本隔离、跨命名空间联合提交、局部读取与订阅、诊断数据、性能记录。加载器单独负责下载、校验和缓存内核文件。

## 宿主入口

共享运行时保留变量注册、原生保存保护、提示词注入、快捷修复和卸载清理。显示与编辑由接入方自行提供。加载在线通道获得的是已发布版本。测试开发分支请使用本地构建。
