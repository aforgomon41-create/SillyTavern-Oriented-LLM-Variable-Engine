import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostEnvironment } from './host-fixture.js';
import { SolveSessionManager } from '../src/host/sessions.js';
import { installGate, GATE } from '../src/host/gate.js';
import { installRuntime } from '../src/host/install.js';

function storage(initial: Record<string, string> = {}): any {
  const data = new Map<string, string>(Object.entries(initial));
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); }, clear: () => data.clear() };
}
const settle = async (manager: SolveSessionManager) => { await manager.settled(); await new Promise(r => setTimeout(r, 20)); };

test('新聊天只有全局注册时不自动绑定，进入明确的「等待选择」状态', async () => {
  const env = await hostEnvironment();
  const manager = new SolveSessionManager(() => env.ctx, env.fetcher);
  installGate({ localStorage: storage() }, manager);
  await manager.register({ ...env.def, id: 'global-card' }, {});
  await settle(manager);
  const status = manager.getStatus();
  assert.equal(status.phase, 'choose');
  assert.match(status.reason, /还没有选择数据结构/u);
  assert.deepEqual(status.candidates?.map(c => [c.id, c.own]), [['global-card', false]]);
  assert.equal(manager.controller, undefined, '无关全局定义不得抢占未绑定新聊天');
  assert.equal(env.ctx.chatMetadata.solve, undefined, '等待选择时不得写存档');
  manager.dispose();
});

test('注册了别的角色的定义，对当前角色仍是「未注册」而不是等待选择', async () => {
  const env = await hostEnvironment();
  const manager = new SolveSessionManager(() => env.ctx, env.fetcher);
  installGate({ localStorage: storage() }, manager);
  await manager.register({ ...env.def, id: 'other-role' }, { characters: ['other.png'] });
  await settle(manager);
  const status = manager.getStatus();
  assert.equal(status.phase, 'unbound');
  assert.match(status.reason, /还没有注册任何可用的数据结构/u);
  assert.equal(manager.controller, undefined);
  await assert.rejects(() => manager.choose('r:native:x'), (err: any) => err?.code === 'UNKNOWN_STRUCTURE' && /还没有注册任何可用的数据结构/u.test(err.message));
  manager.dispose();
});

test('没有任何注册时区分「未注册」；choose 的错误列出当前可用 key', async () => {
  const env = await hostEnvironment();
  const manager = new SolveSessionManager(() => env.ctx, env.fetcher);
  installGate({ localStorage: storage() }, manager);
  await settle(manager);
  assert.equal(manager.getStatus().phase, 'unbound');

  await manager.register({ ...env.def, id: 'global-card' }, {});
  await settle(manager);
  assert.equal(manager.getStatus().phase, 'choose');
  const [only] = manager.getStatus().candidates!;
  await assert.rejects(() => manager.choose('r:native:missing'), (err: any) =>
    err?.code === 'UNKNOWN_STRUCTURE' && err.message.includes(only!.key) && /global-card@/u.test(err.message));
  await assert.rejects(() => manager.choose(''), (err: any) => err?.code === 'UNKNOWN_STRUCTURE' && /没有给出候选 key/u.test(err.message));

  const controller = await manager.choose(only!.key);
  assert.equal(manager.getStatus().phase, 'ready');
  assert.equal(controller.core.definition.id, 'global-card');
  assert.ok(env.macros.has('solve_toon'), '选择成功后宏随控制器注册');
  await assert.rejects(() => manager.turnOff(), (err: any) => err?.code === 'ALREADY_BOUND');
  manager.dispose();
});

