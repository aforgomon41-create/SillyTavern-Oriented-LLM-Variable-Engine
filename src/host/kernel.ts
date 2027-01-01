import * as engine from '../kernel-engine.js';
import { SolveSessionManager } from './sessions.js';
import { SillyTavernController } from './controller.js';
import { browserWriteLock, kernelWriteLockKey, type HostContext } from './sillytavern.js';
import { engineRequest, nativeSaveBody } from './fetch-origin.js';
import { DEFAULT_BLOCK_TAGS, validateBlockTags, type NamespaceBlockTags } from '../parser.js';
import { rebindSwipeDeletionNamespace, shiftSwipeVariables } from './storage-pointers.js';
import { fail } from '../json.js';
import type { IndexedDbCache } from '../cache.js';

export type { NamespaceBlockTags };

export const NAMESPACE_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/u;
export const KERNEL_REGISTRY_KEY = '__SOLVE_KERNEL__';
export const KERNEL_ABI_VERSION = 1 as const;
export const KERNEL_ABI_MINOR = 1;
export const KERNEL_FULL_HOOK = Symbol.for('solve.kernel.fullHook');
export const KERNEL_RELEASE_FULL = Symbol.for('solve.kernel.releaseFull');
export const KERNEL_FULL_STATE = Symbol.for('solve.kernel.fullState');

export interface DebugTarget { url?: string; html?: string }

export interface KernelManifest {
  abiVersion: 1;
  abiMinor: number;
  version: string;
  url: string;
  sha256: string;
  bytes: number;
  gzipBytes: number;
  generatedAt: string;
  commit?: string;
  shortCommit?: string;
}

export interface NamespaceOptions {
  /** 会话绑定作用域：默认 'bound-characters'；通用预设可设为 'all-chats'。 */
  scope?: 'bound-characters' | 'all-chats';
  /** 宿主宏注册前缀；传 false 表示不注册任何全局宏。默认仅 'solve' 为 'solve'，外部命名空间为 false。 */
  macroPrefix?: string | false;
  /** 正文块解析/隐藏/剥离与 promptText 改写标签；传 false 表示零钩子、零扫描、零改写。 */
  blockTags?: NamespaceBlockTags | false;
  /** 不阻断生成，仅忙时等待最多 60s。'solve' 默认 true；外部命名空间默认 false。 */
  waitBeforeRequest?: boolean;
  /** warnUntracked 等弹窗提醒。'solve' 默认 true；外部命名空间默认 false。 */
  toastWarnings?: boolean;
  /** 是否启用「选择数据结构」gate 与 `${storageKey}_off`；仅 'solve' 默认 true。 */
  enableGate?: boolean;
  /** 是否挂载状态栏 UI；无头命名空间必须为 false。 */
  enableStatusBar?: boolean;
  /** 是否允许安装调试台悬浮启动按钮；无头命名空间必须为 false。 */
  enableLauncher?: boolean;
  /** 自定义存储槽位键名；默认等于 namespace（'solve' 固定为 'solve'）。 */
  storageKey?: string;
  /** 仅所有设备都支持格式 4 时显式指定，默认 3。 */
  storageVersion?: 3 | 4;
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
  submitTogether(changes: Record<string, { operations: engine.Batch; expectedHead: string }>, actionId: string): Promise<Record<string, engine.Commit>>;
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
  [KERNEL_FULL_HOOK]?: (options: { debugger?: DebugTarget; native: boolean }) => void;
  [KERNEL_RELEASE_FULL]?: () => void;
  readonly [KERNEL_FULL_STATE]?: { debugger?: DebugTarget; native: boolean };
}

interface ManagedLease {
  id: string;
  kind: NonNullable<NamespaceOptions['kind']>;
  disposed: boolean;
}

interface ManagedNamespace {
  namespace: string;
  storageKey: string;
  scope: 'bound-characters' | 'all-chats';
  macroPrefix: string | false;
  blockTags: NamespaceBlockTags | false;
  storageVersion: 3 | 4;
  waitBeforeRequest: boolean;
  toastWarnings: boolean;
  enableGate: boolean;
  enableStatusBar: boolean;
  enableLauncher: boolean;
  sessions: SolveSessionManager;
  unwatchSessions: () => void;
  leases: Map<string, ManagedLease>;
}

