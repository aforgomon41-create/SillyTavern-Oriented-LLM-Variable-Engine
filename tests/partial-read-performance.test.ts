import test from 'node:test';
import assert from 'node:assert/strict';
import { binding, fixture } from './fixture.js';
import { EntityGraph, SolveRuntime, createArchive, hash } from '../src/index.js';
import { EntityLocator } from '../src/entities.js';
import type { Batch } from '../src/types.js';

const adapter = { assertCurrent() {}, async save() {} };
const action = (actionId: string, operations: Batch) => ({ actionId, kind: 'operations' as const, source: 'user' as const, operations });

async function makeRuntime() {
  const { core, def } = await fixture();
  const { archive, headId } = await createArchive(core, binding);
  const runtime = new SolveRuntime(core, archive, headId, adapter);
  return { core, def, runtime, headId };
}

test('读取方法：普通路径、JSON Pointer、@实体、隔离复制与修订号', async () => {
  const { runtime } = await makeRuntime();
  assert.throws(() => runtime.getValue('world.weather'), (error: any) => error.code === 'STATE_NOT_READY');
  assert.throws(() => runtime.has('world.weather'), (error: any) => error.code === 'STATE_NOT_READY');
  assert.equal(runtime.getRevision(), 0);
  await runtime.ready();
  assert.equal(runtime.getRevision(), 1);

  assert.equal(runtime.getValue('world.weather'), '晴');
  assert.equal(runtime.getValue('/characters/alice/hp'), 100);
  assert.equal(runtime.getValue('@alice.hp'), 100);
  assert.equal(runtime.getValue('@alice.combat.mp'), 20);
  assert.equal(runtime.getValue('/characters/alice/combat/mp'), 20);
  assert.deepEqual(runtime.getValues(['@alice.hp', 'world.weather', '/characters/alice/tags']), [100, '晴', []]);
  assert.deepEqual(runtime.getValues([]), []);

  const tags = runtime.getValue('characters.alice.tags') as string[];
  tags.push('outside');
  assert.deepEqual(runtime.getValue('characters.alice.tags'), []);
  const pair = runtime.getValues(['characters.alice.combat', 'characters.alice.combat']);
  assert.notEqual(pair[0], pair[1]);
  pair[0].mp = 1;
  assert.equal(pair[1].mp, 20);
  assert.equal(runtime.getValue('characters.alice.combat.mp'), 20);

  assert.deepEqual(runtime.getKeys('characters.alice.combat'), ['mp']);
  assert.deepEqual(runtime.getKeys('characters.alice.tags'), []);
  assert.deepEqual(runtime.getKeys('world.weather'), []);
  assert.equal(runtime.getSize('characters'), 2);
  assert.equal(runtime.getSize('characters.alice.tags'), 0);
  assert.equal(runtime.getSize('world.weather'), 1);
  assert.equal(runtime.getSize('characters.alice.hp'), 0);
  assert.equal(runtime.getSlice('world.weather', 0, 1), '晴');
  assert.throws(() => runtime.getSlice('characters.alice.hp'), (error: any) => error.code === 'INVALID_TARGET');

  assert.equal(runtime.has('characters.alice.friend'), true);
  assert.equal(runtime.getValue('characters.alice.friend'), null);
  assert.equal(runtime.has('characters.alice.missing'), false);
  assert.equal(runtime.has('characters.nobody.hp'), false);
  assert.equal(runtime.has('/characters/alice/hp'), true);
  assert.equal(runtime.has('@alice.hp'), true);
  assert.equal(runtime.has('@alice.missing'), false);

  const before = runtime.getRevision();
  runtime.getValue('world.weather'); runtime.getValues(['@alice.hp']); runtime.has('world.weather');
  assert.equal(runtime.getRevision(), before, '纯读取不改变修订号');

  const first = await runtime.submit(action('hp', { $inc: { '@alice.hp': -1 } }), { ...binding, messageId: 'm1' }, 'one');
  assert.ok(runtime.getRevision() > before, '提交确认后修订号增加');
  assert.equal(runtime.headId, first.id);
});

