import { randomId } from '../portable-crypto.js';
import * as engine from '../index.js';
import type { SolveSessionManager } from './sessions.js';
import { hideOperationBlocks } from './controller.js';
import type { AttachOptions } from './controller.js';
import type { PublicRegistrationOptions, PublicWorldInfoRegistrationOptions } from './sessions.js';
import { fail } from '../json.js';
import { readWorldInfoSelection } from './world-info.js';
import type { WorldInfoSelection } from './world-info.js';
import type { Definition } from '../types.js';
import { installGate } from './gate.js';
import { installButtons } from './buttons.js';
import { installInjection } from './inject.js';
import { DEFAULT_BLOCK_TAGS } from '../parser.js';
import {
  hostWindow,
  installKernel,
  KERNEL_ABI_VERSION,
  KERNEL_FULL_HOOK,
  KERNEL_REGISTRY_KEY,
  KERNEL_RELEASE_FULL,
  type NamespaceLease,
  type SolveKernelV1,
} from './kernel.js';

export type Carrier = 'native' | 'dynamic' | 'embedded';
const registryKey = '__SOLVE_RUNTIME_V1__';
/** Where this runtime was loaded from (tells dev builds apart: the folder name carries the build). Empty in the single-file carrier. */
const LOADED_FROM: string | undefined = (() => { try { return (import.meta as { url?: string }).url || undefined; } catch { return undefined; } })();
export { hostWindow };

function compareVersion(a: string, b: string): number {
  const parse = (v: string) => { const [m, p] = String(v).split('-', 2); return { nums: m!.split('.').map(n => Number(n) || 0), pre: p ?? '' }; };
  const pa = parse(a), pb = parse(b);
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true });
}

