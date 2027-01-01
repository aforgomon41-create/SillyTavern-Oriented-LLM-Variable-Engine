import test from 'node:test';
import assert from 'node:assert/strict';
import { hostEnvironment } from './host-fixture.js';
import { installRuntime } from '../src/host/install.js';
import { archiveFromChat } from '../src/host/sillytavern.js';
import { restore } from '../src/history.js';
import { hash } from '../src/json.js';
import type { HostContext } from '../src/host/sillytavern.js';

async function setup() {
  const env = await hostEnvironment();
  const ctx = env.ctx;
  const scope: any = { SillyTavern: { getContext: () => ctx }, location: new URL('http://localhost:11451/'), fetch: env.fetcher, crypto };
  const api = installRuntime({ scope, native: true });
  await api.register(env.def, { characters: ['test.png'] });
  const c = api.controller!;
  const saveNative = async () => {
    const body = { file_name: ctx.chatId, avatar_url: 'test.png', ch_name: '测试', force: false,
      chat: [{ chat_metadata: ctx.chatMetadata }, ...ctx.chat] };
    const res = await scope.fetch('/api/chats/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.ok, true, '酒馆原生保存应确认成功');
  };
  return { env, ctx, c, api, saveNative };
}

for (const saveFirst of [true, false]) {
  test(`删除中间楼层：${saveFirst ? '先保存后通知' : '先通知后保存'}，原生保存确认后自动对齐并可继续提交`, async () => {
    const { env, ctx, c, api, saveNative } = await setup();
    try {
      const first = env.addReply('{"$inc":{"@alice.hp":-10}}');
      const greeting = c.runtime.headId;
      await c.processMessage(first);
      const second = env.addReply('{"$inc":{"@alice.hp":-5}}');
      await c.processMessage(second);
      assert.equal(c.getValue('@alice.hp'), 85, '前置：两次回复应依次生效');

      // 删除中间回复，保留其后的回复。第二种顺序模拟酒馆先发通知、后确认磁盘保存。
      ctx.chat.splice(first, 1);
      if (saveFirst) await saveNative();
      await env.emit('delete', first);
      if (!saveFirst) await saveNative();
      await c.whenIdle();

      const status = c.getStatus();
      assert.equal(status.ready, true, `删除应在保存确认后自动对齐，实际原因：${status.reason}`);
      assert.equal(status.pendingCount, 0);
      assert.equal(ctx.chat[0]!.extra?.solve?.headId, greeting, '删除下游不应改写开场历史');
      assert.equal(c.requestProblem(), undefined);
      assert.equal(c.getValue('@alice.hp'), 95, '保留的回复应从剩余历史重新计算，而不是沿用旧值');

      const next = await c.submit({ $inc: { '@alice.hp': -3 } }, { index: first });
      assert.ok(next, '恢复后应可继续提交变量操作');
      assert.equal(c.getValue('@alice.hp'), 92);
      assert.equal(c.getStatus().ready, true);
      const disk = env.files.get(ctx.chatId)!;
      const archive = archiveFromChat(disk[0].chat_metadata, disk.slice(1), 'solve')!;
      const head = c.runtime.headId;
      assert.ok(archive.commits[head], '磁盘上应保存恢复后继续提交的新历史头');
      assert.equal(((await restore(archive, head)).data.characters as any).alice.hp, 92, '继续提交的结果应写入磁盘');
    } finally {
      api.detach();
    }
  });
}

test('删楼通知丢失时，仅在原生保存确认且本地仍有完整历史时自动恢复', async () => {
  const { env, ctx, c, api, saveNative } = await setup();
  try {
    const first = env.addReply('{"$inc":{"@alice.hp":-10}}');
    await c.processMessage(first);
    await c.processMessage(env.addReply('{"$inc":{"@alice.hp":-5}}'));
    ctx.chat.splice(first, 1);
    assert.equal(c.getStatus().ready, false);
    await assert.rejects(c.submit({ $inc: { '@alice.hp': -1 } }), { code: 'ARCHIVE_OWNERSHIP' });
    await saveNative();
    await c.whenIdle();
    assert.equal(c.getValue('@alice.hp'), 95);
    const disk = env.files.get(ctx.chatId)!;
    const archive = archiveFromChat(disk[0].chat_metadata, disk.slice(1))!;
    assert.equal(((await restore(archive, c.runtime.headId)).data.characters as any).alice.hp, 95);
  } finally { api.detach(); }
});

for (const notifyFirst of [true, false]) test(`唯一开场删除带记录的旧候选，保留纯剧情并继续操作 · ${notifyFirst ? '先通知' : '先保存'}`, async () => {
  const { env, ctx, c, api, saveNative } = await setup();
  try {
    await c.submit({ $inc: { '@alice.hp': -10 } });
    const m = ctx.chat[0]!;
    m.swipes!.push('普通开场'); m.swipe_info!.push({ extra: {} });
    m.variables.push({});
    m.swipe_id = 1; m.mes = '普通开场'; m.extra = {};
    if (!notifyFirst) await saveNative();
    m.swipes!.shift(); m.swipe_info!.shift(); m.variables.shift(); m.swipe_id = 0;
    if (!notifyFirst) await saveNative();
    await env.emit('swipeDeleted', { messageId: 0, swipeId: 0, newSwipeId: 0 });
    if (notifyFirst) await saveNative();
    await c.whenIdle();
    assert.equal(c.getValue('@alice.hp'), 100);
    await c.submit({ $inc: { '@alice.hp': -2 } });
    assert.equal(c.getValue('@alice.hp'), 98);
  } finally { api.detach(); }
});

test('另一页面已更新磁盘时，待保存草稿不得绕过冲突校验覆盖远端', async () => {
  const { env, ctx, c, api } = await setup();
  let other: ReturnType<typeof installRuntime> | undefined;
  try {
    const index = env.addReply('{"$inc":{"@alice.hp":-10}}');
    await c.processMessage(index);
    assert.equal(c.getValue('@alice.hp'), 90);

    env.setFailBefore(true);
    await assert.rejects(c.submit({ $inc: { '@alice.hp': -2 } }, { index }));
    env.setFailBefore(false);
    const statusAfterFailure = c.getStatus();
    assert.equal(statusAfterFailure.pendingCount, 1, '前置：保存失败后应留下一份待保存草稿');
    const pendingBefore = c.getPending().map(draft => draft.commit.id);
    assert.equal(pendingBefore.length, 1);

    // 另一页面从同一磁盘状态开始，写入一条本页没有的新记录。
    const otherContext: HostContext = { ...ctx, chat: structuredClone(ctx.chat), chatMetadata: structuredClone(ctx.chatMetadata),
      eventSource: undefined, macros: undefined, updateChatMetadata: metadata => { otherContext.chatMetadata = metadata; } };
    const otherScope: any = { SillyTavern: { getContext: () => otherContext }, location: new URL('http://localhost:11451/'), fetch: env.fetcher, crypto };
    other = installRuntime({ scope: otherScope, native: true });
    await other.register(env.def, { characters: ['test.png'] });
    await other.controller!.submit({ $inc: { '@alice.hp': -7 } }, { index });
    const remoteFile = structuredClone(env.files.get(ctx.chatId));
    const remoteHash = await hash(remoteFile);

    await assert.rejects(c.retryPending(), (error: any) => {
      return error?.code === 'REMOTE_HEAD_CHANGED' && /别处更新|磁盘上的/u.test(error.message);
    }, '重试草稿时必须明确拒绝覆盖别处的新历史');

    assert.equal(await hash(env.files.get(ctx.chatId)), remoteHash, '冲突后磁盘应由另一页面保持，不得被本页草稿覆盖');
    const statusAfterConflict = c.getStatus();
    assert.equal(statusAfterConflict.pendingCount, 1, '冲突不能静默丢弃玩家的待保存草稿');
    assert.deepEqual(c.getPending().map(draft => draft.commit.id), pendingBefore, '仍应是原来那份草稿');
  } finally {
    other?.uninstall();
    api.detach();
  }
});

for (const saveFirst of [true, false]) {
  test(`删除末楼：${saveFirst ? '先保存后通知' : '先通知后保存'}，只裁掉已删除的回复，不把它重新执行`, async () => {
    const { env, ctx, c, api, saveNative } = await setup();
    try {
      const first = env.addReply('{"$inc":{"@alice.hp":-10}}');
      const firstCommit = await c.processMessage(first);
      assert.ok(firstCommit);
      const second = env.addReply('{"$inc":{"@alice.hp":-5}}');
      const secondCommit = await c.processMessage(second);
      assert.ok(secondCommit);
      assert.equal(c.getValue('@alice.hp'), 85);

      ctx.chat.pop();
      const journalBefore = c.journal.read().length;
      if (saveFirst) await saveNative();
      await env.emit('delete', second);
      if (!saveFirst) await saveNative();
      await c.whenIdle();

      const status = c.getStatus();
      assert.equal(status.ready, true, `删除末楼后应就绪，实际原因：${status.reason}`);
      assert.equal(status.pendingCount, 0);
      assert.equal(c.getValue('@alice.hp'), 90, '末楼删掉后应回到上一楼的值，不能再次执行已删除的扣血');
      assert.equal(c.runtime.headId, firstCommit.id, '历史指针应回到上一楼，而不是重建被删回复');
      assert.notEqual(c.runtime.headId, secondCommit.id);
      const codes = c.journal.read().slice(journalBefore).map(entry => entry.code);
      assert.equal(codes.some(code => code === 'AUTO_REPLAY' || code === 'REPLAY_COMPLETED'), false, `删除末楼不应触发重放，实际记录：${codes.join(', ')}`);
    } finally {
      api.detach();
    }
  });
}
