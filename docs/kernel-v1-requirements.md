# SOLVE Kernel v1 需求与架构规范

> 这份文档记录早期设计。当前内核、宿主入口及升级限制见[组件与升级说明](kernel-components.md)。

更新日期：2026-12-19 | 适用基线：`0.9.0-preview.1`（`main` @ `7b39ce5`） | 许可：`AGPL-3.0-only`（分发与合规说明见第 6.2 节）

本文档定义将 SOLVE 拆分为「无头微内核（`SOLVE Kernel`）」与「上层载体 / 状态栏 / 调试台 / 外部功能」的需求、ABI 契约、精确改造位点、并发红线与验收清单，供在独立任务分支中按 [协作指南](../CONTRIBUTING.md) 推进实施。

---

## 1. 背景与目标

当前 SOLVE（`0.9.0-preview.1`，`main` @ `7b39ce5`）发布多种载体（详见 [三种分发方式](distributions.md) 与 `scripts/build.mjs`），当前工作区 `dist/` 实测未压缩产物体积如下：

| 产物 | 实测大小（字节） | 约计 |
| --- | ---: | ---: |
| `dist/index.js` | 4,203,495 | 4.20 MB |
| `dist/runtime.js` | 4,203,578 | 4.20 MB |
| `dist/embedded.js` | 3,636,156 | 3.64 MB |
| `dist/sillytavern.js` | 1,227,712 | 1.23 MB |
| `dist/debug-inline.html` | 1,129,870 | 1.13 MB |
| `dist/auto.js` | 965,249 | 965 KB |
| `dist/dynamic.js` | 964,405 | 964 KB |

体积膨胀来自两方面：其一，`scripts/build.mjs` 对非调试面板产物未启用 `minify: true`；其二，`0.9.0-preview.1` 在运行时链路中引入了状态栏/蓝图/编辑器 UI 依赖（`react`、`react-dom`、`radix-ui`、`lucide-react`、`@xyflow/react`、`@dagrejs/dagre`、`@dnd-kit/*`、`json-edit-react`）以及 `bgm.ts`、`inject.ts`、`gate.tsx`、`statusbar.tsx` 和 `src/official/*` 官方结构目录。

与此同时，第三方通用预设（例如 `sillytavern-kami-preset`）接入 SOLVE 时面临三个问题：

1. **包体过重**：预设只需要变量事务、Diff/Patch、Swipe 分支、原子提交、持久化与回读校验，不需要打包 React / Radix / 流程图 / 状态栏 / 调试台。
2. **多实例与槽位冲突**：虽然 `0.9.0-preview.1` 的 `src/host/install.ts` 已支持 `compareVersion` 与 `existing.teardown()` 自动升级，但运行时仍以单 `SolveSessionManager` 管理全局状态，且 `extra.solve`、`chatMetadata.solve`、`chatMetadata.solve_off`、`slot.solve`、宏名与标签均写死为 `solve`；若预设直接触发 `teardown()` 或与完整版共用槽位，会互相覆盖甚至误杀已运行的外部命名空间。
3. **绑定策略受限**：`SolveSessionManager` 当前仅支持按角色卡 `avatar` 或页面目录选择绑定，无法满足通用预设在「所有单角色聊天」自动生效的需求。

**核心目标**：

- 将核心状态机、编译、执行、Patch/历史、压缩存储、Swipe 协调与宿主保存护栏抽离为无头微内核 **`SOLVE Kernel v1`**（`dist/kernel.min.js`）。
- 第三方预设仅内置极薄 Loader（不打包内核源码），运行时按需远程加载 `kernel.min.js` 并做本地离线缓存。
- 若页面已安装完整版 SOLVE（或任意已加载同主版本 Kernel 的宿主），预设**自动避让、零下载、复用同一内核实例**，并通过命名空间隔离避免互踩数据。
- 保持默认 `'solve'` 命名空间与现有存档格式、既有 **283 项** Node 测试（`tests/*.test.ts` 实测 283 条；注：`docs/implementation-status.md` 第 28 行仍记载为旧值 235 项，实施时请一并同步）、全部公开 API 及 `window.SOLVE` 兼容门面零破坏、零迁移。

---

## 2. 架构分层与职责边界

```text
Layer 1A: 完整载体 (dist/index.js, dist/runtime.js, dist/dynamic.js, dist/auto.js, dist/embedded.js)
  ├─ 状态栏 / 调试面板 / 蓝图编辑器 / 选择数据结构 gate (solve_off)
  ├─ 提示词注入 (solve_inject_*) / BGM 播放器 / 官方结构目录 / <solve_operate> 隐藏钩子
  └─ 默认持有 'solve' 命名空间（角色卡作者定义、世界书声明、官方结构）
                                      │
Layer 1B: 外部调用方（如卡密预设）      │ openNamespace('kami', ...)
  ├─ 极薄 Kernel Loader（避让检测 + 主版本锁定 + SHA-256 校验 + 离线缓存）
  └─ 自身业务逻辑（双域 JSON 角色档案、结构化插图 tags、UI 等）
                                      ▼
Layer 0: 无头微内核 window.__SOLVE_KERNEL__ (dist/kernel.min.js)
  ├─ 零 UI / 功能依赖：不含任何 UI 库、状态栏、BGM、提示词注入、官方结构与调试面板
  ├─ 内核注册表与 ABI 握手（abiVersion = 1）
  ├─ 按命名空间隔离的 SessionManager / Controller / Adapter / IndexedDbCache
  └─ 全局唯一协调层：/api/chats/save 联合护栏、Swipe 槽位单次位移、
     solve_generation_interceptor 与 fetch 聚合调度、messageFormatter 路由
```

