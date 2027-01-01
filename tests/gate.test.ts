import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectFrameworks, GATE, installGate, pickAuto, readGatePrefs, type CardSnapshot } from '../src/host/gate.js';
import { hostEnvironment } from './host-fixture.js';
import { SolveSessionManager } from '../src/host/sessions.js';
import { hideBlocks } from '../src/parser.js';

const snap = (p: Partial<CardSnapshot>): CardSnapshot => ({ greeting: '', scripts: [], entries: [], chatVariables: {}, messages: [], ...p });

function storage(): any {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

test('进入聊天检测：MVU / ERA / 自带 SOLVE / 没有变量', () => {
  assert.equal(detectFrameworks(snap({ greeting: '你好' })).framework, undefined);
  const mvu = detectFrameworks(snap({ entries: [{ comment: '[InitVar]初始化', content: '' }] }));
  assert.equal(mvu.framework, 'mvu');
  assert.match(mvu.evidence[0]!, /\[InitVar\]初始化/);
  assert.equal(detectFrameworks(snap({ greeting: '开场\n<initvar>\na: 1\n</initvar>' })).framework, 'mvu');
  assert.equal(detectFrameworks(snap({ scripts: [{ name: '变量', content: "import 'https://cdn/MagVarUpdate/bundle.js'" }] })).framework, 'mvu');
  assert.equal(detectFrameworks(snap({ greeting: '<VariableInsert>{"a":1}</VariableInsert>' })).framework, 'era');
  assert.equal(detectFrameworks(snap({ chatVariables: { ERAMetaData: {} } })).framework, 'era');
  assert.equal(detectFrameworks(snap({ messages: ['正文<era_data>{"era-message-key"="x"}</era_data>'] })).framework, 'era');
  assert.equal(detectFrameworks(snap({ entries: [{ comment: '[SOLVE:STRUCTURE] 灰烬纪元', content: '{}' }] })).framework, 'solve');
  assert.equal(detectFrameworks(snap({ scripts: [{ name: '结构', content: 'await SOLVE.register(def, {})' }] })).framework, 'solve');
});

test('进入聊天检测：卡自带 SOLVE 结构优先；只提到变量的普通条目不算', () => {
  const both = detectFrameworks(snap({ entries: [{ comment: '[SOLVE:STRUCTURE] x', content: '' }, { comment: '[initvar]旧变量', content: '' }] }));
  assert.equal(both.framework, 'solve');
  assert.equal(detectFrameworks(snap({ entries: [{ comment: '关于变量的说明', content: '这里讲 MVU 的历史' }] })).framework, undefined);
});

test('提示词注入：自动模式跳过卡里已写的宏，关闭的项与「不注入」都不注入', async () => {
  const { injected, INJECT_DEFAULTS } = await import('../src/host/inject.js');
  assert.equal(injected(INJECT_DEFAULTS, 'sop').on, true);
  assert.equal(injected(INJECT_DEFAULTS, 'guide', ['guide']).on, false);
  assert.equal(injected({ ...INJECT_DEFAULTS, mode: 'always' }, 'guide', ['guide']).on, true);
  assert.equal(injected({ ...INJECT_DEFAULTS, mode: 'off' }, 'sop').on, false);
  assert.equal(injected({ ...INJECT_DEFAULTS, items: { ...INJECT_DEFAULTS.items, data: { ...INJECT_DEFAULTS.items.data, on: false } } }, 'data').on, false);
});

test('选择数据结构：没有存档的自定义结构可等门禁选择；「不用」记在聊天里；卡自带的排第一', async () => {
  const env = await hostEnvironment();
  const manager = new SolveSessionManager(() => env.ctx, env.fetcher);
  manager.setGate({});
  await manager.register({ ...env.def, id: 'global-structure' }, { characters: [] });
  await manager.settled();
  assert.equal(manager.controller, undefined);
  assert.equal(manager.getStatus().phase, 'choose');
  const [only] = manager.getStatus().candidates!;
  assert.equal(only!.own, false);
  assert.equal(only!.id, 'global-structure');
  // The card registers its own structure: it comes first and is marked as the card's.
  await manager.register({ ...env.def, id: 'own-structure' }, { characters: ['test.png'], priority: 10 });
  assert.equal(manager.getStatus().phase, 'choose', 'a card registration no longer binds by itself while a gate waits');
  const list = manager.getStatus().candidates!;
  assert.deepEqual(list.map(c => [c.id, c.own]), [['own-structure', true], ['global-structure', false]]);
  // 这个聊天不用 SOLVE
  await manager.turnOff();
  assert.equal(manager.getStatus().phase, 'off'); assert.equal(env.ctx.chatMetadata.solve_off, true);
  // Picking one binds it and creates the archive.
  const controller = await manager.choose(list[1]!.key);
  assert.equal(controller.core.definition.id, 'global-structure');
  assert.equal(manager.getStatus().phase, 'ready');
  assert.equal(env.ctx.chatMetadata.solve_off, undefined);
  assert.ok(env.ctx.chatMetadata.solve?.definitionHash);
  manager.dispose();
});

test('没有选择窗口时，先注册的全局结构不能抢占未绑定角色', async () => {
  const scope = { localStorage: storage() };
  for (const preferred of ['', 'solve-official', 'missing']) {
    scope.localStorage.setItem(GATE, JSON.stringify({ defaultStructure: preferred, whenNone: 'ask' }));
    const env = await hostEnvironment();
    const manager = new SolveSessionManager(() => env.ctx, env.fetcher);
    installGate(scope, manager);
    await manager.register({ ...env.def, id: 'unrelated' }, { characters: [] });
    await manager.settled();
    assert.equal(Boolean(manager.controller), false);
    assert.equal(Boolean(env.ctx.chatMetadata.solve), false);
    await manager.register({ ...env.def, id: 'own' }, { characters: ['test.png'] });
    await manager.settled();
    assert.equal(manager.getStatus().phase, 'ready');
    assert.equal(manager.controller?.core.definition.id, 'own');
    manager.dispose();
  }
});

test('绑定偏好：自动绑定已选的自定义结构；旧官方与询问值迁移为自动；跳过偏好保留', async () => {
  const scope: any = { localStorage: storage() };
  scope.localStorage.setItem(GATE, JSON.stringify({ defaultStructure: 'solve-official', whenNone: 'ask' }));
  assert.deepEqual(readGatePrefs(scope), { defaultStructure: '', whenNone: 'use' });
  scope.localStorage.setItem(GATE, JSON.stringify({ defaultStructure: 'official', whenNone: 'skip' }));
  assert.deepEqual(readGatePrefs(scope), { defaultStructure: '', whenNone: 'skip' });
  scope.localStorage.setItem(GATE, JSON.stringify({ defaultStructure: 'my-structure', whenNone: 'use' }));
  assert.deepEqual(readGatePrefs(scope), { defaultStructure: 'my-structure', whenNone: 'use' });

  const candidates = [
    { key: 'r:global', id: 'global', label: '全局', version: '1', fingerprint: 'g', own: false },
    { key: 'r:preferred', id: 'preferred', label: '偏好', version: '1', fingerprint: 'p', own: false },
    { key: 'r:own', id: 'own', label: '自带', version: '1', fingerprint: 'o', own: true },
  ];
  assert.equal(pickAuto(candidates, { defaultStructure: 'preferred', whenNone: 'use' }), 'r:own');
  assert.equal(pickAuto(candidates.slice(0, 2), { defaultStructure: 'preferred', whenNone: 'use' }), 'r:preferred');

  const autoEnv = await hostEnvironment();
  const auto = new SolveSessionManager(() => autoEnv.ctx, autoEnv.fetcher);
  installGate(scope, auto);
  await auto.register({ ...autoEnv.def, id: 'my-structure' }, { characters: [] });
  await auto.settled();
  assert.equal(auto.getStatus().phase, 'ready', '默认偏好应直接自动绑定，不再需要旧状态栏弹窗');
  assert.equal(auto.controller!.core.definition.id, 'my-structure');
  auto.dispose();

  const skipScope: any = { localStorage: storage() };
  skipScope.localStorage.setItem(GATE, JSON.stringify({ defaultStructure: '', whenNone: 'skip' }));
  const skipEnv = await hostEnvironment();
  const skip = new SolveSessionManager(() => skipEnv.ctx, skipEnv.fetcher);
  installGate(skipScope, skip);
  await skip.register({ ...skipEnv.def, id: 'skip-structure' }, { characters: [] });
  await skip.settled();
  assert.equal(skip.getStatus().phase, 'off', '「新聊天不使用」偏好应保留，且不写聊天存档');
  assert.equal(skipEnv.ctx.chatMetadata.solve_off, undefined);
  const candidate = skip.getStatus().candidates![0]!;
  const controller = await skip.choose(candidate.key);
  assert.equal(controller.core.definition.id, 'skip-structure', '显式选择自定义结构仍可绑定');
  skip.dispose();
});

test('正文显示隐藏操作块：完整的、流式写到一半的、标签写到一半的', () => {
  assert.equal(hideBlocks('雨还在下。\n<solve_operate>[{"$set":{"a":1}}]</solve_operate>'), '雨还在下。');
  assert.equal(hideBlocks('雨还在下。\n<solve_operate>\n[{"$set":{"a'), '雨还在下。');
  assert.equal(hideBlocks('雨还在下。\n<solve_mutual_operate>[1]</solve_mutual_operate>\n<solve_op'), '雨还在下。');
  assert.equal(hideBlocks('雨还在下。<s'), '雨还在下。');
  assert.equal(hideBlocks('a < b'), 'a < b');
});
