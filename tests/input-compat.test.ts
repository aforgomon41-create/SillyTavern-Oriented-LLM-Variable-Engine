import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { compile, SolveCore } from '../src/index.js';
import { fixture } from './fixture.js';

async function threads() {
  const thread = z.object({
    title: z.string().optional().default(''),
    progress: z.number().int().min(0).max(8).optional().default(0),
    status: z.enum(['active', 'resolved']).default('active')
  });
  const core = new SolveCore(await compile({
    id: 'thread-test', version: '1', initialData: { narrative: {} },
    schema: z.object({ narrative: z.object({
      threads: z.record(z.string(), thread).optional(),
      required: z.object({ name: z.string(), age: z.number() }).optional(),
      list: z.array(thread).optional()
    }) })
  }));
  return { core, state: await core.initialize() };
}

test('分字段新建普通记录，补齐缺失字典和默认值，保留后续更新与字符串 ID', async () => {
  const { core, state } = await threads();
  const r = await core.execute([
    { $set: { 'narrative.threads.a.title': '001' } },
    { $set: { '/narrative/threads/a/progress': '2' } },
    { $inc: { 'narrative.threads.a.progress': ' +1 ' } },
    { $set: { 'narrative.threads.b': { title: '追查', progress: '4' } } }
  ], state);
  assert.deepEqual(r.state.data.narrative, { threads: {
    a: { title: '001', progress: 3, status: 'active' },
    b: { title: '追查', progress: 4, status: 'active' }
  } });
  assert.equal(r.applied, 4);
  assert.deepEqual(r.feedback.map(f => f.code), ['PARENT_CREATED', 'NUMBER_NORMALIZED', 'NUMBER_NORMALIZED', 'NUMBER_NORMALIZED']);
  assert.deepEqual(state.data.narrative, {});
  const bounded = await core.execute({ $set: { 'narrative.threads.a.progress': '10' } }, r.state);
  assert.equal((bounded.state.data.narrative as any).threads.a.progress, 8);
  assert.ok(bounded.feedback.some(f => f.code === 'CLAMP_APPLIED'));
});

test('不猜缺少的必填值、数组下标、非法字段、危险键或不存在的实体，正常语句仍执行', async () => {
  const { core, state } = await threads();
  const r = await core.execute([
    { $set: { 'narrative.required.name': '甲', 'narrative.list.0.title': '错误', 'narrative.threads.a.bad': 1 } },
    { $set: { 'narrative.threads.__proto__.title': '错误' } },
    { $set: { 'narrative.threads.ok.title': '追查' } },
    ...['', ' ', '2格', 'Infinity', '1e-999', '1.5', '0x2', '9007199254740993'].map(progress => ({ $set: { 'narrative.threads.ok.progress': progress } }))
  ], state);
  assert.equal(r.applied, 1);
  assert.deepEqual(r.state.data.narrative, { threads: { ok: { title: '追查', progress: 0, status: 'active' } } });
  const f = await fixture();
  assert.equal((await f.core.execute({ $set: { 'characters.ghost.hp': 7 } }, f.state)).applied, 0);
});

test('原子组仍按严格模式执行，失败后整体回滚', async () => {
  const { core, state } = await threads();
  const r = await core.execute({ $group: [
    { $set: { 'narrative.threads': { a: { title: '追查' } } } },
    { $inc: { 'narrative.threads.a.progress': '1' } }
  ] }, state);
  assert.deepEqual(r.state, state);
  assert.equal(r.feedback[0]?.code, 'GROUP_ROLLED_BACK');
});
