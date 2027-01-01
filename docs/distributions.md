# SOLVE 接入方式

当前开发版为 0.10.0-dev.1。独立内核与三种酒馆载体均不附带默认变量定义，展示由接入方负责。

## 无头微内核（SOLVE Kernel v1）

适合需要自主管理变量和提示词的作者。详见[内核接入](kernel-components.md)。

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
  enableGate: false,        // 按作用范围匹配定义，不启用手动选择
});
```

默认命名空间 `'solve'` 保留给完整载体与既有 `window.SOLVE` / `window.__SOLVE_RUNTIME_V1__` 门面。若无头内核先加载并打开外部命名空间、完整 SOLVE 后启动，完整载体将调用 `kernel.upgradeToFull({ native })` 原地热接管挂载 Layer 1A，不会 `teardown()` 中断已有外部命名空间。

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

跨域服务需允许酒馆页面来源的请求。请保留同目录的 runtime.js。

## 卡内单文件

将分发包里的 tavern-helper-script.json 导入酒馆助手，或加载 embedded.js。随后由自己的脚本注册变量定义。启动脚本不包含示例数据，也不会自动为任意角色写入变量。

## 原生扩展

将原生包中的 solve 目录放入酒馆自定义扩展目录。manifest.json 和 index.js 应直接位于 solve 下。重载后通过宿主提供的 SOLVE 接口注册作者定义。

## 卸载与兼容

脚本结束时释放自己的租约。其他命名空间还有使用者时保持运行。请让各载体版本一致，更新后刷新页面。旧版 auto.js 依赖已移除的官方定义，需要改用动态入口并注册兼容定义。依赖原有定义的聊天请先留在 v0.9.0。
