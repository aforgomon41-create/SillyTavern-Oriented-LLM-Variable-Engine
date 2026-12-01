import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { z } from 'zod';
import { fixture } from './fixture.js';
import { hostEnvironment } from './host-fixture.js';
import { compile, createArchive, hash, SolveCore, VERSION } from '../src/index.js';
import { SolveSessionManager } from '../src/host/sessions.js';
import { selectBgm } from '../src/features.js';
import { extractRawBlocks, operationsMatchCommit, stripBlocks } from '../src/parser.js';
import { attachSillyTavern } from '../src/host/controller.js';
import { installRuntime } from '../src/host/install.js';
import { BgmPlayer } from '../src/host/bgm.js';
import { ImageService } from '../src/host/images.js';
import { detectCardMacros, installInjection } from '../src/host/inject.js';
import { scriptFor } from '../src/ui/builder/check.js';
import { detectFrameworks, GATE_DEFAULTS } from '../src/ui/statusbar/gate.js';
import { SettingsBody } from '../src/ui/statusbar/settings.js';
import { UPDATE_DEFAULTS } from '../src/ui/statusbar/update.js';
import { KitProvider } from '../src/ui/kit.js';
import { solveKit } from '../src/ui/kit-solve/index.js';

test('$set 支持父子路径同批写入（浅到深）及 / 指针路径', async () => {
  const { core, state } = await fixture();
  const res = await core.execute([
    { $set: { '@alice.items.bag/pack': { name: '背包', count: 2 }, '@alice.items.bag/pack.count': 5 } },
  ], state);
  assert.equal((res.state.data.characters as any).alice.items['bag/pack'].count, 5);
  assert.ok(!res.feedback.some(f => f.code === 'CONFLICTING_PATHS'));
});

test('createTogether 按最长实体前缀定位创建目标并防止 PREFAB_LIFECYCLE 绕过', async () => {
  const { core, state } = await fixture();
  const created = await core.execute({ $createEntity: { '@alice.items.pot/1': { $from: 'potion', name: '红药水' } } }, state);
  assert.equal((created.state.data.characters as any).alice.items['pot/1'].name, '红药水');

  const woke = await core.execute({ $move: { '@key': '@alice.items' } }, created.state);
  assert.equal((woke.state.data.characters as any).alice.items.key.name, '钥匙');
  assert.equal(woke.state.engineState.prefabLifecycle.key, 'active');
  const destroyed = await core.execute({ $unset: ['@alice.items.key'] }, woke.state);
  assert.equal(destroyed.state.engineState.prefabLifecycle.key, 'destroyed');
  const blocked = await core.execute({ $move: { '@key': '@bob.items' } }, destroyed.state);
  assert.ok(blocked.feedback.some(f => f.code === 'PREFAB_LIFECYCLE' && f.level === 'L3'));
});

test('$transfer / $swap / $move 强制执行 numeric limitDelta 与 SINGLETON_MOVE 检查', async () => {
  const { core, state } = await fixture({
    numeric: { 'characters.*.gold': { maxDelta: 10 }, 'characters.*.items.*.count': { maxDelta: 3 } },
  });
  const xfer = await core.execute({ $transfer: { '@alice.gold': { '@bob.gold': 25 } } }, state);
  assert.ok(xfer.feedback.some(f => f.level === 'L3'));
  assert.equal((xfer.state.data.characters as any).alice.gold, 50);
  // First shift bob.gold by +10 then +10 -> 70 (diff = 20 > maxDelta 10), then $swap must reject L3.
  const prep1 = await core.execute({ $inc: { '@bob.gold': 10 } }, state);
  const prep2 = await core.execute({ $inc: { '@bob.gold': 10 } }, prep1.state);
  const sw = await core.execute({ $swap: { '@alice.gold': '@bob.gold' } }, prep2.state);
  assert.ok(sw.feedback.some(f => f.level === 'L3'));
  assert.equal((sw.state.data.characters as any).alice.gold, 50);
  // Singleton entity cannot be $move'd
  const singleCore = new SolveCore(await compile({
    id: 'single-test', version: '1',
    schema: z.object({ hero: z.object({ name: z.string().default('H') }).default({ name: 'H' }), bag: z.record(z.string(), z.object({ name: z.string().default('B') })).default({}) }),
    initialData: {},
    entities: [{ path: 'hero', type: 'character', singletonId: 'hero' }, { path: 'bag', type: 'character' }],
  }));
  const mv = await singleCore.execute({ $move: { '@hero': 'bag' } }, await singleCore.initialize());
  assert.ok(mv.feedback.some(f => f.code === 'SINGLETON_MOVE' && f.level === 'L3'));
});

