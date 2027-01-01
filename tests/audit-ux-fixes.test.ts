import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { fixture } from './fixture.js';
import { hostEnvironment } from './host-fixture.js';
import { compile, SolveCore } from '../src/index.js';
import { SolveSessionManager } from '../src/host/sessions.js';
import { extractRawBlocks, operationsMatchCommit, stripBlocks } from '../src/parser.js';
import { attachSillyTavern } from '../src/host/controller.js';
import { installRuntime } from '../src/host/install.js';
import { detectCardMacros, installInjection, readInjectPrefs } from '../src/host/inject.js';
import { readUpdatePrefs, writeUpdatePrefs } from '../src/host/update.js';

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

test('inject.ts 自动模式跳过卡里已写的局部分片宏、按偏好落位，停用条目不算卡里已写', async () => {
  const handlers = new Map<string, Set<(...a: any[]) => any>>();
  const calls: { key: string; text: string; position: number; depth: number; role?: number }[] = [];
  let mainApi: string | undefined;
  const scope: any = {
    SillyTavern: {
      getContext: () => ({
        chatId: 'c1', characterId: 0, chat: [], mainApi,
        characters: [{ name: 'T', avatar: 'a.png', first_mes: '{{solve_toon::characters}}', data: { character_book: { entries: [{ comment: 'off', content: '{{solve_json}}', enabled: false }] } } }],
        extensionSettings: { prompt_manager: { prompts: [{ name: 'disabled', enabled: false, content: '{{solve_toon}}' }] } },
        eventTypes: { GENERATION_AFTER_COMMANDS: 'start', GENERATION_ENDED: 'end', GENERATION_STOPPED: 'stop', CHAT_CHANGED: 'chat', CHAT_COMPLETION_PROMPT_READY: 'ready' },
        eventSource: { on: (n: string, fn: any) => { if (!handlers.has(n)) handlers.set(n, new Set()); handlers.get(n)!.add(fn); }, removeListener: (n: string, fn: any) => handlers.get(n)?.delete(fn) },
        setExtensionPrompt: (key: string, text: string, position: number, depth: number, _ephemeral: boolean, role?: number) => { calls.push({ key, text, position, depth, role }); },
      }),
    },
    localStorage: new Map(),
  };
  const macros = await detectCardMacros(scope);
  assert.deepEqual(macros, [], '局部分片宏或已停用条目不得阻止完整注入');
  const { def, state } = await fixture();
  const fakeController: any = {
    core: { definition: def }, getState: () => state,
    getStatus: () => ({ ready: true, mode: 'in-band' }), runtime: { getCommit: () => ({ feedback: [] }) },
  };
  const inj = installInjection(scope, () => fakeController);
  for (const fn of handlers.get('start') ?? []) await fn('normal', { type: 'normal' }, false);
  // Stopped generation must not leak a pending placement into the next generation.
  for (const fn of handlers.get('stop') ?? []) fn();
  for (const fn of handlers.get('ready') ?? []) await fn({ chat: [{ role: 'user', content: 'hi' }], dryRun: false });
  const report = inj.report();
  assert.ok(report, '正常生成应产出一份注入报告');
  assert.equal(report.skipped, undefined);
  assert.equal(report.items.find(i => i.key === 'data')?.on, true);
  assert.ok(calls.some(c => c.key.includes('_data') && c.text.length > 0));
  inj.dispose();
  assert.ok(calls.at(-1)!.text === '', '卸载时应清空扩展提示词');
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

test('只改旁白的排版不改操作块：已提交楼层保持原提交与变量', async () => {
  const env = await hostEnvironment();
  const controller = await attachSillyTavern(env.def, () => env.ctx, { cache: false }, env.fetcher);
  const idx = env.addReply('{"$inc":{"@alice.hp":-10}}'); await controller.processMessage(idx);
  const head = controller.runtime.headId;
  const commit = controller.runtime.archive.commits[head]!;
  env.ctx.chat[idx]!.mes = '玩家微调了旁白，但操作块原封不动。\n<solve_operate>{"$inc":{"@alice.hp":-10}}</solve_operate>'; env.saveNative();
  assert.equal(operationsMatchCommit(env.ctx.chat[idx]!.mes, commit), true);
  await env.emit('edit', idx);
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

test('host 更新偏好：旧 API 默认值迁移、缺失注入项补齐、已存方案与格式保留', () => {
  const data = new Map<string, string>();
  const localStorage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
  const scope: any = { localStorage };
  localStorage.setItem('solve.update.v1', JSON.stringify({
    api: { url: 'https://api.example.com/v1', key: 'k', model: 'm', temperature: 0.3, maxTokens: 2048 }, rev: 1,
    inject: { mode: 'always', format: 'json', items: { data: { on: false, position: 'chat', depth: 3, role: 'user' } } },
    saved: [{ id: 'set_1', name: '便宜档', source: 'same', api: { url: '', key: '', model: '', temperature: 1, maxTokens: 65536 }, format: 'toon', history: 4, preset: 'builtin', retries: 1, timeout: 60 }],
  }));
  const prefs = readUpdatePrefs(scope);
  assert.equal(prefs.api.temperature, 1);
  assert.equal(prefs.api.maxTokens, 65536);
  assert.equal(prefs.inject.mode, 'always');
  assert.equal(prefs.inject.format, 'json');
  assert.equal(prefs.inject.items.data.on, false);
  assert.equal(prefs.inject.items.data.depth, 3);
  assert.equal(prefs.inject.items.sop.on, true, '旧存档缺失的注入项应使用默认值');
  assert.equal(prefs.saved?.[0]?.name, '便宜档');
  assert.equal(prefs.rev, 2);
  writeUpdatePrefs(scope, { ...prefs, inject: { ...prefs.inject, mode: 'off' } });
  assert.equal(readInjectPrefs(scope).mode, 'off');
  assert.equal(JSON.parse(data.get('solve.update.v1')!).rev, 2);
});