test('读取路径保持原错误码、路径安全和数组/字符串切片边界', async () => {
  const { runtime } = await makeRuntime();
  await runtime.ready();
  const cases: [string, string][] = [
    ['', 'INVALID_PATH'], ['world..weather', 'INVALID_PATH'], ['__proto__.x', 'UNSAFE_PATH'],
    ['constructor.x', 'UNSAFE_PATH'], ['prototype.x', 'UNSAFE_PATH'], ['/world/~2', 'INVALID_POINTER'],
    ['/__proto__/x', 'UNSAFE_PATH'], ['missing.field', 'PATH_NOT_FOUND'], ['@ghost', 'ENTITY_NOT_FOUND']
  ];
  for (const [path, code] of cases) assert.throws(() => runtime.getValue(path), (error: any) => error.code === code, `${path} -> ${code}`);
  assert.throws(() => runtime.getValues(['world.weather', 'missing.x']), (error: any) => error.code === 'PATH_NOT_FOUND');
  assert.throws(() => runtime.getKeys('missing'), (error: any) => error.code === 'PATH_NOT_FOUND');
  assert.throws(() => runtime.getSize('missing'), (error: any) => error.code === 'PATH_NOT_FOUND');
  assert.throws(() => runtime.getSlice('missing'), (error: any) => error.code === 'PATH_NOT_FOUND');
  assert.throws(() => runtime.has('__proto__'), (error: any) => error.code === 'UNSAFE_PATH');
  assert.throws(() => (runtime.getValues as any)('world.weather'), (error: any) => error.code === 'INVALID_ARGUMENT');

  await runtime.submit(action('push', { $push: { '@alice.tags': 'a' } }), { ...binding, messageId: 'tags' }, 'tags');
  await runtime.submit(action('push2', { $push: { '@alice.tags': 'b' } }), { ...binding, messageId: 'tags2' }, 'tags2');
  await runtime.submit(action('push3', { $push: { '@alice.tags': 'c' } }), { ...binding, messageId: 'tags3' }, 'tags3');
  assert.deepEqual(runtime.getValue('@alice.tags'), ['a', 'b', 'c']);
  assert.throws(() => runtime.getValue('@alice.tags.missing'), (error: any) => error.code === 'PATH_NOT_FOUND');
  assert.deepEqual(runtime.getKeys('@alice.tags'), ['0', '1', '2']);
  assert.equal(runtime.getSize('@alice.tags'), 3);
  assert.deepEqual(runtime.getSlice('@alice.tags', 1), ['b', 'c']);
  assert.deepEqual(runtime.getSlice('@alice.tags', 0, -1), ['a', 'b']);
  assert.deepEqual(runtime.getSlice('@alice.tags', -2), ['b', 'c']);
  const sliced = runtime.getSlice('@alice.tags', 0, 1) as string[];
  sliced.push('outside');
  assert.deepEqual(runtime.getValue('@alice.tags'), ['a', 'b', 'c']);
});

test('普通读取与 @实体绕开引用校验，实体定位器保留 @错误并可按状态复用', async () => {
  const { core, def } = await fixture();
  const { archive, headId } = await createArchive(core, binding);
  const root = archive.commits[headId]!, genesis = archive.geneses[root.genesisId]!;
  (genesis.state.data.characters as any).alice.friend = 'ghost';
  genesis.stateHash = await hash(genesis.state);
  root.baseHash = root.stateHash = genesis.stateHash;

  assert.throws(() => new EntityGraph(def, genesis.state), (error: any) => error.code === 'DANGLING_REFERENCE');
  const runtime = new SolveRuntime(core, archive, headId, adapter);
  await runtime.ready();
  assert.equal(runtime.getValue('characters.alice.hp'), 100, '普通路径不触发引用校验');
  assert.equal(runtime.getValue('/characters/alice/hp'), 100);
  assert.equal(runtime.getValue('@alice.hp'), 100, '@实体只建轻量定位器，不校验引用');
  assert.equal(runtime.has('@alice.friend'), true);
  assert.throws(() => runtime.getValue('@ghost.hp'), (error: any) => error.code === 'ENTITY_NOT_FOUND');
  assert.throws(() => runtime.getValue('@alice..hp'), (error: any) => error.code === 'INVALID_PATH');

  const locator = new EntityLocator(def, genesis.state);
  assert.equal(locator.resolve('@sword.name').join('/'), 'storage/sword/name');
  assert.equal(locator.get('alice')?.pointer, '/characters/alice');
  assert.throws(() => locator.resolve('@sword', { sword: 'renamed' }), (error: any) => error.code === 'AMBIGUOUS_ALIAS');
});