| 层级 | 包含内容 | 明确不包含 |
| --- | --- | --- |
| **Layer 0（Kernel）** | `src/index.ts` 核心引擎、`src/parser.ts`、`src/projection.ts`、`src/cache.ts`、改造后的宿主核心层（`variables.ts`、`storage.ts`、`storage-pointers.ts`、`storage-tokens.ts`、`sillytavern.ts`、`native-save.ts`、`world-info.ts`、`controller.ts`、`sessions.ts`、`fetch-origin.ts`）、新注册表 `src/host/kernel.ts` 与新入口 `src/kernel-entry.ts` | `react`、`react-dom`、`radix-ui`、`lucide-react`、`@xyflow/react`、`@dagrejs/dagre`、`@dnd-kit/*`、`json-edit-react`、`src/ui/*`、`src/debug/*`、`src/host/statusbar.tsx`、`src/host/gate.tsx`、`src/host/bgm.ts`、`src/host/buttons.ts`、`src/host/images.ts`、`src/host/inject.ts`、`src/official/*` |
| **Layer 1A（完整载体）** | `dist/index.js`、`dist/runtime.js`、`dist/dynamic.js`、`dist/auto.js`、`dist/embedded.js`、`dist/debug.js`、`dist/debug-inline.html`；默认 `'solve'` 命名空间、状态栏、选择数据结构 gate、提示词注入、BGM、官方结构目录、可选的二期调试台命名空间切换器 | 与外部预设重复安装第二个内核实例 |
| **Layer 1B（外部预设 Loader）** | `src/kernel-loader.ts`（或预设内置同等薄封装）：检测全局内核、拉取 `kernel.min.js`、WebCrypto SHA-256 校验、IndexedDB 离线 Blob 缓存、申请命名空间租约 | SOLVE 内核源码、UI 组件、直接读写 `message.variables[i].solve` |

> **关于「自动避让」的语义约定**：当用户已安装完整 SOLVE 时，预设**并非停用自身变量功能**，而是跳过远程下载、直接复用页面上已有的 `window.__SOLVE_KERNEL__`，并在独立命名空间（如 `'kami'`）下运行。只有检测到不兼容的主版本 ABI（`abiVersion !== 1`）时，才明确报错并由调用方决定降级策略。

---

## 3. 核心接口契约（Kernel v1 ABI）

默认命名空间 `'solve'` 为保留名；所有既有 `window.SOLVE` 与 `window.__SOLVE_RUNTIME_V1__` 调用方式保持兼容门面（底层委托给 `'solve'` 命名空间）。

