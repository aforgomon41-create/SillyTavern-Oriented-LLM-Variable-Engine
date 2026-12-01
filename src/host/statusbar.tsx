/**
 * The status bar in the tavern page: a shadow-DOM layer that shows the bound chat's state through the structure's
 * declared layout (src/ui/statusbar), with the player interactions, settings and music wired to the engine.
 *
 * Styling: when the Kami preset's runtime is on the page (KamiRuntimeNext), its design-system and skin sheets are
 * attached to this layer, so the status bar wears the player's Kami skin; otherwise SOLVE's default skin is used.
 * Either way React, the components and the status bar code are SOLVE's own.
 */
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { KitProvider, useKit } from '../ui/kit.js';
import { PortalContext, solveKit } from '../ui/kit-solve/index.js';
import { StatusBar, type BgmView, type Mode } from '../ui/statusbar/views.js';
import { StatusModel } from '../ui/statusbar/model.js';
import type { Interact } from '../ui/statusbar/interact.js';
import { SettingsBody, type LocalPrefs, type SettingsHost } from '../ui/statusbar/settings.js';
import { UPDATE_DEFAULTS, type UpdateHost, type UpdatePrefs } from '../ui/statusbar/update.js';
import { AskDefaultDialog, detectFrameworks, FRAMEWORK_NAME, GATE_DEFAULTS, OffLauncher, OtherFrameworkDialog, OwnStructureNotice, type CardSnapshot, type ChatGateState, type Detection, type GatePrefs, type StructureHost } from '../ui/statusbar/gate.js';
import type { BgmStatus } from './bgm.js';
import type { BgmTrack, Batch, CompiledDefinition, Definition, LogicalState } from '../types.js';
import tokensCss from '../ui/kit-solve/tokens.css';
import kitCss from '../ui/kit-solve/kit.css';
import statusCss from '../ui/statusbar/statusbar.css';
import debugCss from '../ui/debug/debug.css';
import builderCss from '../ui/builder/builder.css';
import { jerCss } from '../ui/debug/console.js';
import { xyCss } from '../ui/builder/blueprint.js';
import { DebugPanel } from '../ui/debug/panel.js';
import type { DebugHost } from '../ui/debug/shared.js';
import { StructureBuilder, type BuilderHost } from '../ui/builder/builder.js';
import { officialStructure } from '../official/structure.js';
import { compileStructure } from '../structure.js';
import { VERSION } from '../version.js';
import { UPDATE_PREFS, detectCardMacros, injectTexts, type InjectionReport } from './inject.js';
import { readWorldInfoSelection } from './world-info.js';
import type { InjectKey } from '../ui/statusbar/inject.js';
import { ImageGenContext, imageFields, imageSpec, type ImageGenView } from '../ui/statusbar/imagegen.js';
import { IMAGE_DEFAULTS, IMAGE_PREFS, ImageService, PLUGIN_LABELS, type ImagePrefs } from './images.js';
import { dormant } from '../schema.js';