test('字段历史按需建立：值前后、顺序、分支目标、缓存隔离与懒加载计数', async () => {
  const { runtime, headId } = await makeRuntime();
  await runtime.ready();
  assert.deepEqual(runtime.indexes.getStats(), { lineageBuilds: 0, fieldBuilds: 0, entityBuilds: 0 });
  runtime.getValue('@alice.hp'); runtime.getValues(['world.weather']); runtime.has('world.weather');
  assert.deepEqual(runtime.indexes.getStats(), { lineageBuilds: 0, fieldBuilds: 0, entityBuilds: 0 }, '普通读取不建立历史索引');

  const first = await runtime.submit(action('hp1', { $inc: { '@alice.hp': -10 } }), { ...binding, messageId: 'm1' }, 'one');
  await runtime.submit(action('weather', { $set: { 'world.weather': '雨' } }), { ...binding, messageId: 'm2' }, 'two');
  const third = await runtime.submit(action('hp2', { $inc: { '@alice.hp': -5, '@alice.combat.mp': -2 } }), { ...binding, messageId: 'm3' }, 'three');

  const hp = runtime.getFieldHistory('@alice.hp');
  assert.equal(hp.length, 2);
  assert.equal(hp[0]!.path, '/characters/alice/hp');
  assert.equal(hp[0]!.commitId, first.id);
  assert.equal(hp[0]!.parentId, headId);
  assert.equal(hp[0]!.order, 1);
  assert.deepEqual(hp[0]!.actionIds, ['hp1']);
  assert.deepEqual(hp[0]!.sources, ['user']);
  assert.equal(hp[0]!.binding.messageId, 'm1');
  assert.equal(hp[0]!.existsBefore, true); assert.equal(hp[0]!.existsAfter, true);
  assert.equal(hp[0]!.before, 100); assert.equal(hp[0]!.after, 90);
  assert.equal(hp[1]!.commitId, third.id);
  assert.equal(hp[1]!.before, 90); assert.equal(hp[1]!.after, 85);
  assert.ok(hp[0]!.patches.length > 0);

  assert.deepEqual(runtime.getFieldHistory('characters.alice.hp'), hp);
  assert.deepEqual(runtime.getFieldHistory('/characters/alice/hp'), hp, 'JSON Pointer 与 @/点号路径结果一致');
  assert.deepEqual(runtime.getFieldHistory('characters.alice.hp', { order: 'desc' }).map(entry => entry.after), [85, 90]);
  assert.deepEqual(runtime.getFieldHistory('characters.bob.name'), []);
  const weather = runtime.getFieldHistory('world.weather');
  assert.equal(weather.length, 1); assert.equal(weather[0]!.before, '晴'); assert.equal(weather[0]!.after, '雨');

  const stats = runtime.indexes.getStats();
  assert.equal(stats.lineageBuilds, 1); assert.equal(stats.fieldBuilds, 3);
  runtime.getFieldHistory('characters.alice.hp'); runtime.indexes.fieldHistory('@alice.hp');
  assert.deepEqual(runtime.indexes.getStats(), stats, '同一字段命中缓存，不重复建立时间线');

  hp[0]!.after = -1; hp[0]!.patches.length = 0;
  const fresh = runtime.getFieldHistory('@alice.hp');
  assert.equal(fresh[0]!.after, 90); assert.ok(fresh[0]!.patches.length > 0, '返回副本，不污染索引缓存');

  const branch = runtime.getFieldHistory('characters.alice.hp', { commitId: first.id });
  assert.equal(branch.length, 1); assert.equal(branch[0]!.after, 90);
  assert.throws(() => runtime.getFieldHistory('characters.alice.hp', { commitId: 'missing-commit' }), (error: any) => error.code === 'BROKEN_HISTORY');
  assert.throws(() => runtime.getFieldHistory('characters.alice.hp', { commitId: '' }), (error: any) => error.code === 'INVALID_ARGUMENT');
  assert.throws(() => runtime.getFieldHistory('characters.alice.hp', { order: 'sideways' as any }), (error: any) => error.code === 'INVALID_ARGUMENT');

  // A new confirmed state replaces the archive; the old cached lineage must not be reused for it.
  const fourth = await runtime.submit(action('hp3', { $inc: { '@alice.hp': -1 } }), { ...binding, messageId: 'm4' }, 'four');
  const extended = runtime.getFieldHistory('@alice.hp');
  assert.equal(extended.length, 3); assert.equal(extended[2]!.commitId, fourth.id); assert.equal(extended[2]!.after, 84);
  assert.equal(runtime.indexes.getStats().lineageBuilds, 3);
});