```ts
/** 命名空间与 storageKey 格式约束：小写字母开头，仅含小写字母/数字/下划线/短横线，长度 2–24。 */
export const NAMESPACE_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/;

export interface KernelManifest {
  abiVersion: 1;
  abiMinor: number;
  version: string;          // 例如 "0.9.0-preview.2" 或后续正式版
  url: string;              // ESM 产物地址（如 kernel.min.js）
  sha256: string;           // 小写十六进制 SHA-256 完整性摘要
  bytes: number;            // 未压缩字节数
  gzipBytes: number;        // gzip 压缩后字节数
  generatedAt: string;      // ISO-8601
}

export interface NamespaceBlockTags {
  model: string;            // 模型输出指令块标签，如 "solve_operate"
  mutual?: string;          // 可选：玩家/宿主互操作块标签，如 "solve_mutual_operate"
}

export interface NamespaceOptions {
  /** 会话绑定作用域：默认 'bound-characters'（仅角色绑定生效）；通用预设可设为 'all-chats'。 */
  scope?: 'bound-characters' | 'all-chats';
  /** 宿主宏注册前缀；传 false 表示不注册任何全局宏。
   *  默认 'solve'（仅保留给 'solve' 命名空间，注册全部 7 个宏）。 */
  macroPrefix?: string | false;
  /** 正文块解析/隐藏/剥离与 promptText 改写标签；
   *  传 false 表示不注册 hideOperationBlocks 钩子、不扫描/剥离正文块、不做 promptText 改写。 */
  blockTags?: NamespaceBlockTags | false;
  /** 适配 0.9.0-preview.1 的「不阻断生成，仅忙时等待最多 60s」策略（controller.ts:572-592）。
   *  'solve' 默认 true；外部辅助命名空间如 'kami' 设 false（不拖慢主对话生成）。 */
  waitBeforeRequest?: boolean;
  /** 适配 0.9.0-preview.1 的 warnUntracked 弹窗（controller.ts:605-611）。
   *  'solve' 默认 true；无头外部命名空间设 false 以避免 toastr 弹窗打扰用户。 */
  toastWarnings?: boolean;
  /** 是否启用「选择数据结构」gate 与 `${storageKey}_off`；仅 'solve' 默认 true，外部命名空间默认 false。 */
  enableGate?: boolean;
  /** 是否挂载状态栏 UI；无头命名空间必须为 false。 */
  enableStatusBar?: boolean;
  /** 是否允许安装调试台悬浮启动按钮；无头命名空间必须为 false。 */
  enableLauncher?: boolean;
  /** 自定义存储槽位键名；默认等于 namespace（'solve' 固定为 'solve'）。 */
  storageKey?: string;
  /** 载体标识，供诊断与卸载计数使用。 */
  kind?: 'native' | 'dynamic' | 'embedded' | 'external';
  /** 可选调试器目标（仅 Layer 1A / 显式带调试台的载体传入）。 */
  debugger?: DebugTarget;
  /** 显式传入的缓存实例或禁用缓存。 */
  cache?: IndexedDbCache | false;
}

export interface NamespaceLease {
  readonly namespace: string;
  readonly storageKey: string;
  readonly abiVersion: 1;
  readonly version: string;
  readonly sessions: SolveSessionManager;
  readonly controller: SillyTavernController | undefined;
  readonly engine: typeof engine;
  /** 幂等：仅释放当前调用方持有的注册与监听器；不得影响其他命名空间。 */
  dispose(): Promise<void>;
}

export interface SolveKernelV1 {
  readonly abiVersion: 1;
  readonly abiMinor: number;
  readonly version: string;
  readonly isNative: boolean;
  readonly engine: typeof engine;
  /** 打开或复用一个命名空间并返回独立租约。同一命名空间重复打开须校验关键选项冲突。 */
  openNamespace(namespace: string, options?: NamespaceOptions): NamespaceLease;
  /** 列出当前活跃命名空间摘要，供诊断与二期调试台切换使用。 */
  listNamespaces(): Array<{
    namespace: string;
    storageKey: string;
    scope: 'bound-characters' | 'all-chats';
    waitBeforeRequest: boolean;
    toastWarnings: boolean;
    native: boolean;
    providerCount: number;
    phase: string;
    chatId?: string;
  }>;
  /** 当远程 Kernel 先加载、完整 SOLVE 后启动时，原地热接管挂载 Layer 1A，保留全部已有外部命名空间。 */
  upgradeToFull(options: { debugger?: DebugTarget; native?: boolean }): SolveKernelV1;
  /** 诊断信息。 */
  distribution(): {
    native: boolean;
    abiVersion: 1;
    abiMinor: number;
    version: string;
    namespaces: string[];
  };
}
```

### 字段细则

- **`storageKey` 隔离规则**：
  - 必须匹配 `NAMESPACE_PATTERN`；默认等于 `namespace`（`'solve'` 固定为 `'solve'`）。
  - 两个不同命名空间禁止声明相同的 `storageKey`，违反时抛出 `NAMESPACE_STORAGE_CONFLICT`。
  - 在宿主对象中的落点统一从硬编码 `'solve'` 改为 `[storageKey]`：`chat_metadata[storageKey]`、`chat_metadata.variables[storageKey]`、`message.extra[storageKey]`、`message.swipe_info[i].extra[storageKey]`、`message.variables[i][storageKey]`；`solve_off` 对应为 `${storageKey}_off`。
- **`scope: 'bound-characters' | 'all-chats'`**：
  - `'bound-characters'`：维持现状，仅对注册时列出的角色 `avatar` 初始化新聊天（归档聊天仍按 `definitionHash` 匹配）。
  - `'all-chats'`：任意单角色聊天切换时自动绑定该命名空间已注册的默认定义；若存在多个未区分优先级的 `'all-chats'` 定义，按既有 `AMBIGUOUS_DEFINITION` 报错；`groupId != null` 群聊限制保持不变。
- **`macroPrefix: string | false`**：
  - 注意 `0.9.0-preview.1` 的 `src/projection.ts:116-117` 已包含 **7 个宏**：`solve_toon`、`solve_json`、`solve_val`、`solve_SOP`、`solve_schema`、`solve_guide`、`solve_feedback`（且支持 `silent: () => boolean` 参数）。
  - `macroPrefix === 'solve'`：注册上述既有 7 个宏，`category: 'solve'`。
  - 其他字符串 `p`：注册 `${p}_toon`、`${p}_json`、`${p}_val`、`${p}_SOP`、`${p}_schema`、`${p}_guide`、`${p}_feedback`，`category: p`。
  - `macroPrefix === false`：跳过 `registerMacros`，零宏污染。
