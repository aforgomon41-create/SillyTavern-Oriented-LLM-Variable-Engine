import test from 'node:test';
import assert from 'node:assert/strict';
import { hostEnvironment } from './host-fixture.js';
import { attachSillyTavern } from '../src/host/controller.js';
import { archiveFromChat } from '../src/host/sillytavern.js';
import { commitsByOwner, headKey, restore } from '../src/history.js';
import { readToken } from '../src/host/storage-tokens.js';
import {
  compactStorage, compactStorageV4, createFloorWriter, createFloorWriterV4, readFloor, storeFloorV4,
} from '../src/host/storage.js';
import type { AnyStoredFloor, ReadableStorage, StorageV4 } from '../src/host/storage.js';
import type { Action, Archive, Commit } from '../src/types.js';

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const sha = (hex: string) => 'sha256:' + hex.padStart(64, '0');
const uuid = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`;
const ownerOf = (record: Commit) => ({ messageId: record.binding.messageId, swipeId: record.binding.swipeId });
const action = (actionId: string, hp = -1): Action => ({ actionId, kind: 'operations', source: 'model', operations: { $inc: { '@alice.hp': hp } } });
const patch = (value: number): Commit['dataPatch'] => [{ op: 'replace', path: '/data/alice/hp', value }];

test('默认写入仍是格式3，显式格式4可无损重建同一份多楼归档并保留全部历史校验', async () => {
  const env = await hostEnvironment();
  const c = await attachSillyTavern(env.def, () => env.ctx, { cache: false }, env.fetcher);
  for (let round = 0; round < 4; round++) {
    env.addReply('{"$inc":{"@alice.hp":-1}}');
    await c.processMessage(env.ctx.chat.length - 1);
    await c.submit({ $inc: { '@alice.hp': -1 } }, { actionId: `fixed-${round}-a`, authorInputs: { round } });
    await c.submit({ $inc: { '@alice.hp': -1 } }, { actionId: `fixed-${round}-b` });
  }
  const archive = c.runtime.archive;
  c.dispose();
  const liveSnapshotBefore = JSON.stringify(env.ctx.chatMetadata.variables.solve);
  const file = env.files.get(env.ctx.chatId)!;
  const snapshotBefore = JSON.stringify(file[0].chat_metadata.variables.solve);
  const legacyStorage = compactStorage(Object.values(archive.commits));
  assert.equal(legacyStorage.version, 3, '默认存储不能悄悄切换到旧引擎读不了的格式');
  const legacyFloorSample = file.slice(1).flatMap(message => (message.variables ?? []).map((item: any) => item?.solve)).find(Boolean);
  assert.equal(legacyFloorSample.version, 3);
  assert.deepEqual(archiveFromChat(file[0].chat_metadata, file.slice(1)), archive);

  const storage = compactStorageV4(Object.values(archive.commits));
  assert.equal(storage.version, 4);
  assert.ok(storage.actionBodies && storage.actionBodies.length >= 1);
  assert.ok(storage.actionBodies!.length < Object.values(archive.commits).reduce((sum, record) => sum + record.actions.length, 0), '重复动作正文应共享');
  assert.ok(storage.patchShapes && storage.patchShapes.length >= 1);
  const writer = createFloorWriterV4(storage);
  const grouped = commitsByOwner(archive);
  const rebuilt: Record<string, Commit> = {};
  let sawHistory = false, sawPrefix = false, sawPatchShape = false, sawActionTuple = false;
  for (const message of file.slice(1)) {
    for (const variables of message.variables ?? []) {
      const floor = variables?.solve;
      if (!floor || floor.version !== 3) continue;
      const head = archive.commits[readToken(floor.commit.id)]!;
      const records = grouped.get(headKey(head.binding)) ?? [head];
      const next = writer(head, records);
      assert.equal(next.version, 4);
      const decoded = readFloor(next, ownerOf(head), storage);
      const expected = [head, ...records.filter(record => record.id !== head.id)];
      assert.deepEqual(decoded, expected, '解码必须与原始完整提交逐字段一致');
      for (const record of decoded) {
        assert.equal(rebuilt[record.id], undefined, '每份修订只能落在一个正式楼层槽');
        rebuilt[record.id] = record;
      }
      if (next.history?.length) sawHistory = true;
      if (next.history?.some(record => record.operationsPrefix !== undefined)) sawPrefix = true;
      if (Array.isArray(next.dataPatch?.[0]) && next.dataPatch![0]!.length === 2) sawPatchShape = true;
      if (next.operations?.length && Array.isArray(next.operations[0]) && next.operations[0]!.length === 2) sawActionTuple = true;
    }
  }
  assert.ok(sawHistory && sawPrefix, '应覆盖同楼历史修订的共享前缀');
  assert.ok(sawPatchShape && sawActionTuple, '应实际使用动作正文和变更结构共享');
  assert.deepEqual(rebuilt, archive.commits, '完整归档可从格式4逐楼重建');
  const rebuiltArchive: Archive = { ...archive, commits: rebuilt };
  for (const commit of Object.values(archive.commits)) {
    assert.deepEqual(await restore(rebuiltArchive, commit.id), await restore(archive, commit.id));
  }
  assert.equal(JSON.stringify(file[0].chat_metadata.variables.solve), snapshotBefore, '编码不得改动当前完整快照');
  assert.equal(JSON.stringify(env.ctx.chatMetadata.variables.solve), liveSnapshotBefore, '宿主当前完整快照也保持不变');
  assert.deepEqual(archiveFromChat(file[0].chat_metadata, file.slice(1)), archive);
});

test('同楼历史修订只引用前面记录里完全相同的字段，解码保持原样且拒绝越界/冲突引用', () => {
  const root: Commit = {
    id: `commit_${uuid(0x101)}`, parentId: null, genesisId: `genesis_${uuid(1)}`, baseHash: sha('11'), stateHash: sha('12'), semantics: 'test',
    binding: { chatId: 'chat-1', messageId: `message_${uuid(0x10)}`, swipeId: `swipe_${uuid(0x20)}` },
    dataPatch: patch(1), enginePatch: [{ op: 'replace', path: '/engine/x', value: true }] as Commit['enginePatch'], actions: [action('commit-action')],
    opsDigest: sha('13'), feedback: [{ level: 'L1', code: 'C', message: 'm', block: 1 }], aliases: { old: 'new' }, textDigest: sha('14'),
  };
  const head: Commit = structuredClone(root);
  head.id = `commit_${uuid(0x102)}`; head.parentId = root.id;
  head.dataPatch = patch(9); head.actions = [action('head-action')]; head.feedback = []; head.aliases = {}; head.enginePatch = [];
  const first: Commit = structuredClone(head);
  first.id = `commit_${uuid(0x103)}`; first.parentId = head.id;
  first.dataPatch = patch(8); first.actions = [action('history-action')];
  first.enginePatch = [{ op: 'replace', path: '/engine/y', value: 2 }] as Commit['enginePatch'];
  first.feedback = [{ level: 'L2', code: 'D', message: 'n' }]; first.aliases = { former: 'current' };
  const second: Commit = structuredClone(first);
  second.id = `commit_${uuid(0x104)}`; second.parentId = first.id;
  // second 与 first 的 actions/dataPatch/enginePatch/feedback/aliases 全同，只有身份与父链不同。
  const records = [head, first, second];
  const storage = compactStorageV4(records);
  const floor = storeFloorV4(head, records, storage);
  assert.equal(floor.version, 4);
  assert.equal(floor.history!.length, 2);
  assert.ok(!JSON.stringify(floor).includes('"actionId"'), '动作身份与正文已拆开共享，不应重复保存完整动作对象');
  assert.equal(floor.history![1]!.operationsFrom, 1, '第二份历史应引用第一份历史的动作');
  assert.equal(floor.history![1]!.dataFrom, 1, '第二份历史应引用第一份历史的变更记录');
  assert.equal(floor.history![1]!.engineFrom, 1);
  assert.equal(floor.history![1]!.feedbackFrom, 1);
  assert.equal(floor.history![1]!.aliasFrom, 1);
  assert.deepEqual(readFloor(floor, ownerOf(head), storage), records);
  const baseline: AnyStoredFloor = JSON.parse(JSON.stringify(floor));
  const decode = (mutate: (value: any) => void) => { const value = structuredClone(baseline) as any; mutate(value); return value; };
  assert.throws(() => readFloor(decode(value => { value.operations[0][1] = 99; }), ownerOf(head), storage), /操作共享表引用无效/u);
  assert.throws(() => readFloor(decode(value => { value.dataPatch[0][0] = 99; }), ownerOf(head), storage), /变更共享表引用无效/u);
  assert.throws(() => readFloor(decode(value => { const record = value.history[0]; delete record.dataPatch; record.dataFrom = 2; }), ownerOf(head), storage), /历史共享记录引用越界/u);
  assert.throws(() => readFloor(decode(value => { value.history[0].operations = []; value.history[0].operationsFrom = 0; }), ownerOf(head), storage), /字段冲突/u);
  assert.throws(() => readFloor(decode(value => { value.dataFrom = 0; }), ownerOf(head), storage), /字段冲突|不能引用/u);
  assert.throws(() => readFloor(decode(value => { const record = value.history[0]; delete record.dataPatch; record.dataSame = 2; }), ownerOf(head), storage), /历史共享记录格式无效/u);
  const badBody = structuredClone(storage); (badBody.actionBodies as any)[0] = [];
  assert.throws(() => readFloor(baseline, ownerOf(head), badBody), /操作共享表条目无效/u);
  assert.throws(() => readFloor(decode(value => { value.version = 5; }), ownerOf(head), storage), /楼层正式记录格式无效/u);
  assert.throws(() => readFloor(baseline, ownerOf(head), compactStorage(records)), /楼层正式记录格式无效/u, '旧格式读者必须拒绝格式4，不能误读');
});

test('格式4体积明显小于格式3，重复操作正文与变更结构只存一份且读写往返一致', () => {
  const count = 1200, records: Commit[] = [];
  let previous = sha('0');
  for (let index = 0; index < count; index++) {
    const id = `commit_${uuid(0x1000 + index)}`, stateHash = sha((index + 1).toString(16));
    records.push({
      id, parentId: index ? `commit_${uuid(0x1000 + index - 1)}` : null, genesisId: `genesis_${uuid(1)}`, semantics: 'test',
      binding: { chatId: 'chat-1', messageId: `message_${uuid(0x2000 + index)}`, swipeId: `swipe_${uuid(0x3000 + index)}` },
      baseHash: previous, stateHash, actions: [action(`action-${index}`, 0)],
      dataPatch: [{ op: 'replace', path: '/items/e0/count', value: index + 1 }],
      enginePatch: [{ op: 'replace', path: '/engine/turn', value: index + 1 }],
      opsDigest: sha((0x5000 + index).toString(16)), feedback: [], aliases: { turn: String(index) }, textDigest: sha('ffff'),
    });
    previous = stateHash;
  }
  const storage3 = compactStorage(records), storage4 = compactStorageV4(records);
  const write3 = createFloorWriter(storage3), write4 = createFloorWriterV4(storage4);
  const floors3 = records.map(record => write3(record, [record])), floors4 = records.map(record => write4(record, [record]));
  const size3 = bytes(storage3) + floors3.reduce((sum, floor) => sum + bytes(floor), 0);
  const size4 = bytes(storage4) + floors4.reduce((sum, floor) => sum + bytes(floor), 0);
  assert.equal(storage4.actionBodies!.length, 1, '相同操作正文仅保留一份');
  assert.ok(storage4.patchShapes!.length <= 2, '相同操作/路径的变更结构仅保留一份（数据与引擎各一）');
  assert.ok(size4 < size3 * 0.75, `格式4应至少节省四分之一：${size4} vs ${size3}`);
  const started = performance.now();
  for (let index = 0; index < count; index++) {
    assert.deepEqual(readFloor(floors4[index]!, ownerOf(records[index]!), storage4), [records[index]]);
  }
  assert.ok(performance.now() - started < 5000, '读取格式4不应出现数量级退化');
});

test('格式2/3旧档仍按原逻辑解码，格式4存储只接受自己的楼层', () => {
  const root: Commit = {
    id: `commit_${uuid(0x7001)}`, parentId: null, genesisId: `genesis_${uuid(2)}`, baseHash: sha('21'), stateHash: sha('22'), semantics: 'legacy',
    binding: { chatId: 'chat-legacy', messageId: `message_${uuid(0x7002)}`, swipeId: `swipe_${uuid(0x7003)}` },
    dataPatch: patch(3), enginePatch: [], actions: [action('legacy-action')], opsDigest: sha('23'),
    feedback: [], aliases: {}, textDigest: sha('24'),
  };
  const old = JSON.parse(JSON.stringify({
    version: 2,
    commit: { id: root.id, parentId: null, context: 0, baseHash: root.baseHash, stateHash: root.stateHash, opsDigest: root.opsDigest, textDigest: root.textDigest },
    operations: root.actions, dataPatch: root.dataPatch,
  }));
  const storage2: ReadableStorage = { version: 2, contexts: [{ genesisId: root.genesisId, semantics: root.semantics, chatId: root.binding.chatId }] };
  assert.deepEqual(readFloor(old, ownerOf(root), storage2), [root]);
  const modern = compactStorage([root]), floor3 = createFloorWriter(modern)(root, [root]);
  assert.equal(floor3.version, 3);
  assert.deepEqual(readFloor(floor3, ownerOf(root), modern), [root]);
  const storage4: StorageV4 = compactStorageV4([root]), floor4 = storeFloorV4(root, [root], storage4);
  assert.throws(() => readFloor(floor4, ownerOf(root), modern), /楼层正式记录格式无效/u);
  assert.throws(() => readFloor(floor3, ownerOf(root), storage4), /楼层正式记录格式无效/u);
});

test('格式4记录被篡改时校验失败，不写回也不改动原归档', async () => {
  const env = await hostEnvironment();
  const c = await attachSillyTavern(env.def, () => env.ctx, { cache: false }, env.fetcher);
  env.addReply();
  await c.processMessage(1);
  await c.submit({ $inc: { '@alice.hp': -1 } }, { actionId: 'fixed-a' });
  await c.submit({ $inc: { '@alice.hp': -1 } }, { actionId: 'fixed-b' });
  const archive = c.runtime.archive;
  c.dispose();
  const storage = compactStorageV4(Object.values(archive.commits));
  const writer = createFloorWriterV4(storage), grouped = commitsByOwner(archive);
  const rebuilt: Record<string, Commit> = {};
  let floor: AnyStoredFloor | undefined, owner: { messageId: string; swipeId: string } | undefined;
  for (const record of Object.values(archive.commits)) {
    const records = grouped.get(headKey(record.binding)) ?? [record];
    const next = writer(record, records);
    for (const item of readFloor(next, ownerOf(record), storage)) rebuilt[item.id] = item;
    if (records.length > 1) { floor = next; owner = ownerOf(record); }
  }
  assert.ok(floor && owner, '应存在带历史修订的楼层');
  const rebuiltArchive: Archive = { ...archive, commits: rebuilt };
  for (const record of Object.values(archive.commits)) assert.deepEqual(await restore(rebuiltArchive, record.id), await restore(archive, record.id));
  const original = JSON.stringify(archive);
  const tamperedStorage = structuredClone(storage);
  (tamperedStorage.actionBodies![0] as any).operations = { $inc: { '@alice.hp': -99 } };
  const decoded: Record<string, Commit> = {};
  for (const record of Object.values(archive.commits)) {
    const records = grouped.get(headKey(record.binding)) ?? [record];
    for (const item of readFloor(writer(record, records), ownerOf(record), tamperedStorage)) decoded[item.id] = item;
  }
  const tamperedArchive: Archive = { ...archive, commits: decoded };
  let rejected = false;
  for (const commit of Object.values(decoded)) {
    try { await restore(tamperedArchive, commit.id); }
    catch (error) { rejected = true; assert.match(String(error), /修改|不一致|哈希|校验/u); break; }
  }
  assert.ok(rejected, '篡改共享正文后校验必须失败');
  assert.equal(JSON.stringify(archive), original, '篡改只让校验失败，不得改动原归档');
});

test('显式选择 storageVersion:4 才写入格式4，冷启动可恢复同一归档且当前快照仍完整', async () => {
  const env = await hostEnvironment();
  let c = await attachSillyTavern(env.def, () => env.ctx, { cache: false, storageVersion: 4 }, env.fetcher);
  env.addReply('{"$inc":{"@alice.hp":-1}}');
  await c.processMessage(1);
  await c.submit({ $inc: { '@alice.hp': -1 } }, { actionId: 'e2e-a' });
  await c.submit({ $inc: { '@alice.hp': -1 } }, { actionId: 'e2e-b' });
  const archive = c.runtime.archive;
  const file = env.files.get(env.ctx.chatId)!;
  assert.equal(file[0].chat_metadata.solve.storage.version, 4);
  const floors = file.slice(1).flatMap(message => (message.variables ?? []).map((item: any) => item?.solve)).filter(Boolean);
  assert.ok(floors.length > 0 && floors.every(floor => floor.version === 4));
  assert.deepEqual(archiveFromChat(file[0].chat_metadata, file.slice(1)), archive, '格式4保存后可按完整归档读回');
  const snapshot = file[0].chat_metadata.variables.solve;
  assert.equal(snapshot.headId, c.runtime.headId);
  assert.equal(snapshot.data.characters.alice.hp, c.getValue('@alice.hp'));
  assert.ok(snapshot.engineState && typeof snapshot.engineState === 'object', '当前完整快照仍是完整状态而非差分');
  c.dispose();
  env.switchChat(env.ctx.chatId);
  c = await attachSillyTavern(env.def, () => env.ctx, { cache: false, storageVersion: 4 }, env.fetcher);
  assert.deepEqual(c.runtime.archive, archive, '冷启动读取格式4得到同一归档');
  const disk = env.files.get(env.ctx.chatId)!;
  const decoded = archiveFromChat(disk[0].chat_metadata, disk.slice(1))!;
  for (const commit of Object.values(archive.commits)) {
    assert.deepEqual(await restore(decoded, commit.id), await restore(archive, commit.id));
  }
  c.dispose();
});
