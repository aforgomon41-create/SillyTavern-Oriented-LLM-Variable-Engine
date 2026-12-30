# SOLVE 三种分发方式

适用版本：0.9.0-preview.2（预发布）；SillyTavern 1.19.x，脚本方式需要酒馆助手。三种载体需统一版本，旧引擎不能读取格式 3。内联作者工具、世界书、条件指南与Facet见 [authoring.md](authoring.md)；各版本真实页面覆盖范围见 [verification.md](verification.md)。新版检查基于自动宿主和构建包，不以dev.3页面记录替代新版验证。构建、打包和源码位置见 [release-guide.md](release-guide.md)，远程交付以仓库 Releases 为准。

| 方式 | 入口 | 放置位置 |
| --- | --- | --- |
| 动态 Import | dist/dynamic.js | 整个 dist 放在 HTTP(S) 文件服务，作者脚本导入此入口 |
| 一行 Import | dist/auto.js | 同上；角色脚本里一行导入，这张卡的新聊天默认选官方数据结构 |
| 卡内单文件 | dist/embedded.js | 完整文件内容放进角色卡的酒馆助手脚本，再追加作者定义 |
| 原生扩展 | manifest.json 与 index.js | 整个 dist 复制到独立的酒馆扩展目录 |
| 无头微内核（Kernel v1） | dist/kernel.min.js + kernel-manifest.json + kernel-loader.min.js | 外部通用预设等无头调用方按主版本锁定远程加载，或零下载复用页面已有内核 |

## 无头微内核（SOLVE Kernel v1）

面向不需要状态栏、调试面板、BGM、提示词注入与官方结构的外部调用方（例如通用预设）。详见 [Kernel v1 需求与架构规范](kernel-v1-requirements.md)。

- `dist/kernel.min.js`：ESM、`minify: true`、ES2022，经 `scripts/kernel-build-plugin.mjs`（构建期校验插件命中计数，避免 `zod` 升级后静默失效）仅在 `kernel.min.js` 中裁剪 `zod@4.6.7` 的未使用部分——**保留** `z.locales.en` 与核心校验 API，**不含** 非英语 `z.locales.*`、`z.toJSONSchema` / `z.fromJSONSchema`、`z.iso`、`z.compile` 与 `z.core` barrel（所有完整载体仍保留完整 `zod`）；并通过 esbuild metafile 强断言不含 `react` / `react-dom` / `radix-ui` / `lucide-react` / `@xyflow/react` / `@dagrejs/dagre` / `@dnd-kit/` / `json-edit-react` / `src/ui/` / `src/debug/` / `src/official/` 等模块（gzip 上限 **512 KiB**，即 524,288 字节）。
- `dist/kernel-manifest.json`：记录 `abiVersion`（1）、`abiMinor`（1）、`version`、`url`、`sha256`、`bytes`、`gzipBytes` 与 `generatedAt`。
- `dist/kernel-loader.min.js`：轻量远程加载器参考实现（gzip 上限 4 KiB），提供已有内核零下载复用、并发合并（`__SOLVE_KERNEL_LOADING__`）、宿主 realm `<script type="module">` 注入（防助手 `iframe` 卸载冻结）、主备 CDN 与同源 manifest URL 校验、WebCrypto SHA-256 校验与原始字节 IndexedDB 离线缓存。

在线清单另含 `commit` 和 `shortCommit`，脚本地址采用 `kernel.<sha256>.min.js`，避免新清单读到同名的旧内核。兼容地址 `kernel.min.js` 仍可用。新加载器核对长度和摘要，后台发现新版后留到下次加载，保留上一份已运行的内核供回退。通过同一加载器模块的 `getKernelUpdateStatus()` 可读取 `running`（正在运行的清单）、`source`（缓存或网络）和 `available`（已发现的更新）。复用其他入口已经安装的内核时可能没有清单记录。