- **`blockTags: { model: string; mutual?: string } | false`**：
  - `blockTags === false`：不注册 `hideOperationBlocks` 钩子，不在 `processMessage` / `intercept` 中扫描或剥离正文块，不执行 `promptText()` 改写，适用于仅通过编程接口 `submit()` 写入的调用方。
  - 自定义标签：校验标签名合法且不与其他活跃命名空间冲突（`BLOCK_TAG_CONFLICT`）。
- **`waitBeforeRequest` / `toastWarnings`**：
  - 贴合 `0.9.0-preview.1` 的不阻断原则：控制器不再因未就绪直接中止主对话请求。`waitBeforeRequest: false` 跳过 `whenIdle()` 的最多 60 秒等待；`toastWarnings: false` 仅写命名空间诊断日志，不调用 `toastr.warning`。
- **`enableGate` / `enableStatusBar` / `enableLauncher`**：
  - 外部无头命名空间默认全为 `false`，不得弹出「选择数据结构」对话框、不得写入 `${storageKey}_off`、不得向页面注入状态栏或启动按钮 DOM。

---

## 4. 握手、避让与加载竞态协议

### 4.1 现状问题与 ABI 握手

`0.9.0-preview.1` 的 `src/host/install.ts:27-74` 已引入 `compareVersion` 自动升级机制，但当新版载体接管旧版时（第 61 行）会直接调用 `existing.teardown()`。**若远程 Kernel 已先加载并打开 `'kami'`，随后完整 SOLVE 启动并执行 `teardown()`，将误杀 `'kami'` 的活跃会话、监听器和缓存。**

Kernel v1 改为按主版本 ABI 握手：

1. 全局注册表挂在 `hostWindow().__SOLVE_KERNEL__`。
2. 已有实例且 `existing.abiVersion === 1`：
   - 直接复用 `existing`，不再重复注入、覆盖全局对象或整实例 `teardown()`。
   - 若调用方要求的最低 `abiMinor` 高于页面 `existing.abiMinor`，默认按向后兼容继续运行并记录诊断告警；缺少新增能力时抛出清晰的 `ABI_FEATURE_MISSING`。
3. 已有实例且 `existing.abiVersion !== 1`：
   - 抛出 `KERNEL_ABI_INCOMPATIBLE`，错误消息包含当前页面与请求方的 `abiVersion` 及 `version`，提示统一主版本后刷新。
4. 页面存在未接入 `__SOLVE_KERNEL__` 的旧版 `scope.SOLVE`：
   - 若 `typeof scope.SOLVE.version !== 'string'`，维持 `RUNTIME_COLLISION` 拒绝覆盖；若为旧版 SOLVE 扩展，记录告警并按兼容提示引导刷新升级，不得静默双跑。

### 4.2 双启动顺序竞态

| 场景 | 期望行为 |
| --- | --- |
| **A：完整 SOLVE 先启动，预设 Loader 后运行** | Loader 检测到 `window.__SOLVE_KERNEL__`（`abiVersion === 1`），跳过远程下载，直接调用 `openNamespace('kami', ...)`。 |
| **B：预设 Loader 先远程加载 Kernel 并打开 `'kami'`，完整 SOLVE 后启动** | 完整载体检测到已有 `__SOLVE_KERNEL__`（`abiVersion === 1`），调用 `upgradeToFull({ debugger, native })` 原地热接管：置位 `native`（若为原生扩展）、挂载 Layer 1A（状态栏、BGM、提示词注入、gate、官方结构目录、调试目标）并打开/复用 `'solve'` 命名空间。**严禁销毁、重载或中断已有 `'kami'` 活跃会话、控制器与缓存**；联合 `/api/chats/save` 护栏、Swipe 协调器与拦截器保持单一挂载。 |
| **C：多个外部脚本/预设并发调用 Loader** | Loader 使用共享 Promise 锁 `window.__SOLVE_KERNEL_LOADING__`，确保同一页面最多发起一次远程拉取与执行。 |

### 4.3 租约销毁（`lease.dispose()`）

- `dispose()` 幂等；仅移除本 lease 对应的 provider 记录与 `owner` 注册项。
- 若同一命名空间仍有其他活跃 lease，保持该命名空间继续运行。
- 某非 `'solve'` 命名空间的 lease 归零时，销毁该命名空间的 `SolveSessionManager`、宏、事件监听与显示钩子登记，并从联合护栏注册表中移除。
- **仅当** `native === false` **且全部**命名空间租约归零时，才释放全局 `fetch` 包装（或恢复透传）、`solve_generation_interceptor`、共享 Swipe 监听及全部全局钩子。

---

## 5. 现有代码精确改造位点与 4 条高危并发红线

### 5.1 改造文件清单（基于 `D:\solve项目` `0.9.0-preview.1` 实查）

