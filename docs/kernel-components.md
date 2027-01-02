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

## 预设内置离线内核（0.11.0）

本版发行包可直接离线启动。未固定发布公钥时，离线入口继续使用内置版本，不会自动替换内核。

将构建产物 `kernel-offline.min.js` 作为本地 ES 模块随预设一起打包。它已经含有一份 Gzip 压缩的内核，不需要额外下载加载器、解压库或内核文件。请保留许可及第三方声明。原来的 `kernel-loader.min.js` 适用于 HTTPS 在线加载，入口函数保持兼容。两种入口共用宿主页的单一内核与加载锁，建议由预设先启动离线入口。

```js
import { loadSolveKernel, getKernelHealth, getKernelUpdateStatus } from './kernel-offline.min.js';

const kernel = await loadSolveKernel({ minAbiMinor: 1, cacheTimeoutMs: 500 });
const lease = kernel.openNamespace('my_story', { scope: 'all-chats' });
// definition 为作者自己的定义
await lease.sessions.register(definition, { characters: [] });
await lease.sessions.settled();
const health = getKernelHealth(window, lease);
if (health.chatReady) console.log(lease.controller.getRevision());
else console.warn(health.reason);
console.log(getKernelUpdateStatus());
// 脚本卸载时调用 await lease.dispose()
```

在酒馆助手 iframe 中把上例的 window 换为宿主页，或传 undefined 自动寻找。诊断返回的 kernelReady 表示内核已提供必要接口，chatReady 表示选中的聊天与控制器已对齐。提交前还需确认没有待处理草稿、生成或保存冲突，不能靠内核版本判断历史是否可写。没有匹配原定义时请先重新注册原定义。

### 启动、更新与回退

- 首次离线或浏览器缓存受阻时用内置版。当前页面已有兼容内核时复用它，不抢占其他脚本的会话。主版本不匹配时拒绝替换。已有实例的加载来源、更新计划由最初的加载方管理。
- 正式版按三段数字比较。已配置公钥时，优先尝试通过签名、长度、摘要及接口校验的更新。文件损坏可重下，启动失败的候选按摘要隔离，保留上一可用版。若模块已注册了异常全局实例，当前页停止，刷新后再回退。聊天本身的错误不会隔离内核。
- 本地数据库默认名为 solve-kernel-loader-cache。轻量入口沿用 kernel-v1，离线入口按发布公钥另存，以免把旧的未签名文件当成可信更新。只保留当前版、上一版和待验证版，内置文件随预设保留。清除站点数据会丢失下载的缓存和未保存草稿，不建议作为排障步骤。
- 配置公钥后，启动成功即后台检查，默认每 6 小时复查，恢复网络时补查，回前台时检查是否到期。失败自动退避。相同或较旧版本只读清单。更新成功不会改动正在使用的内核，下次创建新页面实例时启用。
- 可传 sources 指定镜像目录，timeoutMs 限制网络请求和正文读取，updateIntervalMs 设为 0 可关闭自动检查。checkKernelUpdate() 主动检查并返回状态，stopKernelUpdates() 停止当前加载器的计划。只在确认该加载器不再服务其他脚本时停止。已有内核复用时本加载器可能没有更新状态。
- 使用局域网 HTTP 时，缺少原生摘要接口会使用打包的 SHA-256 实现。UUID 从 getRandomValues 生成。没有安全随机源将明确报错。不会改写宿主 crypto 或放宽旧档校验。

部署签名见[交付指南](release-guide.md)。未配置可信公钥时仍可使用内置版，不自动执行远程更新。此功能不提供断网模型调用，也不替代酒馆本身的聊天存储。

## 内核实际包含什么

接口版本为 1.1，主版本通道仍为 kernel-v1。

- 变量定义、字段规则、实体和引用、操作解析与执行、作者声明、世界书读取、条件指南、变量投影与模型更新。
- 聊天绑定、候选切换、删楼与分支恢复、变更历史、完整快照、草稿重试、存储格式兼容、IndexedDB 缓存。
- 多脚本隔离、跨命名空间联合提交、局部读取与订阅、诊断数据、性能记录。加载器单独负责下载、校验和缓存内核文件。

## 宿主入口

共享运行时保留变量注册、原生保存保护、提示词注入、快捷修复和卸载清理。显示与编辑由接入方自行提供。加载在线通道获得的是已发布版本。测试开发分支请使用本地构建。