export function hostWindow(): any {
  if (typeof window === 'undefined') return globalThis;
  try { if (window.parent !== window && (window.parent as any).SillyTavern?.getContext) return window.parent; } catch { /* reject below */ }
  return window;
}

function sameBlockTags(a: NamespaceBlockTags | false, b: NamespaceBlockTags | false): boolean {
  if (a === false || b === false) return a === b;
  return a.model === b.model && (a.mutual ?? undefined) === (b.mutual ?? undefined);
}

function blockTagNames(tags: NamespaceBlockTags | false): string[] {
  if (tags === false) return [];
  return tags.mutual ? [tags.model, tags.mutual] : [tags.model];
}

function generateUuid(scope: any): string {
  const c = scope?.crypto ?? globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

const GENERATE_ROUTE_RE = /^\/api\/(?:backends\/(?:chat-completions|text-completions)|novelai|horde|kobold)\/generate(?:\/|$)/u;

function createKernel(scope: any, initial: { native?: boolean } = {}): SolveKernelV1 {
  let isNative = Boolean(initial.native);
  let fullUpgraded = false;
  let fullDebugger: DebugTarget | undefined;
  const namespaces = new Map<string, ManagedNamespace>();

  let fetchActive = false;
  let uninstallFetch: (() => void) | undefined;
  let installedInterceptor: ((chat: any[], size?: number, abort?: (immediate: boolean) => void) => Promise<void>) | undefined;
  let swipeSource: HostContext['eventSource'] | undefined;
  let swipeEventName: string | undefined;
  let swipeListener: ((event: any) => unknown) | undefined;
  let swipedSource: HostContext['eventSource'] | undefined;
  let swipedEventName: string | undefined;
  let swipedListener: ((index: number) => unknown) | undefined;

  const totalLeaseCount = (): number => {
    let total = 0;
    for (const ns of namespaces.values()) total += ns.leases.size;
    return total;
  };

  const activeControllersForChat = (chatId: string): SillyTavernController[] => {
    let liveChatId: string | undefined;
    try { liveChatId = scope.SillyTavern?.getContext?.()?.chatId; } catch { return []; }
    if (liveChatId !== chatId) return [];
    const out: SillyTavernController[] = [];
    for (const ns of namespaces.values()) {
      const c = ns.sessions.controller;
      if (c && !c.isDisposed && c.boundChatId === chatId) out.push(c);
    }
    return out;
  };

  const removeSwipeCoordinator = (): void => {
    if (swipeSource && swipeEventName && swipeListener) {
      try { swipeSource.removeListener(swipeEventName, swipeListener); } catch { /* host changed */ }
    }
    swipeSource = undefined;
    swipeEventName = undefined;
    swipeListener = undefined;
    if (swipedSource && swipedEventName && swipedListener) {
      try { swipedSource.removeListener(swipedEventName, swipedListener); } catch { /* host changed */ }
    }
    swipedSource = undefined;
    swipedEventName = undefined;
    swipedListener = undefined;
  };

  const ensureSwipeCoordinator = (): void => {
    let ctx: HostContext | undefined;
    try { ctx = scope.SillyTavern?.getContext?.(); } catch { return; }
    const source = ctx?.eventSource;
    const deletedEventName = ctx?.eventTypes?.MESSAGE_SWIPE_DELETED;
    const swipedName = ctx?.eventTypes?.MESSAGE_SWIPED;
    if (!source) return;
    if (deletedEventName && (swipeSource !== source || swipeEventName !== deletedEventName || !swipeListener)) {
      if (swipeSource && swipeEventName && swipeListener) {
        try { swipeSource.removeListener(swipeEventName, swipeListener); } catch { /* host changed */ }
      }
      const handler = async (event: { messageId: number; swipeId: number; newSwipeId: number }) => {
        let currentCtx: HostContext | undefined;
        try { currentCtx = scope.SillyTavern?.getContext?.(); } catch { return; }
        if (!currentCtx?.chatId) return;
        const bound = activeControllersForChat(currentCtx.chatId);
        if (!bound.length) return;
        let shifted: ReturnType<typeof shiftSwipeVariables>;
        try {
          // Redline #2: shift message.variables slots ONCE for all namespaces.
          shifted = shiftSwipeVariables(currentCtx.chat, event);
        } catch (error) {
          for (const c of bound) c.handleSwipeDeletionError(error);
          return;
        }
        const failed = new Set<SillyTavernController>();
        for (const c of bound) {
          try {
            if (c.runtime?.archive) {
              rebindSwipeDeletionNamespace(shifted.message, c.runtime.archive, event, c.storageKey, shifted.previous);
            }
          } catch (error) {
            failed.add(c);
            c.handleSwipeDeletionError(error);
          }
        }
        for (const c of bound) {
          if (failed.has(c)) continue;
          await c.handleAfterSwipeDeletion();
        }
      };
      if (source.makeLast) source.makeLast(deletedEventName, handler);
      else source.on(deletedEventName, handler);
      swipeSource = source;
      swipeEventName = deletedEventName;
      swipeListener = handler;
    }
    if (swipedName && (swipedSource !== source || swipedEventName !== swipedName || !swipedListener)) {
      if (swipedSource && swipedEventName && swipedListener) {
        try { swipedSource.removeListener(swipedEventName, swipedListener); } catch { /* host changed */ }
      }
      const onSwiped = async (index: number) => {
        let currentCtx: HostContext | undefined;
        try { currentCtx = scope.SillyTavern?.getContext?.(); } catch { return; }
        if (!currentCtx?.chatId) return;
        const bound = activeControllersForChat(currentCtx.chatId);
        if (!bound.length) return;
        const tokens = bound.map(c => c.bumpSwipeEpoch());
        for (let i = 0; i < bound.length; i++) {
          const c = bound[i]!;
          if (!c.isDisposed) await c.handleMessageSwiped(index, tokens[i]);
        }
      };
      source.on(swipedName, onSwiped);
      swipedSource = source;
      swipedEventName = swipedName;
      swipedListener = onSwiped;
    }
  };

  const ensureFetch = (): void => {
    if (uninstallFetch || !scope.fetch || !scope.location) {
      if (uninstallFetch) fetchActive = true;
      return;
    }
    const upstream = scope.fetch;
    fetchActive = true;
    const wrapped = function (input: RequestInfo | URL, init?: RequestInit) {
      if (!fetchActive) return upstream.call(scope, input, init);
      let url: URL;
      try { url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href, scope.location.href); }
      catch { return upstream.call(scope, input, init); }
      if (url.origin === scope.location.origin && url.pathname === '/api/chats/save' && !(init as any)?.[engineRequest]) {
        return (async () => {
          const body = await nativeSaveBody(input, init, url);
          let ctx: any;
          try { ctx = scope.SillyTavern?.getContext?.(); } catch { ctx = undefined; }
          const avatar = ctx?.characters?.[ctx.characterId]?.avatar;
          // Redline #1: lightweight mode never blocks unbound or group chats.
          if (!body || !body.avatar_url || body.is_group || ctx?.groupId != null || body.avatar_url !== avatar) {
            return upstream.call(scope, input, init);
          }
          const initialBound = activeControllersForChat(body.file_name);
          if (!initialBound.length) return upstream.call(scope, input, init);
          return browserWriteLock(kernelWriteLockKey(body.file_name), async () => {
            const bound = activeControllersForChat(body.file_name);
            if (!bound.length) return upstream.call(scope, input, init);
            let remote: any;
            try {
              remote = await bound[0]!.adapter.readFile();
            } catch {
              // Lightweight mode: transient pre-save disk error lets the tavern save proceed.
              return upstream.call(scope, input, init);
            }
            for (const c of activeControllersForChat(body.file_name)) await c.validateNativeSave(body, remote);
            const response = await upstream.call(scope, input, init);
            if (response.ok) {
              const surviving = activeControllersForChat(body.file_name);
              if (surviving.length) {
                let saved: any;
                try { saved = await surviving[0]!.adapter.readFile(); } catch { saved = undefined; }
                if (saved !== undefined) {
                  for (const c of surviving) await c.confirmNativeSave(saved);
                }
              }
            }
            return response;
          });
        })();
      }
      // Redline #3: non-native generation fetch guard aggregates only waitBeforeRequest: true namespaces.
      if (!isNative && !(init as any)?.[engineRequest] && url.origin === scope.location.origin && GENERATE_ROUTE_RE.test(url.pathname)) {
        let chatId: string | undefined;
        try { chatId = scope.SillyTavern?.getContext?.()?.chatId; } catch { chatId = undefined; }
        const bound = chatId ? activeControllersForChat(chatId) : [];
        if (bound.length) {
          const signal = init?.signal ?? (typeof input === 'object' && 'signal' in input ? (input as Request).signal : undefined);
          if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
          const waiters = bound.filter(c => c.waitBeforeRequest);
          const nonWaiters = bound.filter(c => !c.waitBeforeRequest);
          for (const c of nonWaiters) c.reportRequestProblemSync();
          if (!waiters.length) return upstream.call(scope, input, init);
          return Promise.all(waiters.map(c => c.beforeRequest(true).catch(() => undefined))).then(() => {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            return upstream.call(scope, input, init);
          });
        }
      }
      return upstream.call(scope, input, init);
    };
    scope.fetch = wrapped;
    uninstallFetch = () => {
      fetchActive = false;
      if (scope.fetch === wrapped) scope.fetch = upstream;
      uninstallFetch = undefined;
    };
  };

  const ensureInterceptor = (): void => {
    if (installedInterceptor && scope.solve_generation_interceptor === installedInterceptor) return;
    installedInterceptor = async (chat: any[], size?: number, abort?: (immediate: boolean) => void) => {
      let chatId: string | undefined;
      try { chatId = scope.SillyTavern?.getContext?.()?.chatId; } catch { chatId = undefined; }
      const bound = chatId ? activeControllersForChat(chatId) : [];
      if (!bound.length) return;
      const waiters = bound.filter(c => c.waitBeforeRequest);
      const nonWaiters = bound.filter(c => !c.waitBeforeRequest);
      for (const c of nonWaiters) {
        if (c.blockTags !== false) await c.intercept(chat, size, abort);
        else c.reportRequestProblemSync();
      }
      for (const c of waiters) {
        await c.intercept(chat, size, abort);
      }
    };
    scope.solve_generation_interceptor = installedInterceptor;
  };

  const maybeCleanupGlobals = (): void => {
    if (isNative || totalLeaseCount() > 0 || namespaces.size > 0) return;
    removeSwipeCoordinator();
    uninstallFetch?.();
    if (installedInterceptor && scope.solve_generation_interceptor === installedInterceptor) {
      delete scope.solve_generation_interceptor;
    }
    installedInterceptor = undefined;
  };

  const openNamespace = (namespace: string, options: NamespaceOptions = {}): NamespaceLease => {
    if (!NAMESPACE_PATTERN.test(namespace)) fail('INVALID_NAMESPACE', `命名空间名称无效：${namespace}`);
    const isSolve = namespace === 'solve';
    if (isSolve && options.storageKey !== undefined && options.storageKey !== 'solve') {
      fail('NAMESPACE_STORAGE_CONFLICT', `'solve' 命名空间的 storageKey 必须固定为 'solve'`);
    }
    const storageKey = options.storageKey ?? namespace;
    const storageVersion = options.storageVersion ?? 3;
    if (![3, 4].includes(storageVersion)) fail('STORAGE_VERSION', '写入格式只支持 3 或 4');
    if (!NAMESPACE_PATTERN.test(storageKey)) fail('INVALID_NAMESPACE', `存储键名无效：${storageKey}`);
    const resolvedScope: 'bound-characters' | 'all-chats' = options.scope ?? 'bound-characters';
    const macroPrefix: string | false = options.macroPrefix === undefined ? (isSolve ? 'solve' : false) : options.macroPrefix;
    const blockTags: NamespaceBlockTags | false = options.blockTags === undefined ? (isSolve ? DEFAULT_BLOCK_TAGS : false) : options.blockTags;
    const waitBeforeRequest = options.waitBeforeRequest ?? isSolve;
    const toastWarnings = options.toastWarnings ?? isSolve;
    const enableGate = options.enableGate ?? isSolve;
    const enableStatusBar = options.enableStatusBar ?? false;
    const enableLauncher = options.enableLauncher ?? false;
    if (blockTags !== false) validateBlockTags(blockTags);
    if (!isSolve && macroPrefix === 'solve') {
      fail('MACRO_PREFIX_CONFLICT', `非 'solve' 命名空间禁止占用 'solve' 宏前缀`);
    }

    const incomingTags = new Set(blockTagNames(blockTags));
    for (const [otherName, other] of namespaces) {
      if (otherName === namespace) continue;
      if (other.storageKey === storageKey) {
        fail('NAMESPACE_STORAGE_CONFLICT', `存储键名 '${storageKey}' 已被命名空间 '${otherName}' 占用`);
      }
      if (macroPrefix !== false && other.macroPrefix === macroPrefix) {
        fail('MACRO_PREFIX_CONFLICT', `宏前缀 '${macroPrefix}' 已被命名空间 '${otherName}' 占用`);
      }
      for (const tag of blockTagNames(other.blockTags)) {
        if (incomingTags.has(tag)) {
          fail('BLOCK_TAG_CONFLICT', `指令块标签 '${tag}' 已被命名空间 '${otherName}' 占用`);
        }
      }
    }

    let managed = namespaces.get(namespace);
    if (managed) {
      if (options.storageVersion !== undefined && storageVersion !== managed.storageVersion) fail('NAMESPACE_OPTION_CONFLICT', '同一命名空间的写入格式不同');
      if (options.storageKey !== undefined && options.storageKey !== managed.storageKey) {
        fail('NAMESPACE_OPTION_CONFLICT', `命名空间 '${namespace}' 已使用 storageKey='${managed.storageKey}'`);
      }
      if (options.scope !== undefined && options.scope !== managed.scope) {
        fail('NAMESPACE_OPTION_CONFLICT', `命名空间 '${namespace}' 已使用 scope='${managed.scope}'`);
      }
      if (options.macroPrefix !== undefined && options.macroPrefix !== managed.macroPrefix) {
        fail('NAMESPACE_OPTION_CONFLICT', `命名空间 '${namespace}' 已使用 macroPrefix='${String(managed.macroPrefix)}'`);
      }
      if (options.blockTags !== undefined && !sameBlockTags(options.blockTags, managed.blockTags)) {
        fail('NAMESPACE_OPTION_CONFLICT', `命名空间 '${namespace}' 的 blockTags 配置冲突`);
      }
      if (options.waitBeforeRequest !== undefined && options.waitBeforeRequest !== managed.waitBeforeRequest) {
        fail('NAMESPACE_OPTION_CONFLICT', `命名空间 '${namespace}' 的 waitBeforeRequest 配置冲突`);
      }
      if (options.toastWarnings !== undefined && options.toastWarnings !== managed.toastWarnings) {
        fail('NAMESPACE_OPTION_CONFLICT', `命名空间 '${namespace}' 的 toastWarnings 配置冲突`);
      }
      if (options.enableGate !== undefined && options.enableGate !== managed.enableGate) {
        fail('NAMESPACE_OPTION_CONFLICT', `命名空间 '${namespace}' 的 enableGate 配置冲突`);
      }
      if (options.enableStatusBar !== undefined && options.enableStatusBar !== managed.enableStatusBar) {
        fail('NAMESPACE_OPTION_CONFLICT', `命名空间 '${namespace}' 的 enableStatusBar 配置冲突`);
      }
      if (options.enableLauncher !== undefined && options.enableLauncher !== managed.enableLauncher) {
        fail('NAMESPACE_OPTION_CONFLICT', `命名空间 '${namespace}' 的 enableLauncher 配置冲突`);
      }
    } else {
      const fetcher: typeof fetch = (input, init) => {
        const fn = scope.fetch ?? globalThis.fetch;
        return fn.call(scope, input, init);
      };
      const sessions = new SolveSessionManager(
        () => {
          if (!scope.SillyTavern?.getContext) throw new Error('SOLVE需要在SillyTavern 1.19页面内运行');
          return scope.SillyTavern.getContext();
        },
        fetcher,
        {
          namespace,
          storageKey,
          scope: resolvedScope,
          enableGate,
          controllerDefaults: {
            namespace,
            storageKey,
            macroPrefix,
            blockTags,
            waitBeforeRequest,
            toastWarnings,
            storageVersion,
            coordinateSwipe: true,
            coordinateSwipeDeletion: true,
            ...(options.cache !== undefined ? { cache: options.cache } : {}),
          },
        },
      );
      const unwatchSessions = sessions.subscribe(() => { ensureSwipeCoordinator(); });
      managed = {
        namespace,
        storageVersion,
        storageKey,
        scope: resolvedScope,
        macroPrefix,
        blockTags,
        waitBeforeRequest,
        toastWarnings,
        enableGate,
        enableStatusBar,
        enableLauncher,
        sessions,
        unwatchSessions,
        leases: new Map(),
      };
      namespaces.set(namespace, managed);
    }

    ensureFetch();
    ensureInterceptor();
    ensureSwipeCoordinator();

    const leaseState: ManagedLease = {
      id: `${namespace}:${generateUuid(scope)}`,
      kind: options.kind ?? 'external',
      disposed: false,
    };
    const nsRef = managed;
    nsRef.leases.set(leaseState.id, leaseState);

    const wrapLeaseRegistration = (fn: 'register' | 'registerWorldInfo') => async (definition: any, registrationOptions: any = {}) => {
      if (leaseState.disposed) throw new Error('该命名空间租约已释放');
      const hasExplicitOwner = registrationOptions && Object.hasOwn(registrationOptions, 'owner');
      const nextOpts = hasExplicitOwner ? registrationOptions : { ...registrationOptions, owner: leaseState.id };
      const result = await nsRef.sessions[fn](definition, nextOpts);
      if (leaseState.disposed && !hasExplicitOwner) await nsRef.sessions.unregister(leaseState.id);
      return result;
    };
    const registerScoped = wrapLeaseRegistration('register');
    const registerWorldInfoScoped = wrapLeaseRegistration('registerWorldInfo');
    const scopedSessions = new Proxy(nsRef.sessions, {
      get(target, prop) {
        if (prop === 'register') return registerScoped;
        if (prop === 'registerWorldInfo') return registerWorldInfoScoped;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const lease: NamespaceLease = Object.freeze({
      namespace,
      storageKey,
      abiVersion: KERNEL_ABI_VERSION,
      version: engine.VERSION,
      sessions: scopedSessions,
      get controller() { return nsRef.sessions.controller; },
      engine,
      async dispose() {
        if (leaseState.disposed) return;
        leaseState.disposed = true;
        nsRef.leases.delete(leaseState.id);
        if (nsRef.leases.size === 0 && (namespace !== 'solve' || !isNative)) {
          nsRef.unwatchSessions();
          nsRef.sessions.dispose();
          namespaces.delete(namespace);
          maybeCleanupGlobals();
          return;
        }
        await nsRef.sessions.unregister(leaseState.id);
        maybeCleanupGlobals();
      },
    });
    return lease;
  };

  const listNamespaces: SolveKernelV1['listNamespaces'] = () => {
    const out: ReturnType<SolveKernelV1['listNamespaces']> = [];
    for (const ns of namespaces.values()) {
      const status = ns.sessions.getStatus();
      out.push({
        namespace: ns.namespace,
        storageKey: ns.storageKey,
        scope: ns.scope,
        waitBeforeRequest: ns.waitBeforeRequest,
        toastWarnings: ns.toastWarnings,
        native: isNative,
        providerCount: ns.leases.size,
        phase: status.phase,
        ...(status.chatId !== undefined ? { chatId: status.chatId } : {}),
      });
    }
    return out;
  };

  const kernel: SolveKernelV1 = {
    get abiVersion() { return KERNEL_ABI_VERSION; },
    get abiMinor() { return KERNEL_ABI_MINOR; },
    get version() { return engine.VERSION; },
    get isNative() { return isNative; },
    engine,
    openNamespace,
    async submitTogether(changes, actionId) {
      return SillyTavernController.submitTogether(Object.entries(changes).map(([name, change]) => {
        const controller = namespaces.get(name)?.sessions.controller;
        if (!controller) fail('NAMESPACE_UNBOUND', `命名空间 ${name} 尚未绑定`);
        return { ...change, controller };
      }), actionId);
    },
    listNamespaces,
    upgradeToFull(options) {
      const nextNative = isNative || Boolean(options.native);
      const nextDebugger = options.debugger ?? fullDebugger;
      const changed = !fullUpgraded || nextNative !== isNative || nextDebugger !== fullDebugger;
      isNative = nextNative;
      fullDebugger = nextDebugger;
      fullUpgraded = true;
      ensureFetch();
      ensureInterceptor();
      if (changed) kernel[KERNEL_FULL_HOOK]?.({ debugger: fullDebugger, native: isNative });
      return kernel;
    },
    [KERNEL_RELEASE_FULL]() {
      isNative = false;
      fullUpgraded = false;
      maybeCleanupGlobals();
    },
    get [KERNEL_FULL_STATE]() {
      return { debugger: fullDebugger, native: isNative };
    },
    distribution() {
      return {
        native: isNative,
        abiVersion: KERNEL_ABI_VERSION,
        abiMinor: KERNEL_ABI_MINOR,
        version: engine.VERSION,
        namespaces: [...namespaces.keys()],
      };
    },
  };
  if (isNative) {
    ensureFetch();
    ensureInterceptor();
  }
  return kernel;
}

/** Install or reuse the singleton headless SOLVE Kernel v1 on the given host scope. */
export function installKernel(options: { scope?: any; native?: boolean; minAbiMinor?: number } = {}): SolveKernelV1 {
  const scope = options.scope ?? hostWindow();
  const existing = scope[KERNEL_REGISTRY_KEY] as SolveKernelV1 | undefined;
  if (existing) {
    if (existing.abiVersion !== KERNEL_ABI_VERSION) {
      fail(
        'KERNEL_ABI_INCOMPATIBLE',
        `页面已加载不兼容主版本的 SOLVE Kernel（当前 ABI v${existing.abiVersion} / ${existing.version}，请求 ABI v${KERNEL_ABI_VERSION} / ${engine.VERSION}），请统一主版本后刷新页面`,
      );
    }
    if (options.minAbiMinor !== undefined && (existing.abiMinor ?? 0) < options.minAbiMinor) {
      console.warn(`[SOLVE Kernel] 当前页面 ABI minor (${existing.abiMinor ?? 0}) 低于请求方期望 (${options.minAbiMinor})，将按向后兼容模式继续运行。`);
    }
    if (options.native) existing.upgradeToFull({ native: true });
    return existing;
  }
  if (!scope.__SOLVE_RUNTIME_V1__ && scope.SOLVE) {
    if (typeof scope.SOLVE.version !== 'string') {
      fail('RUNTIME_COLLISION', '检测到未参与握手的全局 SOLVE 对象，拒绝覆盖');
    }
    console.warn(`[SOLVE Kernel] 检测到未接入 __SOLVE_KERNEL__ 握手协议的旧版 SOLVE（${scope.SOLVE.version}），建议刷新页面并升级到统一版本。`);
  }
  const kernel = createKernel(scope, { native: options.native });
  scope[KERNEL_REGISTRY_KEY] = kernel;
  return kernel;
}