| 文件 | 现状与关键位点 | 改造要求 |
| --- | --- | --- |
| `src/host/variables.ts` | 硬编码 `slot.solve`、`extra.solve`、`metadata.variables.solve`（共 11 处匹配） | `writeMessageVariableViews`、`applyMessageVariableViews`、`variableViews` 接收 `storageKey = 'solve'`，仅读写 `[storageKey]`，保留其他命名空间与第三方字段 |
| `src/host/storage-pointers.ts` | 硬编码 `slot.solve` / `extra.solve`（13 处匹配）；第 15–16 行 `reconcileSwipeDeletion` 会缩短 `message.variables` 数组长度 | `expandPointers`、`compactPointers` 参数化 `storageKey`；`reconcileSwipeDeletion` 拆分为单次位移 + 按命名空间重绑指针（详见红线 ②） |
| `src/host/sillytavern.ts` | 约 43 处匹配；第 235–260 行 `guardNativeSave` 已为轻量模式，使用 `browserWriteLock('solve:' + body.file_name)` | 适配器构造接收 `storageKey = 'solve'`；导出按 `storageKey` 隔离的归档读写与校验函数；保留轻量不阻断策略及兄弟命名空间/第三方字段 |
| `src/host/native-save.ts` | 第 6 行 `browserWriteLock('solve:' + body.file_name)`，第 9–10 行仅解析 `archiveFromChat`（默认 `'solve'`） | 接入内核级 `/api/chats/save` 联合护栏（详见红线 ①），保持对非绑定聊天/群聊不阻断 |
| `src/host/world-info.ts` | `chatMetadata.solve`（1 处匹配） | `prepareWorldInfoDefinition` 接收 `storageKey = 'solve'` |
| `src/host/controller.ts` | 约 38 处匹配（含第 310、330–331、550、1057、1115 行等）；`hideOperationBlocks`（第 50–69 行）；`MESSAGE_SWIPE_DELETED` 监听（第 556–561 行）；`intercept` / `beforeRequest` / `warnUntracked`（第 572–611 行） | 接收 `namespace`、`storageKey`、`macroPrefix`、`blockTags`、`waitBeforeRequest`、`toastWarnings`；`macroPrefix === false` 跳过宏注册；`blockTags === false` 跳过 `hideOperationBlocks` / 正文解析剥离 / `promptText`；`waitBeforeRequest: false` 跳过 60s 等待；`toastWarnings: false` 抑制 `toastr.warning`；Swipe 删除改为响应内核协调通知 |
| `src/host/sessions.ts` | 约 15 处匹配；第 42–44、60–98 行实现 `gate`/`choose`/`turnOff` 与 `chatMetadata.solve_off`；仅按 `avatar` 绑定 | 接收 `storageKey`、`scope: 'bound-characters' \| 'all-chats'`、`enableGate` 及控制器选项；支持 `all-chats` 自动绑定；`solve_off` 参数化为 `${storageKey}_off` 且仅 `enableGate: true` 时启用 |
| `src/parser.ts` | 第 6 行固定 `TAGS = ['solve_operate', 'solve_mutual_operate']`；含 `extractBlocks`、`extractRawBlocks`、`replaceBlocks`、`hideBlocks`、`stripBlocks`、`promptText`、`operationsMatchCommit` | 全部块扫描/替换/隐藏/剥离/比对函数增加可选 `blockTags?: NamespaceBlockTags` 参数，默认保持现有标签兼容 |
| `src/projection.ts` | 第 71 行 `sop()` 写死 `<solve_operate>` / `<solve_mutual_operate>`；第 116–120 行 `registerMacros` 注册 7 个宏（含 `solve_schema`）并支持 `silent` | `registerMacros(registry, read, silent?, options?: { prefix?: string \| false; blockTags?: NamespaceBlockTags })` 支持自定义前缀或 `false` 跳过；`sop(blockTags?)` 使用对应标签名 |
| `src/cache.ts` | 数据库名 `'solve-cache-v05'`；第 105、117 行键为 `${authority.sessionId}:${commitId}`；第 131–136 行草稿键为 `sessionId`；第 143–145 行 `clearSnapshots()` 全库清空 | 构造参数增加 `namespace = 'solve'`：`'solve'` 保留无前缀键零迁移，其他命名空间加 `${namespace}:` 前缀；`SnapshotMetadata.sessionId` 带前缀；`clearSnapshots()` 仅清除本命名空间记录（详见红线 ④） |
| `src/host/kernel.ts`（新增）+ `src/host/install.ts` | 当前 `install.ts` 直接 import `statusbar.js`、`bgm.ts`、`inject.ts`、`debug/launcher.ts`、`official/structure.ts`，无法直接被无头 Kernel 复用 | 将无头 `KernelRegistry`、`openNamespace`、`upgradeToFull`、联合 `/api/chats/save` 护栏、联合 Swipe 删除协调、联合 `solve_generation_interceptor` / `fetch` 调度抽离至零 UI 依赖的 `src/host/kernel.ts`；`src/host/install.ts` 保留 Layer 1A 挂载与 `window.SOLVE` / `__SOLVE_RUNTIME_V1__` 兼容门面（委托 `'solve'` 命名空间） |
| `src/kernel-entry.ts`（新增） | 无 | 仅导入 `src/host/kernel.ts` 与核心引擎并导出/安装 `window.__SOLVE_KERNEL__`（严禁引入任何 UI 或 Layer 1A 模块） |
| `src/kernel-loader.ts`（可选新增） | 无 | 轻量远程加载器参考实现（避让检测、主备 CDN、SHA-256 校验、IndexedDB 离线 Blob 缓存） |
| `scripts/build.mjs`、`scripts/build-pages.mjs` | 非面板产物未开 `minify: true`；`build-pages.mjs` 发布 `_site/latest/`（jsDelivr `testingcf` / `cdn`） | `build.mjs` 新增 `dist/kernel.min.js`（ESM、`minify: true`、`sourcemap: true`、`metafile: true`）、`dist/kernel-manifest.json`、可选 `dist/kernel-loader.min.js` 及 metafile/gzip 体积守卫；`build-pages.mjs` 将上述产物同步复制至 `_site/latest/`，并可选额外输出锁主版本目录 `_site/kernel-v1/` |
| `src/ui/debug/panel.tsx` / `src/debug/app.tsx`（可选二期） | 仅读取 `'solve'` | 二期可增加命名空间切换器以查看/诊断 `'kami'` 等命名空间；一期保持 `'solve'` 默认视图不变 |

