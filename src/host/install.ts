import * as engine from '../index.js';
import { SolveSessionManager } from './sessions.js';
import { hideOperationBlocks } from './controller.js';
import type { AttachOptions } from './controller.js';
import type { PublicRegistrationOptions, PublicWorldInfoRegistrationOptions } from './sessions.js';
import { fail } from '../json.js';
import { readWorldInfoSelection } from './world-info.js';
import type { WorldInfoSelection } from './world-info.js';
import type { Definition } from '../types.js';
import { closeDebugger, openDebugger } from '../debug/launcher.js';
import type { DebugTarget } from '../debug/launcher.js';
import { engineRequest, nativeSaveBody } from './fetch-origin.js';
import { BgmPlayer } from './bgm.js';
import { installInjection } from './inject.js';
import type { BgmTrack } from '../types.js';

export type Carrier = 'native' | 'dynamic' | 'embedded';
const registryKey = '__SOLVE_RUNTIME_V1__';
/** Where this runtime was loaded from (tells dev builds apart: the folder name carries the build). Empty in the single-file carrier. */
const LOADED_FROM: string | undefined = (() => { try { return (import.meta as { url?: string }).url || undefined; } catch { return undefined; } })();
export function hostWindow(): any {
  if (typeof window === 'undefined') return globalThis;
  try { if (window.parent !== window && (window.parent as any).SillyTavern?.getContext) return window.parent; } catch { /* reject below */ }
  return window;
}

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
export function installRuntime(options: { scope?: any; debugger?: DebugTarget; native?: boolean } = {}) {
  const scope = options.scope ?? globalThis as any;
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
    try { scope.SOLVE.detach?.(); scope.SOLVE.closeDebugger?.(); } catch { /* ignore */ }
  }
  const runtime = createRuntime(scope, options);
  scope[registryKey] = runtime;
  scope.SOLVE = runtime.api;
  return runtime.api;
}
function createRuntime(scope: any, initial: { debugger?: DebugTarget; native?: boolean }) {
  const publicOptions = <T extends object>(options: T): T => {
    if (Object.hasOwn(options, 'owner') || Object.hasOwn(options, 'priority')) fail('REGISTRATION_OPTIONS', 'owner 和 priority 由载体管理，不能通过此注册入口指定');
    return options;
  };
  let sessions: SolveSessionManager | undefined, target = initial.debugger, native = Boolean(initial.native);
  const providers = new Map<string, Carrier>();
  let bgm: BgmPlayer | undefined, unwatchController: (() => void) | undefined, unwatchSessions: (() => void) | undefined;
  // Music follows the bound chat: re-evaluated on every controller change, silent while unbound.
  const watchMusic = (manager: SolveSessionManager) => {
    bgm ??= new BgmPlayer(scope, () => {
      const controller = sessions?.controller;
      if (!controller) return undefined;
      try { return { definition: controller.core.definition, state: controller.getState() }; } catch { return undefined; }
    });
    let bound: unknown;
    const rebind = () => {
      const controller = manager.controller;
      if (controller !== bound) { unwatchController?.(); bound = controller; unwatchController = controller?.subscribe(() => bgm?.sync()); }
      bgm?.sync();
    };
    unwatchSessions?.(); unwatchSessions = manager.subscribe(rebind); rebind();
    return manager;
  };
  const sessionWatchers = new Set<() => void>();
  let injection: ReturnType<typeof installInjection> | undefined;
  /** Set once the page UI is up (it can ask the player): new chats wait for 选择数据结构. */
  let gate: { auto?: () => string | undefined } | undefined;
  const manager = () => {
    if (!scope.SillyTavern?.getContext) throw new Error('SOLVE需要在SillyTavern 1.19页面内运行');
    if (!sessions) {
      sessions = watchMusic(new SolveSessionManager(() => scope.SillyTavern.getContext(), scope.fetch.bind(scope)));
      // The status bar follows the session manager once it exists (binding changes are announced through it).
      sessions.subscribe(() => { for (const watcher of sessionWatchers) watcher(); });
      for (const watcher of sessionWatchers) watcher();
      // 随正文输出：生成前把操作说明、指南、变量和反馈注入写正文的模型（按设置 › 变量更新 › 提示词注入）。
      injection ??= installInjection(scope, () => sessions?.controller);
      // The page's catalog: chats can always be bound to the official structure, whichever card is open (archived
      // official chats resolve by fingerprint; new ones only when the player picks it in 选择数据结构).
      void sessions.register(engine.compileStructure(engine.officialStructure), { characters: [], owner: 'catalog', priority: -1 })
        .catch(error => console.warn('[SOLVE] 官方数据结构注册失败', error));
      if (gate) sessions.setGate(gate);
    }
    return sessions;
  };
  const music = () => { manager(); return bgm!; };
  const bgmApi = Object.freeze({
    status: () => music().status(),
    setEnabled: (enabled: boolean) => music().setEnabled(enabled),
    setVolume: (volume: number) => music().setVolume(volume),
    addTracks: (tracks: BgmTrack[]) => music().addTracks(tracks),
    removeTrack: (id: string) => music().removeTrack(id),
    setActive: (id: string) => music().setActive(id),
    setUseDefaults: (on: boolean) => music().setUseDefaults(on),
    next: () => music().next(),
    createCollection: (name: string, tracks?: string[]) => music().createCollection(name, tracks),
    setInCollection: (id: string, tracks: string[], remove?: boolean) => music().setInCollection(id, tracks, remove),
    subscribe: (listener: () => void) => music().subscribe(listener),
  });
  const launch = () => { if (target) openDebugger(target, scope.document); };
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
      inspectArchive: (commitId?: string) => m.inspectArchive(commitId),
      reconcile: (reload?: boolean) => m.reconcile(reload),
      journal: m.journal,
    });
  };
  let carrierSource: string | undefined = LOADED_FROM;
  let disposeStatusBar: (() => void) | undefined;
  let uninstallFetch: (() => void) | undefined;
  let unhide: (() => void) | undefined;
  let tornDown = false;
  /**
   * Remove everything this runtime put into the page: the status bar layer (dialogs, floating button, quick buttons,
   * wand-menu entries), the debug panel, chat bindings (their event listeners and macros), prompt injections, music,
   * the fetch guard, the generation interceptor and the globals. Chats, settings and saved presets are the player's
   * data and stay. The operation-block display hook turns itself off.
   */
  const teardown = (full = true) => {
    if (full && tornDown) return;
    if (full) tornDown = true;
    try { disposeStatusBar?.(); } catch (error) { console.warn('[SOLVE] 卸载状态栏出错', error); }
    disposeStatusBar = undefined;
    unwatchSessions?.(); unwatchController?.(); unwatchSessions = unwatchController = undefined;
    bgm?.dispose(); bgm = undefined;
    injection?.dispose(); injection = undefined;
    sessions?.dispose(); sessions = undefined;
    for (const watcher of sessionWatchers) watcher();
    if (full) sessionWatchers.clear();
    closeDebugger();
    unhide?.(); unhide = undefined;
    uninstallFetch?.(); uninstallFetch = undefined;
    if (full) {
      if (scope.solve_generation_interceptor === interceptor) delete scope.solve_generation_interceptor;
      if (scope[registryKey]?.api === api) delete scope[registryKey];
      if (scope.SOLVE === api) delete scope.SOLVE;
      delete scope.__SOLVE_LOADING__;
      console.info('[SOLVE] 已卸载，页面上不留 SOLVE 的界面和钩子');
    }
  };
  const ensureFetch = () => {
    if (tornDown || uninstallFetch || !scope.fetch || !scope.location) return;
    const upstream = scope.fetch;
    const wrapped = function(input: RequestInfo | URL, init?: RequestInit) {
      // Torn down while another script kept our wrapper inside its own: pass straight through.
      if (tornDown) return upstream.call(scope, input, init);
      let url: URL;
      try { url = new URL(typeof input === 'string' ? input : 'url' in input ? input.url : input.href, scope.location.href); }
      catch { return upstream.call(scope, input, init); }
      if (url.origin === scope.location.origin && url.pathname === '/api/chats/save' && !(init as any)?.[engineRequest]) {
        return (async () => {
          const body = await nativeSaveBody(input, init, url), controller = sessions?.controller;
          const ctx = scope.SillyTavern?.getContext?.();
          const avatar = ctx?.characters?.[ctx.characterId]?.avatar;
          // Lightweight mode: never block unbound or group chats; only guard the active bound single-character chat.
          if (body && body.avatar_url && !body.is_group && ctx?.groupId == null
            && controller && body.file_name === controller.boundChatId && body.avatar_url === avatar) {
            return controller.guardNativeSave(body, () => upstream.call(scope, input, init));
          }
          return upstream.call(scope, input, init);
        })();
      }
      // Script carriers have no generate interceptor: the same check runs here (skipping internal operator requests).
      const controller = sessions?.controller;
      if (!native && !(init as any)?.[engineRequest] && controller && url.origin === scope.location.origin
        && /^\/api\/(?:backends\/(?:chat-completions|text-completions)|novelai|horde|kobold)\/generate(?:\/|$)/u.test(url.pathname)
        && scope.SillyTavern?.getContext?.()?.chatId === controller.boundChatId) {
        const signal = init?.signal ?? (typeof input === 'object' && 'signal' in input ? (input as Request).signal : undefined);
        if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
        return controller.beforeRequest().catch(() => undefined).then(() => {
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          return upstream.call(scope, input, init);
        });
      }
      return upstream.call(scope, input, init);
    };
    scope.fetch = wrapped;
    uninstallFetch = () => { if (scope.fetch === wrapped) scope.fetch = upstream; uninstallFetch = undefined; };
  };
  ensureFetch();
  const api = Object.freeze({ ...engine, version: engine.VERSION,
    openDebugger: launch, closeDebugger,
    getGuide,
    bgm: bgmApi,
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
    use(options: { kind: Exclude<Carrier, 'native'>; debugger?: DebugTarget }) {
      ensureFetch();
      mountStatusBar();
      const owner = `card:${scope.crypto.randomUUID()}`;
      providers.set(owner, options.kind);
      if (options.debugger) target = options.debugger;
      if (!carrierSource && options.kind === 'embedded') carrierSource = `embedded:${engine.VERSION}`;
      let disposed = false;
      return Object.freeze({ ...engine, version: engine.VERSION, openDebugger: launch, closeDebugger,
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
  const interceptor = (chat: any[], size: number, abort: (immediate: boolean) => void) => sessions?.controller?.intercept(chat, size, abort);
  scope.solve_generation_interceptor = interceptor;
  const configure = (options: { debugger?: DebugTarget; native?: boolean }) => {
    if (options.debugger) target = options.debugger;
    native ||= Boolean(options.native);
  };
  configure(initial);
  // Status bar in the page (browser only; the declared layout decides whether anything is shown).
  // Operation blocks stay hidden in the chat whenever SOLVE is on the page (also while a chat is loading or not bound).
  try {
    const formatter = scope.SillyTavern?.getContext?.()?.messageFormatter;
    if (formatter?.addHook) unhide = hideOperationBlocks(formatter, () => !tornDown && scope[registryKey] !== undefined);
  } catch (error) { console.warn('[SOLVE] 隐藏操作块的显示钩子没有装上', error); }
  const mountStatusBar = () => {
    if (tornDown || disposeStatusBar || !scope.document?.body || typeof scope.CSSStyleSheet !== 'function' || !('adoptedStyleSheets' in (scope.Document?.prototype ?? {}))) return;
    disposeStatusBar = () => undefined;
    void import('./statusbar.js').then(m => {
      if (tornDown || !disposeStatusBar) return;
      gate = {};
      if (scope.SillyTavern?.getContext) manager().setGate(gate);
      disposeStatusBar = m.installStatusBar(scope, {
        sessions: () => sessions,
        onSessions: (listener: () => void) => { sessionWatchers.add(listener); return () => { sessionWatchers.delete(listener); }; },
        bgm: () => sessions ? bgm : undefined,
        injection: () => injection?.report(),
        ...(carrierSource ? { source: carrierSource } : {}),
      });
    }).catch(error => { disposeStatusBar = undefined; console.warn('[SOLVE] 状态栏加载失败', error); });
  };
  if (scope.document?.readyState === 'loading') scope.document.addEventListener('DOMContentLoaded', mountStatusBar, { once: true }); else mountStatusBar();
  console.info(`[SOLVE] ${engine.VERSION} 共享运行时已加载`);
  return { api, configure, teardown: () => teardown(true) };
}