/** Must run in the host realm. Script loaders inject this module into the parent page. */
export function installRuntime(options: { scope?: any; native?: boolean } = {}) {
  const scope = options.scope ?? globalThis as any;
  const existingKernel = scope[KERNEL_REGISTRY_KEY] as SolveKernelV1 | undefined;
  if (existingKernel) {
    if (existingKernel.abiVersion !== KERNEL_ABI_VERSION) {
      fail(
        'KERNEL_ABI_INCOMPATIBLE',
        `页面已加载不兼容主版本的 SOLVE Kernel（当前 ABI v${existingKernel.abiVersion} / ${existingKernel.version}，请求 ABI v${KERNEL_ABI_VERSION} / ${engine.VERSION}），请统一主版本后刷新页面`,
      );
    }
    const existing = scope[registryKey] as ReturnType<typeof createRuntime> | undefined;
    if (existing) {
      existingKernel.upgradeToFull({ native: options.native });
      existing.configure?.(options);
      return existing.api;
    }
    // Scenario B: headless Kernel loaded first (e.g. with 'kami' active). Mount the shared runtime in-place without teardown.
    const runtime = createRuntime(scope, existingKernel, options);
    scope[registryKey] = runtime;
    scope.SOLVE = runtime.api;
    existingKernel.upgradeToFull({ native: options.native });
    return runtime.api;
  }
  const existing = scope[registryKey] as ReturnType<typeof createRuntime> | undefined;
  if (existing) {
    const existingVer = String(existing.api.version ?? '0.0.0');
    const cmp = compareVersion(engine.VERSION, existingVer);
    if (cmp === 0) {
      existing.configure?.(options);
      return existing.api;
    }
    if (cmp < 0) {
      const msg = `页面已有新版 SOLVE（${existingVer}），当前加载的 ${engine.VERSION} 已自动复用新版继续运行。`;
      console.warn('[SOLVE] ' + msg);
      try { scope.toastr?.warning(msg, 'SOLVE 版本提示', { timeOut: 8000 }); } catch { /* no toasts */ }
      existing.configure?.(options);
      return existing.api;
    }
    const msg = `检测到旧版 SOLVE（${existingVer}），已由新版 ${engine.VERSION} 自动接管运行。`;
    console.warn('[SOLVE] ' + msg);
    try { scope.toastr?.warning(msg, 'SOLVE 已自动升级', { timeOut: 8000 }); } catch { /* no toasts */ }
    try { existing.teardown?.(); } catch { /* best-effort cleanup of old version */ }
  } else if (scope.SOLVE) {
    if (typeof scope.SOLVE.version !== 'string') throw Object.assign(new Error('检测到未参与握手的全局 SOLVE 对象，拒绝覆盖'), { code: 'RUNTIME_COLLISION' });
    const legacyVer = scope.SOLVE.version;
    const msg = `检测到未接入握手协议的旧版 SOLVE（${legacyVer}），已由 ${engine.VERSION} 接管。`;
    console.warn('[SOLVE] ' + msg);
    try { scope.toastr?.warning(msg, 'SOLVE 已接管', { timeOut: 8000 }); } catch { /* no toasts */ }
    try { scope.SOLVE.detach?.(); } catch { /* ignore */ }
  }
  const kernel = installKernel({ scope, native: options.native });
  const runtime = createRuntime(scope, kernel, options);
  scope[registryKey] = runtime;
  scope.SOLVE = runtime.api;
  kernel.upgradeToFull({ native: options.native });
  return runtime.api;
}
function createRuntime(scope: any, kernel: SolveKernelV1, initial: { native?: boolean }) {
  const publicOptions = <T extends object>(options: T): T => {
    if (Object.hasOwn(options, 'owner') || Object.hasOwn(options, 'priority')) fail('REGISTRATION_OPTIONS', 'owner 和 priority 由载体管理，不能通过此注册入口指定');
    return options;
  };
  let solveLease: NamespaceLease | undefined;
  let sessions: SolveSessionManager | undefined, native = Boolean(initial.native);
  const providers = new Map<string, Carrier>();
  const sessionWatchers = new Set<() => void>();
  let injection: ReturnType<typeof installInjection> | undefined;
  const manager = () => {
    if (!scope.SillyTavern?.getContext) throw new Error('SOLVE需要在SillyTavern 1.19页面内运行');
    if (!sessions) {
      solveLease = kernel.openNamespace('solve', {
        kind: native ? 'native' : 'dynamic',
        storageKey: 'solve',
        scope: 'bound-characters',
        macroPrefix: 'solve',
        blockTags: DEFAULT_BLOCK_TAGS,
        waitBeforeRequest: true,
        toastWarnings: true,
        enableGate: true,
      });
      sessions = solveLease.sessions;
      installGate(scope, sessions);
      // The repair button row follows the session manager once it exists (binding changes are announced through it).
      sessions.subscribe(() => { for (const watcher of sessionWatchers) watcher(); });
      for (const watcher of sessionWatchers) watcher();
      // 随正文输出：生成前把操作说明、指南、变量和反馈注入写正文的模型。
      injection ??= installInjection(scope, () => sessions?.controller);
    }
    return sessions;
  };
  const getGuide = (tag?: string): string => {
    const controller = manager().controller;
    if (!controller) fail('NOT_BOUND', '当前聊天尚未绑定SOLVE定义');
    return controller.getGuide(tag);
  };
  const readOnlySessions = () => {
    const m = manager();
    return Object.freeze({
      get controller() { return m.controller; },
      getStatus: () => m.getStatus(),
      subscribe: (listener: () => void) => m.subscribe(listener),
      /** Bind a chat that is waiting for a pick (phase 'choose') to one of the candidates listed by getStatus(). */
      choose: (key: string) => m.choose(key),
      /** Remember that the current chat does not use SOLVE (phase 'off'); only valid before the chat has an archive. */
      turnOff: () => m.turnOff(),
      inspectArchive: (commitId?: string) => m.inspectArchive(commitId),
      reconcile: (reload?: boolean) => m.reconcile(reload),
      journal: m.journal,
    });
  };
  let carrierSource: string | undefined = LOADED_FROM;
  let disposeButtons: (() => void) | undefined;
  let unhide: (() => void) | undefined;
  let tornDown = false;
  // Release only this runtime. Other kernel namespaces retain their shared hooks.
  const teardown = (full = true) => {
    if (full && tornDown) return;
    if (full) tornDown = true;
    disposeButtons?.(); disposeButtons = undefined;
    scope.document?.removeEventListener?.('DOMContentLoaded', mountButtons);
    injection?.dispose(); injection = undefined;
    const lease = solveLease;
    solveLease = undefined;
    sessions = undefined;
    if (full) kernel[KERNEL_RELEASE_FULL]?.();
    if (lease) void lease.dispose();
    for (const watcher of sessionWatchers) watcher();
    if (full) sessionWatchers.clear();
    unhide?.(); unhide = undefined;
    if (full) {
      if (kernel[KERNEL_FULL_HOOK] === wrappedFullHook) {
        if (previousHook) kernel[KERNEL_FULL_HOOK] = previousHook;
        else delete kernel[KERNEL_FULL_HOOK];
      }
      if (scope[registryKey]?.api === api) delete scope[registryKey];
      if (scope.SOLVE === api) delete scope.SOLVE;
      delete scope.__SOLVE_LOADING__;
      console.info('[SOLVE] 已卸载运行时，其他命名空间不受影响');
    }
  };
  const ensureHideHook = () => {
    if (tornDown || unhide) return;
    try {
      const formatter = scope.SillyTavern?.getContext?.()?.messageFormatter;
      if (formatter?.addHook) unhide = hideOperationBlocks(formatter, () => !tornDown && scope[registryKey] !== undefined, DEFAULT_BLOCK_TAGS);
    } catch (error) { console.warn('[SOLVE] 隐藏操作块的显示钩子没有装上', error); }
  };
  const mountButtons = () => {
    if (tornDown || disposeButtons || !scope.document?.body || !scope.document.querySelector || !scope.setInterval) return;
    disposeButtons = installButtons(scope, {
      controller: () => sessions?.controller,
      onSessions(listener) { sessionWatchers.add(listener); return () => { sessionWatchers.delete(listener); }; },
    });
  };
  const mountHost = () => {
    ensureHideHook();
    mountButtons();
  };
  const api = Object.freeze({ ...engine, version: engine.VERSION,
    getGuide,
    attach(definition: Definition, options: AttachOptions = {}) { return manager().attach(definition, options); },
    register(definition: Definition, options: PublicRegistrationOptions = {}) { return manager().register(definition, { ...publicOptions(options), owner: 'native', priority: 0 }); },
    registerWorldInfo(definition: Definition, options: PublicWorldInfoRegistrationOptions = {}) { return manager().registerWorldInfo(definition, { ...publicOptions(options), owner: 'native', priority: 0 }); },
    readWorldInfo(options: WorldInfoSelection = {}) { return readWorldInfoSelection(() => scope.SillyTavern.getContext(), options, scope.fetch.bind(scope)); },
    detach() { sessions?.detach(); },
    /** Remove SOLVE from the page now (as when its last script is turned off). Loading it again starts fresh. */
    uninstall() { teardown(); },
    get controller() { return sessions?.controller; },
    get sessions() { return readOnlySessions(); },
    distribution() { return { native, providers: [...providers].map(([id, kind]) => ({ id, kind })), ...(carrierSource ? { source: carrierSource } : {}) }; },
    /** What the last generation got from SOLVE's prompt injection (随正文输出). */
    injection() { return injection?.report(); },
    use(options: { kind: Exclude<Carrier, 'native'> }) {
      mountHost();
      const owner = `card:${randomId(scope.crypto)}`;
      providers.set(owner, options.kind);
      if (!carrierSource && options.kind === 'embedded') carrierSource = `embedded:${engine.VERSION}`;
      let disposed = false;
      return Object.freeze({ ...engine, version: engine.VERSION,
        getGuide(tag?: string) { if (disposed) throw new Error('该脚本入口已停用'); return getGuide(tag); },
        get controller() { return sessions?.controller; }, get sessions() { return readOnlySessions(); },
        async register(definition: Definition, registration: PublicRegistrationOptions = {}) {
          if (disposed) throw new Error('该脚本入口已停用');
          const result = await manager().register(definition, { ...publicOptions(registration), owner, priority: 10 });
          if (disposed) await manager().unregister(owner);
          return result;
        },
        async registerWorldInfo(definition: Definition, registration: PublicWorldInfoRegistrationOptions = {}) {
          if (disposed) throw new Error('该脚本入口已停用');
          const result = await manager().registerWorldInfo(definition, { ...publicOptions(registration), owner, priority: 10 });
          if (disposed) await manager().unregister(owner);
          return result;
        },
        readWorldInfo(options: WorldInfoSelection = {}) {
          if (disposed) throw new Error('该脚本入口已停用');
          return readWorldInfoSelection(() => scope.SillyTavern.getContext(), options, scope.fetch.bind(scope));
        },
        async dispose() {
          if (disposed) return; disposed = true; providers.delete(owner);
          if (sessions) await sessions.unregister(owner);
          // The last script that loaded SOLVE is gone (turned off, removed, or its card closed): leave nothing behind.
          if (!native && !providers.size) teardown(true);
        }
      });
    }
  });
  const configure = (options: { native?: boolean }) => {
    native ||= Boolean(options.native);
  };
  const onFullUpgrade = (options: { native: boolean }) => {
    configure(options);
    mountHost();
  };
  const previousHook = kernel[KERNEL_FULL_HOOK];
  const wrappedFullHook = (options: { native: boolean }) => {
    previousHook?.(options);
    onFullUpgrade(options);
  };
  kernel[KERNEL_FULL_HOOK] = wrappedFullHook;
  configure(initial);
  // Operation blocks stay hidden in the chat whenever SOLVE is on the page (also while a chat is loading or not bound).
  ensureHideHook();
  if (scope.document?.readyState === 'loading') scope.document.addEventListener('DOMContentLoaded', mountButtons, { once: true }); else mountButtons();
  console.info(`[SOLVE] ${engine.VERSION} 共享运行时已加载（复用 Kernel ABI v${kernel.abiVersion}）`);
  return { api, configure, teardown: () => teardown(true) };
}