### 5.2 四条高危并发红线（必须通过专项测试）

1. **红线 ①：`/api/chats/save` 联合护栏防互相覆盖**
   - 当同一聊天同时存在 `'solve'` 与 `'kami'` 等多个活跃命名空间时，原生保存或任一命名空间发起 `/api/chats/save`，严禁只校验 `'solve'` 或用各自旧快照整包写回。
   - 护栏使用统一的浏览器写锁（锁键 `solve-kernel:${body.file_name}`）串行化同聊天写入，继续遵守 `0.9.0-preview.1` 对未绑定聊天和群聊不阻断的轻量原则。
   - 在写锁内，对当前聊天所有活跃且已绑定的命名空间依次合并/校验各自 `[storageKey]`，完整保留其他命名空间与第三方脚本在 `chat_metadata`、`extra`、`swipe_info[i].extra`、`variables[i]` 中的字段。

2. **红线 ②：`reconcileSwipeDeletion` 槽位位移只执行一次**
   - 现行 `src/host/storage-pointers.ts:15-16` 根据 `previous.length === message.swipes.length + 1` 执行数组 `filter(index !== event.swipeId)`。
   - 若多个命名空间控制器各自监听 `MESSAGE_SWIPE_DELETED` 并重复/错序执行位移，将导致 `message.variables` 字段错位、数据丢失或抛出 `STORAGE_MISSING`。
   - **强制要求**：`MESSAGE_SWIPE_DELETED` 由内核协调层**统一监听一次**（使用 `makeLast`），先对 `message.variables` 完成**单次**数组槽位位移，再遍历所有拥有归档的命名空间，在同一份已位移数组上各自校验和重绑 `[storageKey]` 指针与 `headId`，最后依次通知各控制器执行后续 `deleted()` 流程。

3. **红线 ③：`solve_generation_interceptor` + `fetch` 拦截 + `hideOperationBlocks` 联合协调**
   - 遵循 `0.9.0-preview.1` **不中止主对话请求**的设计原则。内核维护唯一的 `scope.solve_generation_interceptor`、唯一的非原生生成 `fetch` 包装及按标签路由的显示钩子：
     - **等待调度**：仅当某命名空间 `waitBeforeRequest === true` 且处于忙态时执行 `whenIdle()`（最多 60 秒）；`waitBeforeRequest === false` 的命名空间直接跳过，零延迟。
     - **告警调度**：仅当某命名空间 `toastWarnings === true` 时才弹出 `toastr.warning`；`toastWarnings === false` 只记诊断日志，零弹窗。
     - **正文改写与隐藏**：仅当某命名空间 `blockTags !== false` 时，才按各自标签执行 `promptText()` 与 `hideBlocks()`；`blockTags === false` 的命名空间对消息文本零改写、零隐藏。
   - 外部无头命名空间（如 `'kami'`）将这三项全部关闭后，对主对话生成延迟、提示框和消息文本均为严格零干扰。

4. **红线 ④：`IndexedDbCache` 严格按命名空间隔离键**
   - `'solve'` 保持现有 `'solve-cache-v05'` 中的 `${sessionId}:${commitId}`（快照）和 `${sessionId}`（草稿）键格式，确保已有用户无损升级与复用。
   - 非 `'solve'` 命名空间的快照键强制为 `${namespace}:${sessionId}:${commitId}`，草稿键强制为 `${namespace}:${sessionId}`，`SnapshotMetadata.sessionId` 亦须带 `${namespace}:` 前缀，杜绝跨命名空间同 `sessionId` 发生快照污染、草稿互盖或 LRU 误逐出。
   - `clearSnapshots()` 与按会话回收操作必须限定在调用方自身命名空间前缀内（`'solve'` 排除其他已知命名空间前缀键，或通过独立标识区分），严禁误删其他命名空间的缓存或草稿。