test('实体历史按需建立：字段变化、移动、创建、删除与实体值前后', async () => {
  const { runtime } = await makeRuntime();
  await runtime.ready();
  const moved = await runtime.submit(action('move', { $move: { '@sword': '@alice.items' } }), { ...binding, messageId: 'm1' }, 'move');
  const counted = await runtime.submit(action('count', { $inc: { '@sword.count': 1 } }), { ...binding, messageId: 'm2' }, 'count');
  await runtime.submit(action('create', { $createEntity: { 'storage.@potion1': { $from: '@potion' } } }), { ...binding, messageId: 'm3' }, 'create');
  const deleted = await runtime.submit(action('delete', { $deleteEntity: ['@sword'] }), { ...binding, messageId: 'm4' }, 'delete');

  assert.equal(runtime.indexes.getStats().entityBuilds, 0, '未查询实体历史前不建立');
  const sword = runtime.getEntityHistory('sword');
  assert.equal(sword.length, 3);
  assert.equal(sword[0]!.commitId, moved.id);
  assert.equal(sword[0]!.entityId, 'sword');
  assert.equal(sword[0]!.pointerBefore, '/storage/sword');
  assert.equal(sword[0]!.pointerAfter, '/characters/alice/items/sword');
  assert.equal(sword[0]!.existsBefore, true); assert.equal(sword[0]!.existsAfter, true);
  assert.equal((sword[0]!.before as any).name, '剑'); assert.equal((sword[0]!.after as any).name, '剑');
  assert.equal(sword[1]!.commitId, counted.id);
  assert.equal((sword[1]!.before as any).count, 1); assert.equal((sword[1]!.after as any).count, 2);
  assert.equal(sword[2]!.commitId, deleted.id);
  assert.equal(sword[2]!.existsBefore, true); assert.equal(sword[2]!.existsAfter, false);
  assert.equal('after' in sword[2]!, false); assert.equal('pointerAfter' in sword[2]!, false);
  assert.equal(sword[2]!.pointerBefore, '/characters/alice/items/sword');
  assert.deepEqual(sword.map(entry => entry.order), [1, 2, 4]);

  const potion = runtime.getEntityHistory('@potion1');
  assert.equal(potion.length, 1);
  assert.equal(potion[0]!.existsBefore, false); assert.equal(potion[0]!.existsAfter, true);
  assert.equal('before' in potion[0]!, false); assert.equal(potion[0]!.pointerAfter, '/storage/potion1');
  assert.equal((potion[0]!.after as any).name, '药水');
  assert.deepEqual(runtime.indexes.entityHistory('potion1'), potion);

  assert.deepEqual(runtime.getEntityHistory('never-existed'), []);
  assert.throws(() => runtime.getEntityHistory('bad.id'), (error: any) => error.code === 'INVALID_ENTITY_ID');
  assert.throws(() => runtime.getEntityHistory(''), (error: any) => error.code === 'INVALID_ENTITY_ID');

  // Entity history cache is isolated from callers.
  sword[0]!.pointerAfter = '/tampered';
  assert.equal(runtime.getEntityHistory('sword')[0]!.pointerAfter, '/characters/alice/items/sword');
  assert.equal(runtime.getEntityHistory('sword', { commitId: counted.id }).length, 2, '指定历史末端只统计其祖先链');
  assert.deepEqual(runtime.getEntityHistory('sword', { order: 'desc' }).map(entry => entry.commitId), [deleted.id, counted.id, moved.id]);

  const stats = runtime.indexes.getStats();
  assert.equal(stats.entityBuilds, 4, 'sword、potion1、never-existed、以及 counted 分支各建立一次');
  runtime.indexes.clear();
  assert.deepEqual(runtime.indexes.getStats(), { lineageBuilds: 0, fieldBuilds: 0, entityBuilds: 0 });
});

test('字段历史覆盖数组位移与整值替换，修订号随历史切换和失效变化', async () => {
  const { runtime, headId } = await makeRuntime();
  await runtime.ready();
  assert.equal(runtime.getRevision(), 1);
  const p1 = await runtime.submit(action('push1', { $push: { '@alice.tags': 'a' } }), { ...binding, messageId: 'm1' }, 'p1');
  const p2 = await runtime.submit(action('push2', { $push: { '@alice.tags': 'b' } }), { ...binding, messageId: 'm2' }, 'p2');
  const pulled = await runtime.submit(action('pull', { $pull: { '@alice.tags': 'a' } }), { ...binding, messageId: 'm3' }, 'pull');

  const container = runtime.getFieldHistory('characters.alice.tags');
  assert.deepEqual(container.map(entry => [entry.before, entry.after]), [[[], ['a']], [['a'], ['a', 'b']], [['a', 'b'], ['b']]]);
  const first = runtime.getFieldHistory('characters.alice.tags.0');
  assert.equal(first.length, 2, '追加末尾不改变下标 0；删除/前移会改变下标 0 的值');
  assert.equal(first[0]!.existsBefore, false); assert.equal(first[0]!.after, 'a');
  assert.equal(first[0]!.commitId, p1.id);
  assert.equal(first[1]!.before, 'a'); assert.equal(first[1]!.after, 'b');
  assert.equal(first[1]!.commitId, pulled.id);

  const rev = runtime.getRevision();
  await runtime.select(headId);
  assert.equal(runtime.getValue('@alice.tags').length, 0);
  assert.ok(runtime.getRevision() > rev, '切换历史后修订号增加');
  await runtime.select(p2.id);
  assert.deepEqual(runtime.getValue('@alice.tags'), ['a', 'b']);
  assert.ok(runtime.getRevision() > rev, '切回分支末端修订号继续增加');
  const beforeInvalidate = runtime.getRevision();
  runtime.invalidate();
  assert.ok(runtime.getRevision() > beforeInvalidate, '失效也增加修订号');
  assert.throws(() => runtime.getValue('world.weather'), (error: any) => error.code === 'STATE_NOT_READY');
});