`npm run build:pages` 会将上述产物同步输出到 `_site/latest/` 和锁主版本目录 `_site/kernel-v1/`（含 `LICENSE`、`NOTICE`、`THIRD_PARTY_NOTICES.txt`、`SOURCE_CODE.md`）：

```js
// 推荐通过锁主版本的 Loader 接入（页面已装完整 SOLVE 时自动零下载复用）
const { loadSolveKernel } = await import(
  'https://testingcf.jsdelivr.net/gh/<你的GitHub用户名>/<仓库名>@gh-pages/kernel-v1/kernel-loader.min.js'
);
const kernel = await loadSolveKernel();

const lease = kernel.openNamespace('my_preset', {
  kind: 'external',
  scope: 'all-chats',       // 通用预设对所有单角色聊天生效（群聊仍跳过）
  macroPrefix: false,       // 不注册全局宏
  blockTags: false,         // 不扫描/隐藏/改写正文块，经 submit() 显式提交
  waitBeforeRequest: false, // 不拖慢主对话生成
  toastWarnings: false,     // 不弹 SOLVE toastr 警告
  enableGate: false,        // 不弹「选择数据结构」，不写 *_off
  enableStatusBar: false,
  enableLauncher: false,
});
```

默认命名空间 `'solve'` 保留给完整载体与既有 `window.SOLVE` / `window.__SOLVE_RUNTIME_V1__` 门面（零迁移兼容）。若无头内核先加载并打开外部命名空间、完整 SOLVE 后启动，完整载体将调用 `kernel.upgradeToFull({ debugger, native })` 原地热接管挂载 Layer 1A，不会 `teardown()` 中断已有外部命名空间。

## 动态 Import

在角色卡的酒馆助手脚本中使用：

```js
const { install } = await import("https://你的文件地址/dynamic.js");
const SOLVE = await install();
const z = SOLVE.z;
const host = window.parent.SillyTavern.getContext();
await SOLVE.register({
  id: "my-card", version: "1.0.0",
  schema: z.object({ hp: z.number().min(0).max(100).default(100) }),
  initialData: {}
}, { characters: [host.characters[host.characterId].avatar] });
```

跨端口或跨域服务需允许酒馆页面来源的 CORS。入口会把引擎装到酒馆主页面；调试面板使用同源 srcdoc，避免跨域 iframe 无法连接父页面。服务必须保留 runtime.js 和 debug-inline.html 等构建文件。不要只上传 dynamic.js。

## 一行 Import（官方数据结构）

卡不需要自己的结构、直接用官方数据结构时，角色卡的酒馆助手脚本里只写一行：

```js
import 'https://aforgomon41-create.github.io/sillytavern-kami-preset/solve/dist/0.9.0-preview.1/auto.js';
```

如需**恒指向最新版本**的链接，仓库内置的 `.github/workflows/pages.yml` 会在每次推送到 `main` 或打 `v*` 标签时自动构建并发布完整 `dist/`（排除 `*.map` 以控制在 jsDelivr 50 MB 限制内）到 `gh-pages` 分支的 `latest/` 目录。可通过 jsDelivr 直接使用（或将 GitHub Pages 的来源设为 `gh-pages` 分支根目录）：

```js
// 一行导入（恒指向最新，推荐 domestic/Cloudflare 节点）
import 'https://testingcf.jsdelivr.net/gh/<你的GitHub用户名>/<仓库名>@gh-pages/latest/auto.js';

// 动态导入（恒指向最新）
const { install } = await import('https://testingcf.jsdelivr.net/gh/<你的GitHub用户名>/<仓库名>@gh-pages/latest/dynamic.js');
```

> 国际主节点可替换为 `https://cdn.jsdelivr.net/gh/...`；若开启了 GitHub Pages（`Deploy from a branch -> gh-pages / (root)`），也可直接使用 `https://<你的GitHub用户名>.github.io/<仓库名>/latest/auto.js`。