---

## 6. 远程分发、缓存与体积预算

### 6.1 构建产物、分发通道与体积预算

复用 `D:\solve项目` 现有的 `npm run build:pages`（`scripts/build-pages.mjs`）和 `gh-pages` + jsDelivr（`testingcf.jsdelivr.net` 主推荐 / `cdn.jsdelivr.net` 国际节点备用）发布链路：

| 产物 | 格式 | 目标体积 | 发布位置 |
| --- | --- | --- | --- |
| `dist/kernel.min.js` | ESM, `minify: true`, ES2022 | **gzip ≤ 512 KiB**（524,288 B） | `_site/latest/kernel.min.js`（及可选固定主版本 `_site/kernel-v1/` 或 `@kernel-v1` tag） |
| `dist/kernel-manifest.json` | JSON | < 1 KB | 与 `kernel.min.js` 同目录，含 `abiVersion`、`abiMinor`、`version`、`url`、`sha256`、`bytes`、`gzipBytes`、`generatedAt` |
| `dist/kernel-loader.min.js`（可选） | ESM / IIFE, `minify: true` | gzip ≤ 4 KB | `_site/latest/kernel-loader.min.js` |

> **强守卫要求**：在 `scripts/build.mjs` 或 `scripts/test-bundle.mjs` 中通过 `esbuild` `metafile.inputs` 断言 `dist/kernel.min.js` **不包含** `react`、`react-dom`、`radix-ui`、`lucide-react`、`@xyflow/react`、`@dagrejs/dagre`、`@dnd-kit/`、`json-edit-react`、`src/ui/`、`src/debug/`、`src/host/statusbar.tsx`、`src/host/gate.tsx`、`src/host/bgm.ts`、`src/host/buttons.ts`、`src/host/images.ts`、`src/host/inject.ts`、`src/official/`；同时使用 `zlib.gzipSync` 实测确认 gzip 字节数 ≤ 512 KiB（`524,288 B`）。

### 6.2 Loader 策略与许可合规

1. **优先避让**：先检查 `hostWindow().__SOLVE_KERNEL__`；若存在且 `abiVersion === 1`，立即复用，零网络请求。
2. **并发合并**：共享全局 Promise 锁 `window.__SOLVE_KERNEL_LOADING__`，防止同页多脚本重复下载。
3. **主备 CDN 与主版本锁定**：默认走 `testingcf.jsdelivr.net` 的锁主版本地址（如 `@gh-pages/kernel-v1/` 或 `@kernel-v1` tag），失败后回退 `cdn.jsdelivr.net` / GitHub Pages。
4. **完整性校验**：使用 `crypto.subtle.digest('SHA-256', ...)` 核对 `kernel-manifest.json` 中的 `sha256`；校验失败丢弃并切换备用源。
5. **离线秒开**：校验通过的源码存入独立 IndexedDB（如 `solve-kernel-loader-cache`）；下次启动优先从缓存经 Blob URL `import()` 秒开，后台静默检查更新并预缓存下次刷新生效（运行时不热替换已加载内核）。
6. **开源许可与合规**：本仓库采用 **`AGPL-3.0-only`**。对外通过预设远程加载 `kernel.min.js` 时，须保留构建 banner 与 `THIRD_PARTY_NOTICES.txt`；建议同步在 `LICENSE` / `NOTICE` / [许可说明](licensing.md) 中补充远程加载与对应源码（`SOURCE_CODE.zip` / 仓库 tag）的指引说明。

---

## 7. 典型调用方场景（验收夹具参考：卡密预设 `'kami'`）

以下配置仅作为接口设计与集成测试夹具参考，**不在 SOLVE 仓库内实现卡密预设业务代码**：

```ts
const lease = kernel.openNamespace('kami', {
  kind: 'external',
  scope: 'all-chats',       // 通用预设，对所有单角色聊天生效
  macroPrefix: false,       // 不注册 {{kami_*}} 或污染 {{solve_*}} 宏
  blockTags: false,         // 不扫描/剥离/隐藏正文标签，显式通过 submit() 写入
  waitBeforeRequest: false, // 不拖慢主对话请求
  toastWarnings: false,     // 不弹出 SOLVE 提示框
  enableGate: false,        // 不弹出「选择数据结构」，不写 kami_off
  enableStatusBar: false,   // 无头运行，不挂状态栏
  enableLauncher: false,    // 不挂调试台悬浮按钮
});
```

- **状态结构**：
  - 双域角色档案：`narrative` 域仅含主模型记忆锚点（投影给主模型时不含任何生图 tags）；`visual` 域含 `nameTag`、`base`、`wardrobe`、`defaultUc` 等标签数据，仅供给二次处理读写（通过 `internal` 或自定义视图隔离）。
  - 结构化 `imagetags` 仅存储插入锚点、结构化 tags、衣着引用与 IndexedDB 图片键指针（**不把图片 Blob / Base64 存入 SOLVE 状态树**）。