const PREFS = 'solve.statusbar.prefs.v1';
const UPDATE = UPDATE_PREFS;
export const GATE = 'solve.gate.v1';
const LAYERS = '@layer k.reset, k.tokens, k.base, k.components, k.skin, k.lock;';
interface ControllerLike {
  core: { definition: CompiledDefinition };
  getState(): LogicalState;
  getStatus(): { ready: boolean; busy: boolean; reason: string; pendingCount: number; generating?: boolean };
  subscribe(listener: () => void): () => void;
  runtime?: { getCommit(): { actions: { source: string; authorInputs?: any }[] } | undefined };
  preview(operations: Batch, authorInputs?: any): Promise<{ feedback: { level: string; message: string }[] }>;
  submit(operations: Batch, options?: { authorInputs?: any }): Promise<unknown>;
  undoUser(): Promise<unknown>;
  setModule(name: string, enabled: boolean): Promise<unknown>;
  setSettings(patch: any): Promise<unknown>;
}
interface SessionsLike { controller?: ControllerLike; subscribe(listener: () => void): () => void; getStatus?(): any; inspectArchive?(commitId?: string): Promise<any> }
interface BgmLike { status(): BgmStatus; setEnabled(v: boolean): void; setVolume(v: number): void; addTracks(t: BgmTrack[]): void; removeTrack(id: string): void; subscribe(l: () => void): () => void }
export interface StatusBarHost {
  sessions(): SessionsLike | undefined;
  onSessions(listener: () => void): () => void;
  bgm(): BgmLike | undefined;
  injection?(): InjectionReport | undefined;
  gateRegister?: (definition: Definition, characters: string[]) => Promise<string>;
  gateUnregister?: () => Promise<void>;
  source?: string;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const safeDecode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
const read = <T,>(scope: any, key: string, fallback: T): T => { try { return JSON.parse(scope.localStorage?.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; } };
const write = (scope: any, key: string, value: unknown) => { try { scope.localStorage?.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } };

/** Mount once per page; follows chat binding changes. Returns a disposer. */
export function installStatusBar(scope: any, host: StatusBarHost): () => void {
  const doc: Document = scope.document;
  const el = doc.createElement('solve-statusbar');
  // The layer spans the viewport without taking clicks, and is itself the containing block of the fixed launcher and
  // panel: the tavern transforms <html> on phones (which would pin fixed elements to a 0-high box), and skins may give
  // the surface layout containment.
  el.setAttribute('style', 'position:fixed;left:0;top:0;width:100vw;height:100dvh;transform:translateZ(0);z-index:9990;pointer-events:none;display:block;');
  const shadow = el.attachShadow({ mode: 'open' });
  const surface = doc.createElement('div'); surface.setAttribute('data-k-surface', 'layer');
  const app = doc.createElement('div'), portal = doc.createElement('div');
  portal.setAttribute('data-k-portal', '');
  surface.append(app, portal); shadow.append(surface);
  doc.body.append(el);

  // ── styles: Kami's sheets when the preset runtime is present, SOLVE's default skin otherwise ──
  const sheet = (css: string) => { const s = new scope.CSSStyleSheet(); s.replaceSync(css); return s as CSSStyleSheet; };
  const own = sheet(LAYERS + '\n@layer k.components {\n' + statusCss + '\n' + jerCss + '\n' + xyCss + '\n' + debugCss + '\n' + builderCss + '\n}\n'
    + '[data-k-surface="layer"] { position: absolute; inset: 0; pointer-events: none; background: none; }\n'
    + '[data-k-surface="layer"] > div > * { pointer-events: auto; }');
  const standalone = [sheet(LAYERS + '\n' + tokensCss), sheet(LAYERS + '\n' + kitCss)];
  let detachKami: (() => void) | undefined, kamiAttrs: string[] = [];
  const darkPage = () => {
    // Follow the tavern theme: a dark page background gets the dark scheme.
    try {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/u.exec(scope.getComputedStyle(doc.body).backgroundColor);
      if (m) return (0.2126 * +m[1]! + 0.7152 * +m[2]! + 0.0722 * +m[3]!) / 255 < 0.5;
    } catch { /* fall through */ }
    try { return scope.matchMedia('(prefers-color-scheme: dark)').matches; } catch { return false; }
  };
  const applyStyles = () => {
    const kami = read<{ skin?: string }>(scope, PREFS, {}).skin === 'solve' ? undefined : scope.KamiRuntimeNext;
    surface.removeAttribute('data-k-mode'); surface.removeAttribute('data-k-motion');
    for (const name of kamiAttrs) surface.removeAttribute(name);
    kamiAttrs = [];
    if (kami?.hub && kami?.current) {
      if (!detachKami) {
        shadow.adoptedStyleSheets = [own];
        detachKami = kami.hub(doc).attach(shadow); // puts Kami's ds + skin sheets first, keeps ours after
      }
      for (const [name, value] of Object.entries(kami.current().attrs as Record<string, string>)) { surface.setAttribute(name, value); kamiAttrs.push(name); }
      surface.setAttribute('data-solve-skin', 'kami');
    } else {
      detachKami?.(); detachKami = undefined;
      shadow.adoptedStyleSheets = [...standalone, own];
      surface.setAttribute('data-k-mode', darkPage() ? 'dark' : 'light');
      surface.setAttribute('data-k-motion', 'full');
      surface.setAttribute('data-solve-skin', 'solve');
    }
  };
  applyStyles();
  const onSkin = () => applyStyles();
  doc.addEventListener('kami:skin-changed', onSkin);
  doc.addEventListener('kami-runtime-ready', onSkin);
  doc.addEventListener('solve:statusbar-prefs', onSkin);

  const root: Root = createRoot(app);
  root.render(<PortalContext.Provider value={portal}><KitProvider value={solveKit}><Live scope={scope} host={host} /></KitProvider></PortalContext.Provider>);
  const removeMenu = installWandMenu(scope);
  return () => {
    doc.removeEventListener('kami:skin-changed', onSkin); doc.removeEventListener('kami-runtime-ready', onSkin); doc.removeEventListener('solve:statusbar-prefs', onSkin);
    removeMenu(); detachKami?.(); root.unmount(); el.remove();
  };
}

/** Entries in the tavern's wand menu (bottom left). Each one asks the layer to open a surface. */
export type Surface = 'settings' | 'debug' | 'builder';
export const OPEN_EVENT = 'solve:open';
const MENU: [Surface, string, string][] = [['settings', 'fa-sliders', 'SOLVE 设置'], ['debug', 'fa-bug', 'SOLVE 调试'], ['builder', 'fa-pen-ruler', 'SOLVE 结构制作']];
function installWandMenu(scope: any): () => void {
  const doc: Document = scope.document;
  let box: HTMLElement | undefined, timer: any;
  const add = () => {
    const menu = doc.getElementById('extensionsMenu');
    if (!menu) return false;
    if (doc.getElementById('solve_wand_container')) return true;
    box = doc.createElement('div'); box.id = 'solve_wand_container'; box.className = 'extension_container';
    for (const [id, icon, label] of MENU) {
      const item = doc.createElement('div');
      item.className = 'list-group-item flex-container flexGap5 interactable'; item.tabIndex = 0; item.dataset.solveOpen = id;
      const i = doc.createElement('div'); i.className = `fa-fw fa-solid ${icon} extensionsMenuExtensionButton`;
      const span = doc.createElement('span'); span.textContent = label;
      item.append(i, span);
      const open = () => doc.dispatchEvent(new scope.CustomEvent(OPEN_EVENT, { detail: id }));
      item.addEventListener('click', open);
      item.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
      box.append(item);
    }
    menu.append(box);
    return true;
  };
  // The tavern renders the wand menu after extensions load; wait for it.
  if (!add()) { let tries = 0; timer = scope.setInterval(() => { if (add() || ++tries > 120) scope.clearInterval(timer); }, 500); }
  return () => { scope.clearInterval?.(timer); box?.remove(); };
}

let cachedOfficial: Definition | undefined;
function officialDef(): Definition { return (cachedOfficial ??= compileStructure(officialStructure)); }
async function readCardSnapshot(scope: any, ctx: any): Promise<CardSnapshot> {
  const char = ctx?.characters?.[String(ctx?.characterId)];
  const rawScripts = char?.data?.extensions?.tavern_helper?.scripts ?? char?.data?.extensions?.TavernHelper_scripts;
  const scripts = Array.isArray(rawScripts)
    ? rawScripts.map((x: any) => ({ name: String(x?.name ?? ''), content: String(x?.content ?? x?.value ?? '') }))
    : [];
  const entries: { comment: string; content: string }[] = [];
  const embedded = char?.data?.character_book?.entries;
  if (Array.isArray(embedded)) {
    for (const e of embedded) entries.push({ comment: String(e?.comment ?? e?.name ?? ''), content: String(e?.content ?? '') });
  }
  if (typeof char?.data?.extensions?.world === 'string' && char.data.extensions.world) {
    try {
      const wi = await readWorldInfoSelection(() => scope.SillyTavern.getContext(), { characterBook: true }, scope.fetch.bind(scope));
      for (const e of wi.entries) entries.push({ comment: String(e.comment ?? ''), content: String(e.content ?? '') });
    } catch { /* world book empty or unreachable */ }
  }
  const greeting = typeof char?.first_mes === 'string' ? char.first_mes : (typeof ctx?.chat?.[0]?.mes === 'string' ? ctx.chat[0].mes : '');
  const chatVariables = (ctx?.chatMetadata?.variables && typeof ctx.chatMetadata.variables === 'object' ? ctx.chatMetadata.variables : {}) as Record<string, unknown>;
  const messages = Array.isArray(ctx?.chat) ? ctx.chat.slice(0, 20).map((x: any) => typeof x?.mes === 'string' ? x.mes : '') : [];
  return { greeting, scripts, entries, chatVariables, messages };
}
function persistChatDisabled(ctx: any, disabled: boolean): void {
  if (!ctx?.chatMetadata || typeof ctx.chatMetadata !== 'object') return;
  if (disabled) ctx.chatMetadata.solve_disabled = true; else delete ctx.chatMetadata.solve_disabled;
  try { Promise.resolve(ctx.saveMetadata?.()).catch(() => undefined); } catch { /* ignore */ }
}

type GateUi = { mode: 'ask' | 'other' | 'own-notice' | 'off'; chatKey: string; card: string; avatar: string; detection?: Detection; chat?: ChatGateState };
const isUnboundPhase = (p?: string) => !p || p === 'idle' || p === 'unbound';

/** Re-renders on every engine change; the status bar shows only for a bound chat with a layout, the debug panel and builder open from the wand menu. */
function Live({ scope, host }: { scope: any; host: StatusBarHost }) {
  const K = useKit();
  const [, tick] = React.useReducer((n: number) => n + 1, 0);
  const sessions = host.sessions();
  const controller = sessions?.controller;
  React.useEffect(() => host.onSessions(tick), [host]);
  React.useEffect(() => controller?.subscribe(tick), [controller]);
  const bgm = host.bgm();
  React.useEffect(() => bgm?.subscribe(tick), [bgm]);
  const [debug, setDebug] = React.useState(false);
  const [builder, setBuilder] = React.useState(false);
  const [settingsAt, setSettingsAt] = React.useState(0);
  const [unboundSection, setUnboundSection] = React.useState<string | undefined>();
  const images = React.useMemo(() => new ImageService(scope), [scope]);
  React.useEffect(() => () => images.dispose(), [images]);

  const [prefs, setPrefs] = React.useState<LocalPrefs>(() => ({ revealSpoilers: false, ...read(scope, PREFS, {}) }));
  React.useEffect(() => {
    write(scope, PREFS, prefs);
    try { scope.document.dispatchEvent(new scope.CustomEvent('solve:statusbar-prefs')); } catch { /* old browser */ }
  }, [prefs]); // eslint-disable-line react-hooks/exhaustive-deps
  const [gatePrefs, setGatePrefsState] = React.useState<GatePrefs>(() => ({ ...GATE_DEFAULTS, ...read<Partial<GatePrefs>>(scope, GATE, {}) }));
  const setGatePrefs = React.useCallback((patch: Partial<GatePrefs>) => setGatePrefsState(p => { const next = { ...p, ...patch }; write(scope, GATE, next); return next; }), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [updatePrefs, setUpdatePrefsState] = React.useState<UpdatePrefs>(() => ({ ...UPDATE_DEFAULTS, ...read<Partial<UpdatePrefs>>(scope, UPDATE, {}) }));
  const setUpdatePrefs = React.useCallback((patch: Partial<UpdatePrefs>) => setUpdatePrefsState(p => { const next = { ...p, ...patch }; write(scope, UPDATE, next); return next; }), []); // eslint-disable-line react-hooks/exhaustive-deps

  let bar: { def: CompiledDefinition; state: LogicalState } | undefined;
  if (controller) {
    const def = controller.core.definition;
    const display = (def.display ?? {}) as { layout?: unknown[]; render?: unknown };
    let state: LogicalState | undefined;
    try { state = controller.getState(); } catch { state = undefined; }
    if (state && display.render !== false && Array.isArray(display.layout) && display.layout.length) bar = { def, state };
  }
  const hasBar = React.useRef(false); hasBar.current = !!bar;
  React.useEffect(() => {
    const doc: Document = scope.document;
    const onOpen = (e: Event) => {
      const what = (e as CustomEvent).detail as Surface;
      if (what === 'debug') setDebug(true);
      else if (what === 'builder') setBuilder(true);
      else if (what === 'settings') {
        if (hasBar.current) setSettingsAt(Date.now());
        else setUnboundSection('structure');
      }
    };
    doc.addEventListener(OPEN_EVENT, onOpen);
    let detachChat: (() => void) | undefined;
    try {
      const stCtx = scope.SillyTavern?.getContext?.(), ev = stCtx?.eventTypes?.CHAT_CHANGED;
      if (stCtx?.eventSource && ev) {
        const onChat = () => tick();
        stCtx.eventSource.on(ev, onChat);
        detachChat = () => stCtx.eventSource.removeListener?.(ev, onChat);
      }
    } catch { /* ignore */ }
    return () => { doc.removeEventListener(OPEN_EVENT, onOpen); detachChat?.(); };
  }, [scope]);

  // ── 聊天入口自动检测与兼容（无变量卡自动/提示启用官方结构，MVU/ERA 卡自动避让）──
  const [gateUi, setGateUi] = React.useState<GateUi | undefined>();
  const gateDoneForRef = React.useRef<string>('');
  const lastChatKeyRef = React.useRef<string>('');
  let status: any; try { status = sessions?.getStatus?.(); } catch { status = undefined; }
  let ctx: any; try { ctx = scope.SillyTavern?.getContext?.(); } catch { ctx = undefined; }
  const char = ctx?.characters?.[String(ctx?.characterId)];
  const avatar = typeof char?.avatar === 'string' ? char.avatar : '';
  const cardName = typeof char?.name === 'string' && char.name ? char.name : (avatar || '当前角色');
  const chatId = typeof ctx?.chatId === 'string' ? ctx.chatId : '';
  const isGroup = Boolean(ctx?.groupId);
  const chatKey = avatar && chatId && !isGroup ? `${chatId}\0${avatar}` : '';
  const phase = status?.phase as string | undefined;

  React.useEffect(() => {
    if (lastChatKeyRef.current !== chatKey) {
      lastChatKeyRef.current = chatKey;
      gateDoneForRef.current = '';
      setGateUi(undefined);
    }
    if (controller) {
      setGateUi(prev => prev && prev.mode !== 'own-notice' ? undefined : prev);
      return undefined;
    }
    if (!chatKey || !isUnboundPhase(phase)) {
      if (phase === 'error') { gateDoneForRef.current = ''; setGateUi(undefined); }
      return undefined;
    }
    if (ctx?.chatMetadata?.solve_disabled) {
      setGateUi(prev => prev?.chatKey === chatKey && (prev.mode === 'off' || prev.mode === 'other') ? prev : {
        mode: 'off', chatKey, card: cardName, avatar, chat: { on: false, reason: '已在这个聊天关闭 SOLVE' },
      });
      return undefined;
    }
    if (gateDoneForRef.current === chatKey) return undefined;
    let cancelled = false;
    const timer = scope.setTimeout(() => {
      void (async () => {
        try {
        if (cancelled) return;
        let liveCtx: any; try { liveCtx = scope.SillyTavern?.getContext?.(); } catch { liveCtx = undefined; }
        const liveSessions = host.sessions();
        if (cancelled || !liveCtx || liveSessions?.controller || !isUnboundPhase(liveSessions?.getStatus?.()?.phase)) return;
        const liveChar = liveCtx.characters?.[String(liveCtx.characterId)];
        const liveAvatar = typeof liveChar?.avatar === 'string' ? liveChar.avatar : '';
        const liveChatKey = liveAvatar && typeof liveCtx.chatId === 'string' && !liveCtx.groupId ? `${liveCtx.chatId}\0${liveAvatar}` : '';
        if (liveChatKey !== chatKey) return;
        if (liveCtx.chatMetadata?.solve_disabled) {
          setGateUi({ mode: 'off', chatKey, card: cardName, avatar, chat: { on: false, reason: '已在这个聊天关闭 SOLVE' } });
          return;
        }
        const snap = await readCardSnapshot(scope, liveCtx);
        if (cancelled || host.sessions()?.controller || !isUnboundPhase(host.sessions()?.getStatus?.()?.phase)) return;
        const detection = detectFrameworks(snap);
        gateDoneForRef.current = chatKey;
        const remembered = gatePrefs.remembered[avatar]?.choice;
        if (detection.framework === 'solve') {
          setGateUi({ mode: 'own-notice', chatKey, card: cardName, avatar, detection });
          return;
        }
        if (detection.framework === 'mvu' || detection.framework === 'era') {
          if (remembered === 'on') {
            persistChatDisabled(liveCtx, false);
            await host.gateRegister?.(officialDef(), [avatar]).catch(() => undefined);
            return;
          }
          persistChatDisabled(liveCtx, true);
          const chat: ChatGateState = { on: false, reason: `检测到 ${FRAMEWORK_NAME[detection.framework]} 变量，已自动避让`, framework: detection.framework };
          setGateUi({ mode: remembered === 'skip' || gatePrefs.whenOther === 'silent' ? 'off' : 'other', chatKey, card: cardName, avatar, detection, chat });
          return;
        }
        if (remembered === 'use' || remembered === 'on' || (!remembered && gatePrefs.whenNone === 'use')) {
          persistChatDisabled(liveCtx, false);
          await host.gateRegister?.(officialDef(), [avatar]).catch(() => undefined);
          return;
        }
        if (remembered === 'skip' || (!remembered && gatePrefs.whenNone === 'skip')) {
          setGateUi({ mode: 'off', chatKey, card: cardName, avatar, detection, chat: { on: false, reason: '未启用默认数据结构' } });
          return;
        }
        setGateUi({ mode: 'ask', chatKey, card: cardName, avatar, detection });
        } catch (err) { console.warn('[SOLVE gate]', err); }
      })();
    }, 350);
    return () => { cancelled = true; scope.clearTimeout(timer); };
  }, [controller, phase, chatKey, gatePrefs.whenNone, gatePrefs.whenOther]); // eslint-disable-line react-hooks/exhaustive-deps

  const enableDefaultForChat = async (remember?: boolean, choice: 'use' | 'on' = 'use') => {
    let liveCtx: any; try { liveCtx = scope.SillyTavern?.getContext?.(); } catch { liveCtx = undefined; }
    persistChatDisabled(liveCtx, false);
    if (remember && avatar) setGatePrefs({ remembered: { ...gatePrefs.remembered, [avatar]: { name: cardName, choice } } });
    gateDoneForRef.current = chatKey;
    setGateUi(undefined);
    setUnboundSection(undefined);
    if (avatar && host.gateRegister) await host.gateRegister(officialDef(), [avatar]).catch(() => undefined);
  };
  const disableForChat = async (remember?: boolean, framework?: Detection['framework']) => {
    let liveCtx: any; try { liveCtx = scope.SillyTavern?.getContext?.(); } catch { liveCtx = undefined; }
    persistChatDisabled(liveCtx, true);
    if (remember && avatar) setGatePrefs({ remembered: { ...gatePrefs.remembered, [avatar]: { name: cardName, choice: 'skip' } } });
    gateDoneForRef.current = chatKey;
    await host.gateUnregister?.().catch(() => undefined);
    setGateUi(chatKey ? {
      mode: 'off', chatKey, card: cardName, avatar,
      chat: { on: false, reason: framework && framework !== 'solve' ? `检测到 ${FRAMEWORK_NAME[framework]} 变量，已自动避让` : '已在这个聊天关闭 SOLVE', ...(framework ? { framework } : {}) },
    } : undefined);
  };

  const savedProfiles = (ctx?.extensionSettings?.connectionManager?.profiles ?? []) as { id: string; name: string; model?: string }[];
  const unboundSettings: SettingsHost = {
    setModule: async () => ({ ok: false, error: '当前聊天未启用 SOLVE' }),
    setSettings: async () => ({ ok: false, error: '当前聊天未启用 SOLVE' }),
    prefs, onPrefs: patch => setPrefs(p => ({ ...p, ...patch })),
    ...(scope.KamiRuntimeNext?.hub ? { kami: true } : {}),
    openDebug: () => { setUnboundSection(undefined); setDebug(true); },
    openBuilder: () => { setUnboundSection(undefined); setBuilder(true); },
    update: {
      prefs: updatePrefs, onPrefs: setUpdatePrefs, cardMode: 'in-band',
      ...(savedProfiles.length ? { profiles: savedProfiles.map(x => ({ id: x.id, name: x.name, ...(x.model ? { detail: x.model } : {}) })) } : {}),
    },
    structure: {
      prefs: gatePrefs, onPrefs: setGatePrefs,
      choices: [{ id: 'official', label: '官方数据结构', detail: 'SOLVE 自带' }],
      ...(chatKey ? {
        chat: gateUi?.chat ?? { on: false, reason: status?.reason || '当前聊天尚未启用 SOLVE' },
        ...(avatar && host.gateRegister ? { setChat: (on: boolean) => { void (on ? enableDefaultForChat(false, gateUi?.chat?.framework ? 'on' : 'use') : disableForChat(false, gateUi?.chat?.framework)); } } : {}),
      } : {}),
    },
    ...(unboundSection ? { section: unboundSection } : {}),
  };

  const debugHost = React.useMemo<DebugHost>(() => ({
    version: `SOLVE ${VERSION}`,
    ...(host.source ? { source: host.source } : {}),
    ...(host.injection ? { injection: host.injection } : {}),
    sessions: {
      get controller() { return host.sessions()?.controller as DebugHost['sessions']['controller']; },
      subscribe: (listener: () => void) => host.onSessions(listener),
      getStatus: () => host.sessions()?.getStatus?.() ?? { phase: 'idle', reason: 'SOLVE 尚未加载' },
      inspectArchive: (commitId?: string) => { const s = host.sessions(); if (!s?.inspectArchive) throw new Error('SOLVE 尚未加载'); return s.inspectArchive(commitId); },
    },
  }), [host]);
  const character = typeof char?.name === 'string' ? char.name : undefined;
  const builderHost: BuilderHost = {
    start: officialStructure, published: officialStructure, official: officialStructure,
    ...(character ? { character } : {}),
    sample: () => { try { return host.sessions()?.controller?.getState(); } catch { return undefined; } },
  };
  return (
    <>
      {/* Separate stacking contexts: the builder above the debug panel above the status bar. */}
      <div style={{ position: 'relative', zIndex: 1 }}>{controller && bar
        ? <Bound key={bar.def.fingerprint} scope={scope} controller={controller} def={bar.def} state={bar.state} {...(bgm ? { bgm } : {})} images={images}
          extras={{
            openDebug: () => setDebug(true), openBuilder: () => setBuilder(true), ...(settingsAt ? { openSettings: settingsAt } : {}),
            structure: {
              prefs: gatePrefs, onPrefs: setGatePrefs,
              ...(host.gateUnregister ? { setChat: (on: boolean) => { if (!on) void disableForChat(false); } } : {}),
            },
          }} />
        : null}</div>
      {!controller && gateUi?.mode === 'ask' ? (
        <AskDefaultDialog card={gateUi.card} structure={{ id: 'official', label: '官方数据结构', detail: 'SOLVE 自带' }}
          onUse={remember => void enableDefaultForChat(remember, 'use')}
          onSkip={remember => void disableForChat(remember)}
          onChange={() => { setGateUi(undefined); setUnboundSection('structure'); }} />
      ) : null}
      {!controller && gateUi?.mode === 'other' && gateUi.detection ? (
        <OtherFrameworkDialog card={gateUi.card} detection={gateUi.detection}
          onClose={remember => void disableForChat(remember, gateUi.detection?.framework)}
          onEnable={remember => void enableDefaultForChat(remember, 'on')} />
      ) : null}
      {gateUi?.mode === 'own-notice' && gateUi.detection ? (
        <OwnStructureNotice card={gateUi.card} detection={gateUi.detection} onClose={() => setGateUi(undefined)} />
      ) : null}
      {!controller && gateUi?.mode === 'off' && gateUi.chat ? (
        <OffLauncher chat={gateUi.chat} onEnable={() => void enableDefaultForChat(false, gateUi.chat?.framework ? 'on' : 'use')}
          onSettings={() => setUnboundSection('structure')} />
      ) : null}
      {!controller && unboundSection ? (
        <div style={{ position: 'relative', zIndex: 1 }}>
          <K.Panel title="SOLVE 设置" onClose={() => setUnboundSection(undefined)} closeLabel="关闭" defaultSize={{ w: 680, h: 520 }}>
            <SettingsBody host={unboundSettings} onBack={() => setUnboundSection(undefined)} backLabel="‹ 关闭" />
          </K.Panel>
        </div>
      ) : null}
      <div style={{ position: 'relative', zIndex: 2 }}>{debug ? <DebugPanel host={debugHost} onClose={() => setDebug(false)} /> : null}</div>
      <div style={{ position: 'relative', zIndex: 3 }}>{builder ? <StructureBuilder host={builderHost} onClose={() => setBuilder(false)} /> : null}</div>
    </>
  );
}

/** Opening view (previews) and the debug-panel entry. */
export interface StatusBarExtras { initial?: { mode?: Mode; tab?: string; settings?: boolean; section?: string }; openDebug?: () => void; openBuilder?: () => void; openSettings?: number; update?: Partial<UpdateHost>; structure?: Partial<StructureHost> }
/** The status bar for one bound controller (the tavern host and the design preview both render this). */
export function Bound({ scope, controller, def, state, bgm, images, extras = {} }: { scope: any; controller: ControllerLike; def: CompiledDefinition; state: LogicalState; bgm?: BgmLike; images?: ImageService; extras?: StatusBarExtras }) {
  let status: { ready: boolean; busy: boolean; reason: string; pendingCount: number; generating?: boolean; mode?: 'in-band' | 'out-of-band' };
  try { status = controller.getStatus(); } catch { status = { ready: false, busy: false, reason: '聊天已切换', pendingCount: 0 }; }
  const [prefs, setPrefs] = React.useState<LocalPrefs>(() => ({ revealSpoilers: false, ...read(scope, PREFS, {}) }));
  React.useEffect(() => {
    write(scope, PREFS, prefs);
    try { scope.document.dispatchEvent(new scope.CustomEvent('solve:statusbar-prefs')); } catch { /* old browser */ }
  }, [prefs]); // eslint-disable-line react-hooks/exhaustive-deps
  // ── 生图: generated pictures are shown over the entities' `image` / `thumb`; they are not engine state ──
  const fields = React.useMemo(() => imageFields({ def } as StatusModel), [def]);
  const gen = images && fields.length ? images : undefined;
  const [imgPrefs, setImgPrefs] = React.useState<ImagePrefs>(() => ({ ...IMAGE_DEFAULTS, ...read<Partial<ImagePrefs>>(scope, IMAGE_PREFS, {}) }));
  React.useEffect(() => { write(scope, IMAGE_PREFS, imgPrefs); }, [imgPrefs]); // eslint-disable-line react-hooks/exhaustive-deps
  const [imgRev, imgTick] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => gen?.subscribe(imgTick), [gen]);
  React.useEffect(() => {
    // Plugins finish loading at their own pace (the built-in one ~15 s after the page): watch their readiness.
    if (!gen) return;
    let sig = '';
    const check = () => { const s = JSON.stringify(gen.plugins().map(p => [p.installed, p.ready])); if (s !== sig) { sig = s; imgTick(); } };
    const timer = scope.setInterval(check, 3000);
    return () => scope.clearInterval(timer);
  }, [gen]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = React.useMemo(() => gen ? overlayImages(def, state, gen) : state, [def, state, gen, imgRev]); // eslint-disable-line react-hooks/exhaustive-deps
  React.useEffect(() => {
    // 自动生成: entities whose prompt has no picture yet (authored art stays as it is).
    if (!gen || imgPrefs.mode !== 'auto' || !status.ready || status.generating || !gen.pick(imgPrefs)) return;
    const m = new StatusModel(def, state);
    for (const f of fields) for (const parts of expand(state.data, f.owner.split('.'))) {
      if (!imageSpec(m, parts)) continue;
      const v = m.value(parts), prompt = typeof v?.imagePrompt === 'string' ? v.imagePrompt.trim() : '', key = parts.join('.');
      if (!prompt || v.image || v.thumb || gen.job(key) || gen.record(key)?.versions.some(x => x.prompt === prompt)) continue;
      gen.generate(key, prompt, f.shape, imgPrefs);
    }
  }, [state, imgPrefs, status.ready, status.generating]); // eslint-disable-line react-hooks/exhaustive-deps
  const model = React.useMemo(() => new StatusModel(def, shown, { revealSpoilers: prefs.revealSpoilers }), [def, shown, prefs.revealSpoilers]);
  const picked = gen?.pick(imgPrefs);
  const genView: ImageGenView | undefined = gen ? {
    mode: imgPrefs.mode,
    plugin: picked ? { label: PLUGIN_LABELS[picked] } : { missing: imgPrefs.plugin === 'auto' ? '没有检测到可用的生图插件，请在「设置 → 生图」里查看' : `「${PLUGIN_LABELS[imgPrefs.plugin]}」没有安装或还没加载完` },
    record: key => gen.record(key), job: key => gen.job(key),
    generate: (key, prompt, shape) => gen.generate(key, prompt, shape, imgPrefs),
    cancel: key => gen.cancel(key), dismiss: key => gen.dismiss(key), select: (key, i) => void gen.select(key, i),
  } : undefined;
  const locked = !status.ready ? (status.reason || 'SOLVE 状态尚未就绪') : status.generating ? '模型正在回复，回复完成后再操作'
    : status.pendingCount ? '有待保存的操作，请先在调试面板处理' : undefined;
  // What the next turn will tell the model: the narrations of the player's actions on the current reply.
  let pending: string[] = [];
  try {
    pending = (controller.runtime?.getCommit()?.actions ?? []).filter(a => a.source === 'user')
      .map(a => a.authorInputs?.narrate).filter((n): n is string => typeof n === 'string' && !!n.trim());
  } catch { pending = []; }
  const guard = async (task: () => Promise<unknown>): Promise<{ ok: true } | { ok: false; error: string }> => {
    try { await task(); return { ok: true }; } catch (error) { return { ok: false, error: message(error) }; }
  };
  const interact: Interact = {
    async run({ ops, narrate }) {
      if (locked) return { ok: false, error: locked };
      const batch: Batch = ops.length ? [{ $group: ops }] as unknown as Batch : [] as unknown as Batch;
      const authorInputs = narrate ? { narrate } : undefined;
      // Dry run first: a rejected action never reaches the chat.
      try {
        const trial = await controller.preview(batch, authorInputs);
        const errors = trial.feedback.filter(f => f.level === 'L3');
        if (errors.length) return { ok: false, error: errors.map(f => f.message).join('；') };
      } catch (error) { return { ok: false, error: message(error) }; }
      return guard(() => controller.submit(batch, authorInputs ? { authorInputs } : {}));
    },
    async undo() { try { await controller.undoUser(); return true; } catch { return false; } },
    ...(locked ? { locked } : {}),
    pending,
  };
  // Who writes the operations (this browser). Read by the settings page; the controller does not use it yet.
  const [updatePrefs, setUpdatePrefs] = React.useState<UpdatePrefs>(() => ({ ...UPDATE_DEFAULTS, ...read<Partial<UpdatePrefs>>(scope, UPDATE, {}) }));
  React.useEffect(() => { write(scope, UPDATE, updatePrefs); }, [updatePrefs]); // eslint-disable-line react-hooks/exhaustive-deps
  // Macros the card already writes (auto injection skips them); rechecked when the card changes.
  const [cardMacros, setCardMacros] = React.useState<InjectKey[] | undefined>();
  React.useEffect(() => { let live = true; void detectCardMacros(scope).then(m => { if (live) setCardMacros(m); }); return () => { live = false; }; }, [def.fingerprint]); // eslint-disable-line react-hooks/exhaustive-deps
  let ctx: any; try { ctx = scope.SillyTavern?.getContext?.(); } catch { ctx = undefined; }
  const savedProfiles = (ctx?.extensionSettings?.connectionManager?.profiles ?? []) as { id: string; name: string; model?: string }[];
  const update: UpdateHost = {
    prefs: updatePrefs, onPrefs: patch => setUpdatePrefs(p => ({ ...p, ...patch })),
    cardMode: (status as { mode?: 'in-band' | 'out-of-band' }).mode ?? 'in-band',
    ...(savedProfiles.length ? { profiles: savedProfiles.map(x => ({ id: x.id, name: x.name, ...(x.model ? { detail: x.model } : {}) })) } : {}),
    ...((controller as { getContextPreview?: () => { operatorPrompt?: string } }).getContextPreview ? { prompt: () => (controller as any).getContextPreview().operatorPrompt ?? '' } : {}),
    ...((controller as { runtime?: unknown }).runtime ? { injectTexts: () => { try { return injectTexts(controller as never, updatePrefs.inject?.format ?? 'toon'); } catch { return {}; } } } : {}),
    ...(cardMacros ? { cardMacros } : {}),
    ...extras.update,
  };
  // Default structure and the chat-entry checks (this browser). Read by the settings page; chat entry does not use it yet.
  const [gatePrefs, setGatePrefs] = React.useState<GatePrefs>(() => ({ ...GATE_DEFAULTS, ...read<Partial<GatePrefs>>(scope, GATE, {}) }));
  React.useEffect(() => { write(scope, GATE, gatePrefs); }, [gatePrefs]); // eslint-disable-line react-hooks/exhaustive-deps
  const structure: StructureHost = {
    prefs: gatePrefs, onPrefs: patch => setGatePrefs(p => ({ ...p, ...patch })),
    choices: [{ id: 'official', label: '官方数据结构', detail: 'SOLVE 自带' }],
    chat: { on: true, reason: `正在使用「${(def as { label?: string }).label ?? def.id}」${def.version ? ' ' + def.version : ''}` },
    ...extras.structure,
  };
  const bgmStatus = bgm?.status();
  const settings: SettingsHost = {
    setModule: (name, on) => locked ? Promise.resolve({ ok: false, error: locked }) : guard(() => controller.setModule(name, on)),
    setSettings: patch => locked ? Promise.resolve({ ok: false, error: locked }) : guard(() => controller.setSettings(patch)),
    prefs, onPrefs: patch => setPrefs(p => ({ ...p, ...patch })),
    ...(scope.KamiRuntimeNext?.hub ? { kami: true } : {}),
    ...(bgm ? { tracks: { list: bgmStatus!.library.player, add: t => bgm.addTracks([{ ...t, id: 'mine_' + Date.now().toString(36) }]), remove: id => bgm.removeTrack(id) } } : {}),
    ...(locked ? { locked } : {}),
    ...(extras.openDebug ? { openDebug: extras.openDebug } : {}),
    ...(extras.openBuilder ? { openBuilder: extras.openBuilder } : {}),
    update,
    structure,
    ...(gen ? { images: {
      prefs: imgPrefs, onPrefs: patch => setImgPrefs(p => ({ ...p, ...patch } as ImagePrefs)),
      plugins: gen.plugins(), ...(picked ? { active: PLUGIN_LABELS[picked] } : {}), usage: gen.usage(),
      prune: () => gen.prune(new Set(fields.flatMap(f => expand(state.data, f.owner.split('.')).map(p => p.join('.'))))),
    } } : {}),
    ...(extras.initial?.section ? { section: extras.initial.section } : {}),
  };
  const bgmView: BgmView | undefined = bgm && bgmStatus && bgmStatus.selection ? (() => {
    const sel = bgmStatus.selection as any, places = (state.data as any)?.places ?? {};
    const placeName = (id?: string) => (id && (places[id]?.name as string)) || id || '';
    const source = sel.source === 'place' ? `当前地点「${placeName(sel.place)}」的配乐` : sel.source === 'region' ? `沿用区域「${placeName(sel.place)}」的配乐`
      : sel.source === 'mood' ? `按场景情绪「${sel.mood}」选曲` : '没有可用的曲目';
    const title = sel.track?.title ?? (sel.url ? safeDecode(String(sel.url).split('/').pop() ?? '') : '');
    return { title, source: bgmStatus.blocked ? source + '（点一下页面即可开始播放）' : source, playing: bgmStatus.playing, enabled: bgmStatus.enabled, volume: bgmStatus.volume,
      onToggle: v => bgm.setEnabled(v), onVolume: v => bgm.setVolume(v) };
  })() : undefined;
  // Launcher place, last tab and folded/open state, per device class.
  const key = 'solve.statusbar.launcher.v1.' + (scope.innerWidth > 1000 ? 'desktop' : 'mobile');
  const [saved] = React.useState(() => ({ ...read<{ pos?: { x: number; y: number }; tab?: string; mode?: Mode }>(scope, key, {}), ...extras.initial }));
  const remember = (patch: object) => write(scope, key, { ...read(scope, key, {}), ...patch });
  return (
    <ImageGenContext.Provider value={genView}><StatusBar model={model} interact={interact} settings={settings} {...(bgmView ? { bgm: bgmView } : {})}
      defaultMode={saved.mode ?? 'bar'} {...(saved.settings ? { defaultSettings: true } : {})} onModeChange={mode => { if (mode !== 'panel') remember({ mode }); }}
      {...(extras.openSettings ? { openSettings: extras.openSettings } : {})}
      {...(saved.tab ? { defaultTab: saved.tab } : {})} onTabChange={tab => remember({ tab })}
      {...(saved.pos ? { position: saved.pos } : {})} onPositionChange={pos => remember({ pos })} /></ImageGenContext.Provider>
  );
}

/** Concrete paths matching a pattern (`characters.*` → each character). */
function expand(data: unknown, pattern: string[], at: string[] = []): string[][] {
  if (!pattern.length) return data && typeof data === 'object' ? [at] : [];
  if (!data || typeof data !== 'object') return [];
  const [head, ...rest] = pattern;
  const keys = head === '*' ? Object.keys(data) : [head!];
  return keys.flatMap(k => expand((data as Record<string, unknown>)[k], rest, [...at, k]));
}
/** The state as the status bar shows it: each entity with a generated picture wears it as `image` / `thumb`. */
function overlayImages(def: CompiledDefinition, state: LogicalState, images: ImageService): LogicalState {
  const records = images.records();
  let data = state.data as Record<string, unknown>;
  for (const [key, r] of Object.entries(records)) {
    const v = r.versions[r.current];
    const parts = key.split('.');
    if (!v || dormant(def, state, [...parts, 'imagePrompt'])) continue;
    const next = setIn(data, parts, { image: v.url, thumb: v.url });
    if (next) data = next;
  }
  return data === state.data ? state : { ...state, data } as LogicalState;
}
function setIn(data: Record<string, unknown>, parts: string[], patch: Record<string, unknown>): Record<string, unknown> | undefined {
  const [head, ...rest] = parts;
  const child = data[head!];
  if (!child || typeof child !== 'object' || Array.isArray(child)) return undefined;
  const next = rest.length ? setIn(child as Record<string, unknown>, rest, patch) : { ...(child as object), ...patch };
  return next ? { ...data, [head!]: next } : undefined;
}
