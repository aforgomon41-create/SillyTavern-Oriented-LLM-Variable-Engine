import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expandPointers } from '../src/host/storage-pointers.js';
import { storeToken } from '../src/host/storage-tokens.js';
import { archiveFromChat } from '../src/host/sillytavern.js';
import { setup } from './host-fixture.js';

function reroll() {
  const swipes = Array.from({ length: 9 }, (_, i) => 'reply-' + i);
  const old = { ref: storeToken('commit_' + crypto.randomUUID()), index: 4 };
  return {
    mes: swipes[8]!, swipes, swipe_id: 8,
    extra: { kami: { messageId: 'message_1', swipeId: 'swipe_9', nativeIndex: 8 } },
    swipe_info: swipes.map((_, index) => ({ extra: index === 8 ? { kami: old, other: 3 } : {} })),
    variables: swipes.map(() => ({ other: true })),
  };
}

test('已重新生成的新候选仅带旧位置的悬空副本，不阻断完整历史读取', () => {
  const m = reroll(), expected = structuredClone(m);
  delete expected.swipe_info[8]!.extra.kami;
  expandPointers([m], 'kami');
  assert.deepEqual(m, expected);
  expandPointers([m], 'kami');
  assert.deepEqual(m, expected);
});

test('当前正式指针、同槽指针、候选未对齐或存在正式记录时仍拒绝缺档', () => {
  for (const mutate of [
    (x: any) => { x.extra.kami = x.swipe_info[8].extra.kami; },
    (x: any) => { delete x.extra.kami; },
    (x: any) => { x.swipe_info[8].extra.kami.index = 8; },
    (x: any) => { x.swipe_info[8].extra.kami.commits = {}; },
    (x: any) => { x.extra.kami.nativeIndex = 7; },
    (x: any) => { x.mes = 'pending'; },
    (x: any) => { x.variables[4].kami = { version: 1 }; },
    (x: any) => { x.variables[8].kami = { version: 1 }; },
  ]) {
    const m = reroll();
    mutate(m);
    assert.throws(() => expandPointers([m], 'kami'), { code: 'STORAGE_MISSING' });
  }
});

for (const storageVersion of [3, 4] as const) {
  test('格式 ' + storageVersion + ' 下多次换回复后的失效副本不改变已确认提交', async () => {
    const e = await setup({ storageVersion, cache: false, namespace: 'kami', storageKey: 'kami', blockTags: false });
    try {
      const id = e.controller.runtime.headId;
      const message = reroll();
      e.ctx.chat.push(message);
      const ar = archiveFromChat(e.ctx.chatMetadata, e.ctx.chat, 'kami')!;
      assert.ok(ar.commits[id]);
      assert.ok(message.swipe_info[8]?.extra.kami, '只读归档不改原消息');
      e.saveNative();
      await e.controller.submit({ $inc: { '@alice.hp': -5 } });
      assert.equal(e.controller.getValue('@alice.hp'), 95);
      const saved = e.files.get(e.ctx.chatId)!;
      const persisted = archiveFromChat(saved[0].chat_metadata, saved.slice(1), 'kami')!;
      assert.ok(persisted.commits[e.controller.runtime.headId]);
      assert.ok(persisted.commits[id]);
    } finally { e.controller.dispose(); }
  });
}