- **核心事务依赖**：通过 `submit()` + `$group` 原子提交主/次模型 JSON 更新，复用 SOLVE 内核的 Swipe 分支回滚、孤儿祖先保护和保存回读校验。

---

## 8. 验收清单与非目标（Non-Goals）

### 8.1 验收清单

1. **回归零破坏**：
   - 运行 `npm run check:portable` 全部通过（类型检查 + 既有全部 **283 项** Node 测试 + 全载体构建 + 构建包运行校验）。
   - 既有 `'solve'` 聊天存档（格式 2 / 格式 3）零迁移正常读取与写回。
   - `window.SOLVE` 与 `window.__SOLVE_RUNTIME_V1__` 原有调用方式保持兼容。
2. **新增 7 项专项测试**：
   1. **无 UI 依赖与体积 / manifest 守卫**：断言 `dist/kernel.min.js` 的 `metafile` 不含任何第 6.1 节禁入依赖或源码目录，gzip ≤ 512 KiB，且 `dist/kernel-manifest.json` 的 `sha256`、`bytes`、`gzipBytes` 与实际产物完全一致。
   2. **双命名空间并发写入与保存回读**：同一聊天同时打开 `'solve'` 与 `'kami'`，交替及并发提交与原生 `/api/chats/save`，断言双方 `[storageKey]` 与第三方字段均无丢失或互相覆盖，未绑定聊天与群聊仍按轻量模式不阻断。
   3. **双命名空间 Swipe 切换与单次位移删除**：同一聊天对双命名空间多 Swipe 消息执行 `MESSAGE_SWIPED` 与 `MESSAGE_SWIPE_DELETED`，断言 `message.variables` 仅位移一次，双方存活 Swipe 的 `headId` 与槽位记录完全对齐。
   4. **双顺序启动竞态与 `upgradeToFull`**：分别验证「先完整 SOLVE 后外部」与「先远程 Kernel 打开 `'kami'` 后完整 SOLVE 调用 `upgradeToFull`」两种顺序，断言始终只有一个内核实例、`'kami'` 活跃状态与缓存未被 `teardown` 或重置、UI 仅挂载一次。
   5. **ABI 握手与跨主版本 / 冲突校验**：同主版本（`abiVersion: 1`）不同 `version` 正常复用且零抛错；跨主版本（如 `abiVersion: 2`）抛出 `KERNEL_ABI_INCOMPATIBLE` 并给出清晰中文错误；`storageKey` 重复抛出 `NAMESPACE_STORAGE_CONFLICT`、`blockTags` 重复抛出 `BLOCK_TAG_CONFLICT`。
   6. **`scope: 'all-chats'` 与无头零干扰验证**：切换不同角色聊天时 `'kami'` 自动绑定；当 `'kami'` 处于忙态、未就绪或有草稿且 `waitBeforeRequest: false`、`toastWarnings: false`、`blockTags: false` 时，主对话请求零等待、零 `toastr` 弹窗、零正文改写/隐藏，而 `'solve'` 仍保持默认行为。
   7. **单命名空间 `dispose()` 与 `IndexedDbCache` 清理隔离**：释放 `'kami'` 租约后 `'solve'` 宏（全部 7 个）、事件、钩子与数据完全不受影响；非 `native` 模式下释放全部租约后全局包装与监听正确回收；`IndexedDbCache` 同 `sessionId` 跨命名空间读写及 `clearSnapshots()` 严格互不影响。
3. **文档与示例同步**：
   - 更新 `docs/distributions.md`、`docs/implementation-status.md`（同步修正 235 → 实际测试数）、`docs/README.md`、`docs/verification.md`（按实际执行结果记录），补充最小 `openNamespace` 与 Loader 示例。

### 8.2 非目标（Non-Goals）

- **不支持跨主版本 ABI 并行**：不在同一页面内同时运行两套不同主版本的 SOLVE Kernel（如 v1 与 v2）。
- **不在 SOLVE 状态树存放图片二进制**：图片 Blob / Base64 必须由调用方自行存入独立 IndexedDB，状态树只存轻量引用键。
- **不改动存储格式 3 底层压缩结构**：本需求只将外层归档与槽位键参数化为 `[storageKey]`，不修改 `src/host/storage.ts` 的压缩与摘要格式。
- **不在 SOLVE 内实现卡密预设业务逻辑**：双域角色档案 Schema、生图插件适配器、前端插图渲染块等均在 `sillytavern-kami-preset` 仓库单独实施。
- **一期不要求重做调试台 UI**：`src/ui/debug/panel.tsx` / `src/debug/app.tsx` 命名空间切换器作为可选二期项，如需调整前端布局须遵循 [前端设计](frontend-design.md) 先确认视觉方案。