`auto.js` 加载 SOLVE，并把官方数据结构登记为脚本运行时打开的那张卡自带的结构（放在角色脚本里，玩家要在酒馆助手里允许这张卡的脚本）。打开一个还没用过 SOLVE 的聊天（包括每个新聊天）时，SOLVE 弹窗问用哪个数据结构、用哪套存好的设置，卡自带的结构排第一并选好；错过弹窗可以点右下角的 ◈ 悬浮球。玩家可以在 ⚙ 设置 › 数据结构 里改成「直接使用」不弹窗。角色脚本停用、删除或切到别的卡时，SOLVE 会把自己放进页面的界面、菜单、按钮、钩子和提示词注入全部收走；切回来重新启动，不重新下载。卡的描述或世界书里写上 `{{solve_SOP}}`、`{{solve_schema}}`、`{{solve_guide}}`、`{{solve_toon}}`，模型才能看到操作说明、数据结构和变量（不写时 SOLVE 自动注入，见设置 › 变量更新 › 提示词注入）。要用自己的结构就改用上面的 `dynamic.js`。

## 卡内单文件

把 dist/embedded.js 的完整内容粘入角色卡的酒馆助手脚本，再追加上例中从 const z 开始的代码。文件已经声明了 SOLVE，不要重复声明，也不要再导入远程引擎。内含 Core、宿主接入和完整 React/Radix 调试面板。

角色卡导出时保留酒馆助手脚本，接收者需启用该角色的脚本。该方式运行 SOLVE 不需要获取远程引擎或面板文件；酒馆助手本身和 LLM 服务仍是独立依赖。实机已在 SOLVE 文件服务返回 503 时验证冷启动、面板、真实回复和刷新恢复。

## 原生扩展

把 dist 的所有文件放进一个独立扩展文件夹，manifest.json 必须直接位于该目录。刷新酒馆后出现右下角 SOLVE 按钮。原生作者脚本可使用 window.parent.SOLVE.register(定义, { characters: [角色头像文件名] })；本项目仍要求作者明确提供定义，不会扫描并初始化所有角色。

## 共存和清理

同一酒馆页面只保留一个共享运行时和一个活动聊天控制器。同版本的动态和内嵌脚本以独立租约注册，优先级高于原生定义；脚本 pagehide 时注销自己的定义和监听器，原生定义可接管。存在多个版本时由更高版本自动清理并接管旧版本（控制台与提示条告警），低版本加载会自动复用页面已有高版本；不再整页抛错崩溃。

聊天已有归档时按原定义指纹恢复，不以新定义覆盖旧历史。如果原版本没有注册、只有这张卡绑定的另一版定义，SOLVE 会先尝试逐条重算整段历史接管（ADOPTED）；若结构仅新增字段默认或修改开场正文，则保留已有进度并平滑迁移补全默认值，只有对已有字段执行规则冲突的改严版本才拒绝。重复注册同一定义可以累计多个角色绑定。手动关闭脚本后，若没有其他定义可接管，当前聊天会解绑。

原生扩展通过 manifest 的生成拦截器检查就绪、待保存和忙碌状态。脚本版为酒馆本地标准生成请求加传输检查；独立操作模型请求进行期间无法可靠区分内部请求与其他同时间的请求。助手或第三方直接访问外部服务的请求不在覆盖范围内，不能把这些入口称作全量拦截。

## 实机验收与复现

本轮证据在 test-results/live-distribution/，摘要见 verification.md。scripts/live-test-setup.mjs 创建独立 UUID 命名的角色和脚本；live-test-server.mjs 只在本机提供文件及测试 Git 仓库；native 安装走酒馆接口。它们是验收辅助工具，不包含在发布包中，运行前需检查其中的本机地址与酒馆路径。

常规检查：npm run check。若 Windows 的 tsx 启动器因用户信息读取失败，可执行 node scripts/check-portable.mjs：先类型检查，将相同测试编译为独立 Node 测试文件运行，再调用原构建脚本和构建包检查。没有替换断言或跳过测试。