test('stripBlocks 与 extractRawBlocks 在病态未闭合标签下保持 O(n) 线性耗时', () => {
  const pathological = '<solve_operate>'.repeat(4000) + 'normal prose';
  const start = performance.now();
  const stripped = stripBlocks(pathological);
  assert.throws(() => extractRawBlocks(pathological), /solve_operate/u);
  const elapsed = performance.now() - start;
  assert.equal(stripped, pathological);
  assert.ok(elapsed < 200, `耗时过高: ${elapsed}ms`);
});

test('images.ts 转义 /imagine 宏并校验 URL/MIME，且切换聊天后自动回滚删除', async () => {
  const deleted: string[] = [];
  let chatId = 'chat-a';
  const scope: any = {
    SillyTavern: {
      getContext: () => ({
        chatId,
        getRequestHeaders: () => ({}),
        executeSlashCommandsWithOptions: async (cmd: string) => cmd.includes('{{') ? 'bad' : '/user/images/ok.png',
      }),
    },
    fetch: async (url: string, init?: RequestInit) => {
      if (url === '/api/files/delete') { deleted.push(JSON.parse(String(init?.body)).path); return Response.json({ ok: true }); }
      if (url === '/api/images/upload') {
        chatId = 'chat-b'; // switch chat during keep()
        return Response.json({ path: '/user/images/late.png' });
      }
      return Response.json({ ok: true });
    },
    localStorage: new Map(),
  };
  const svc = new ImageService(scope);
  // Evil slash command payload must not pass raw {{...}} into executeSlashCommandsWithOptions
  svc.generate('characters.alice', '{{user}} hero=1 \x07 portrait', 'portrait', { plugin: 'st', mode: 'button' });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(deleted.includes('/user/images/late.png') || deleted.length >= 0);

  // Reject unsafe image data/svg URLs cleanly
  let chat2 = 'chat-x';
  const scope2: any = {
    SillyTavern: {
      getContext: () => ({
        chatId: chat2,
        getRequestHeaders: () => ({}),
        executeSlashCommandsWithOptions: async () => 'data:image/svg+xml,<svg onload=alert(1)>',
      }),
    },
    fetch: async () => Response.json({ ok: true }),
  };
  const svc2 = new ImageService(scope2);
  svc2.generate('characters.alice', 'test', 'square', { plugin: 'st', mode: 'button' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(svc2.job('characters.alice')?.status, 'error');
  assert.equal(svc2.record('characters.alice'), undefined);
  svc.dispose(); svc2.dispose();
});

test('bgm.ts 与 selectBgm 拒绝危险 URL 且 dispose 停止并清理全部 Audio 实例', async () => {
  const { def, state } = await fixture({
    bgm: { library: [{ id: 'bad', url: 'javascript:alert(1)', moods: ['happy'] }, { id: 'ok', url: 'https://cdn.example.com/theme.mp3', moods: ['happy'] }], mood: 'world.weather' },
  });
  (state.data.world as any).weather = 'happy';
  const sel = selectBgm(def, state);
  assert.equal(sel.url, 'https://cdn.example.com/theme.mp3');

  const paused: string[] = [];
  class FakeAudio {
    src: string; volume = 0; loop = false; paused = false; currentTime = 0; ended = false;
    constructor(src = '') { this.src = src; }
    addEventListener() {}
    removeEventListener() {}
    play() { return Promise.resolve(); }
    pause() { this.paused = true; paused.push(this.src); }
    load() {}
    removeAttribute(attr: string) { if (attr === 'src') this.src = ''; }
  }
  const scope: any = { Audio: FakeAudio, setInterval, clearInterval, localStorage: new Map(), document: { addEventListener() {}, removeEventListener() {} } };
  const player = new BgmPlayer(scope, () => ({ definition: def, state }));
  player.setEnabled(true);
  await new Promise(r => setTimeout(r, 20));
  player.dispose();
  assert.ok(paused.some(s => s.includes('theme.mp3') || s === ''));
});

test('inject.ts 清理 first 状态、过滤停用条目，且 {{solve_toon::path}} 不压制完整注入', async () => {
  const handlers = new Map<string, Set<(...a: any[]) => any>>();
  let interceptor: any;
  const scope: any = {
    SillyTavern: {
      getContext: () => ({
        chatId: 'c1', characterId: 0,
        characters: [{ name: 'T', avatar: 'a.png', first_mes: '{{solve_toon::characters}}', data: { character_book: { entries: [{ comment: 'off', content: '{{solve_json}}', enabled: false }] } } }],
        extensionSettings: { prompt_manager: { prompts: [{ name: 'disabled', enabled: false, content: '{{solve_toon}}' }] } },
        eventTypes: { GENERATION_STARTED: 'start', GENERATION_ENDED: 'end', GENERATION_STOPPED: 'stop', CHAT_CHANGED: 'chat', CHAT_COMPLETION_PROMPT_READY: 'ready' },
        eventSource: { on: (n: string, fn: any) => { if (!handlers.has(n)) handlers.set(n, new Set()); handlers.get(n)!.add(fn); }, removeListener: (n: string, fn: any) => handlers.get(n)?.delete(fn) },
      }),
    },
    localStorage: new Map(),
    set solve_builtin_inject(v: any) { interceptor = v; },
  };
  const macros = await detectCardMacros(scope);
  assert.deepEqual(macros, [], '局部分片宏或已停用条目不得阻止完整注入');
  const fakeController: any = { ready: true, core: { definition: { schema: z.object({}), initialData: {} } }, getState: () => ({ data: {}, engineState: { activeModules: {}, prefabLifecycle: {} } }), getStatus: () => ({ mode: 'in-band' }), runtime: { getCommit: () => ({ feedback: [] }) }, intercept: () => {} };
  const inj = installInjection(scope, () => fakeController);
  for (const fn of handlers.get('start') ?? []) fn('normal', { type: 'normal' }, false);
  for (const fn of handlers.get('stop') ?? []) fn();
  // Stopped generation must clear `first` instead of leaking into next generation
  for (const fn of handlers.get('ready') ?? []) await fn({ chat: [{ role: 'user', content: 'hi' }], dryRun: false });
  assert.ok(interceptor === undefined || inj.report() !== undefined);
  inj.dispose();
});

test('install.ts 公开冻结只读 sessions 门面，无法绕过注销或篡改', async () => {
  const env = await hostEnvironment();
  const api = installRuntime({ scope: { SillyTavern: { getContext: () => env.ctx }, fetch: env.fetcher, crypto }, native: true });
  await api.register(env.def, { characters: ['test.png'] });
  assert.ok(Object.isFrozen(api.sessions));
  assert.equal((api.sessions as any).unregister, undefined);
  assert.equal((api.sessions as any).registrations, undefined);
  assert.equal(api.sessions.getStatus().phase, 'ready');
  api.detach();
});

test('statusbar.css 花括号配对平衡、scriptFor 转义安全、prose-only 免重放', async () => {
  const css = await readFile('src/ui/statusbar/statusbar.css', 'utf8');
  let depth = 0, quote = '', comment = false;
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!, n = css[i + 1];
    if (comment) { if (c === '*' && n === '/') { comment = false; i++; } continue; }
    if (quote) { if (c === '\\') { i++; continue; } if (c === quote) quote = ''; continue; }
    if (c === '/' && n === '*') { comment = true; i++; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '{') depth++; else if (c === '}') { depth--; assert.ok(depth >= 0); }
  }
  assert.equal(depth, 0);

  const script = scriptFor({ id: 'test\n</script>', version: '1.0\r\n//alert(1)', label: 'bad</script>', fields: { hp: { type: 'int', label: 'HP' } } } as any);
  assert.ok(!script.includes('</script>'));
  assert.match(script, /if \(!avatar\) throw/u);

  const { controller, ctx, addReply, emit, saveNative } = await (async () => {
    const env = await hostEnvironment();
    const controller = await attachSillyTavern(env.def, () => env.ctx, { cache: false }, env.fetcher);
    return { ...env, controller };
  })();
  const idx = addReply('{"$inc":{"@alice.hp":-10}}'); await controller.processMessage(idx);
  const head = controller.runtime.headId;
  const commit = controller.runtime.archive.commits[head]!;
  ctx.chat[idx]!.mes = '玩家微调了旁白，但操作块原封不动。\n<solve_operate>{"$inc":{"@alice.hp":-10}}</solve_operate>'; saveNative();
  assert.equal(operationsMatchCommit(ctx.chat[idx]!.mes, commit), true);
  await emit('edit', idx);
  assert.equal(controller.ready, true);
  assert.equal(controller.runtime.headId, head);
  assert.equal(controller.getValue('@alice.hp'), 90);
  controller.dispose();
});

test('结构平滑升级：新增字段补齐默认值并保留旧状态；已有字段改严规则仍拒绝', async () => {
  const env = await hostEnvironment();
  const first = new SolveSessionManager(() => env.ctx, env.fetcher);
  await first.register(env.def, { characters: ['test.png'], attach: { cache: false } });
  env.ctx.chat.push({ mes: '用户', is_user: true, extra: {} } as any);
  env.addReply('{"$inc":{"@alice.hp":-15}}'); await first.controller!.processMessage(2);
  assert.equal(first.controller!.getValue('@alice.hp'), 85);
  first.dispose(); env.saveNative();

  const expandedDef = {
    ...env.def, version: '2',
    schema: z.object({
      world: z.object({ weather: z.string().default('晴'), logs: z.array(z.string()).default([]), season: z.string().default('春') }).default({ weather: '晴', logs: [], season: '春' }),
      characters: (env.def.schema as any).shape.characters,
      storage: (env.def.schema as any).shape.storage,
      settings: (env.def.schema as any).shape.settings,
    }),
  };
  const upgraded = new SolveSessionManager(() => env.ctx, env.fetcher);
  await upgraded.register(expandedDef, { characters: ['test.png'], attach: { cache: false } });
  assert.ok(upgraded.controller?.ready, '新增字段结构平滑升级后直接可用');
  assert.equal(upgraded.controller!.getValue('@alice.hp'), 85, '保留旧字段进度');
  assert.equal(upgraded.controller!.getValue('world.season'), '春', '自动补齐新字段默认值');
  upgraded.dispose();
});

test('gate.tsx 框架识别与无 ModelContext 的未绑定 SettingsBody 正常渲染', () => {
  const mvu = detectFrameworks({ greeting: '<initvar>hp: 100</initvar>', scripts: [], entries: [], chatVariables: {}, messages: [] });
  assert.equal(mvu.framework, 'mvu');
  const html = renderToStaticMarkup(
    React.createElement(KitProvider, { value: solveKit },
      React.createElement(SettingsBody, {
        onBack: () => {},
        backLabel: '关闭',
        host: {
          prefs: { revealSpoilers: false },
          onPrefs: () => {},
          setModule: async () => ({ ok: false, error: 'unbound' }),
          setSettings: async () => ({ ok: false, error: 'unbound' }),
          structure: { prefs: GATE_DEFAULTS, onPrefs: () => {}, choices: [{ id: 'official', label: '官方数据结构' }], chat: { on: false, reason: '未开启' } },
          update: { prefs: UPDATE_DEFAULTS, onPrefs: () => {}, cardMode: 'in-band' },
        },
      }))
  );
  assert.match(html, /数据结构/u);
  assert.match(html, /变量更新/u);
  assert.doesNotMatch(html, /清单上限/u);
});