test('等待选择时 turnOff 记住本聊天不用，choose 可重新启用', async () => {
  const env = await hostEnvironment();
  const manager = new SolveSessionManager(() => env.ctx, env.fetcher);
  installGate({ localStorage: storage() }, manager);
  await manager.register({ ...env.def, id: 'global-card' }, {});
  await settle(manager);
  const [only] = manager.getStatus().candidates!;
  await manager.turnOff();
  assert.equal(manager.getStatus().phase, 'off');
  assert.equal(env.ctx.chatMetadata.solve_off, true);
  await manager.choose(only!.key);
  assert.equal(manager.getStatus().phase, 'ready');
  assert.equal(env.ctx.chatMetadata.solve_off, undefined);
  manager.dispose();
});

test('公开 sessions 门面提供 choose / turnOff，仍冻结且不暴露注册表或 owner 入口', async () => {
  const env = await hostEnvironment();
  const scope: any = { SillyTavern: { getContext: () => env.ctx }, fetch: env.fetcher, crypto, localStorage: storage() };
  const api = installRuntime({ scope, native: true });
  await api.register({ ...env.def, id: 'global-card' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(api.sessions.getStatus().phase, 'choose');
  assert.equal(typeof api.sessions.choose, 'function');
  assert.equal(typeof api.sessions.turnOff, 'function');
  assert.ok(Object.isFrozen(api.sessions));
  assert.equal((api.sessions as any).unregister, undefined);
  assert.equal((api.sessions as any).registrations, undefined);
  assert.equal((api.sessions as any).register, undefined);

  const [only] = api.sessions.getStatus().candidates!;
  await assert.rejects(() => api.sessions.choose('missing'), (err: any) => err?.code === 'UNKNOWN_STRUCTURE');
  const controller = await api.sessions.choose(only!.key);
  assert.equal(api.sessions.getStatus().phase, 'ready');
  assert.equal(controller, api.controller);
  assert.ok(env.macros.has('solve_toon'));
  assert.equal(api.getGuide().length > 0, true);
  await assert.rejects(() => api.sessions.turnOff(), (err: any) => err?.code === 'ALREADY_BOUND');
  assert.throws(() => api.register({ ...env.def, id: 'spoof' }, { owner: 'native', priority: 99 } as any), (err: any) => err?.code === 'REGISTRATION_OPTIONS');
  api.detach();
});

test('旧存档换版不会被全局注册静默接管，原存档校验保留', async () => {
  const env = await hostEnvironment();
  const first = new SolveSessionManager(() => env.ctx, env.fetcher);
  await first.register({ ...env.def, id: 'card-a', version: '1.0.0' }, { characters: ['test.png'] });
  await settle(first);
  assert.equal(first.getStatus().phase, 'ready');
  const hash = env.ctx.chatMetadata.solve.definitionHash as string;
  first.dispose();

  const second = new SolveSessionManager(() => env.ctx, env.fetcher);
  installGate({ localStorage: storage() }, second);
  await second.register({ ...env.def, id: 'card-a', version: '2.0.0' }, {});
  await settle(second);
  const status = second.getStatus();
  assert.equal(status.phase, 'unbound');
  assert.match(status.reason, /原定义尚未注册/u);
  assert.equal(second.controller, undefined);
  assert.equal(env.ctx.chatMetadata.solve.definitionHash, hash, '不能改写旧存档的绑定');

  // 换用写明角色的注册才允许进入旧存档的接管校验
  await second.register({ ...env.def, id: 'card-a', version: '2.0.0' }, { characters: ['test.png'] });
  await settle(second);
  assert.equal(second.getStatus().phase, 'ready');
  second.dispose();
});

test('偏好 skip 仍把新聊天留在 off，且与未注册、等待选择互不混淆', async () => {
  const env = await hostEnvironment();
  const manager = new SolveSessionManager(() => env.ctx, env.fetcher);
  installGate({ localStorage: storage({ [GATE]: JSON.stringify({ whenNone: 'skip' }) }) }, manager);
  await manager.register({ ...env.def, id: 'global-card' }, {});
  await settle(manager);
  const status = manager.getStatus();
  assert.equal(status.phase, 'off');
  assert.match(status.reason, /不使用 SOLVE/u);
  assert.equal(manager.controller, undefined);
  manager.dispose();
});
