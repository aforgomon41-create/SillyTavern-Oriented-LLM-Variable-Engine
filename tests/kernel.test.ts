import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { indexedDB } from 'fake-indexeddb';
import { z } from 'zod';
import {
  IndexedDbCache,
  SolveCore,
  VERSION,
  buildCommit,
  compile,
  createArchive,
  restore,
} from '../src/kernel-engine.js';
import { archiveFromChat } from '../src/host/sillytavern.js';
import { installKernel, KERNEL_FULL_HOOK, KERNEL_REGISTRY_KEY } from '../src/host/kernel.js';
import { installRuntime } from '../src/host/install.js';
import { getKernelUpdateStatus, loadSolveKernel } from '../src/kernel-loader.js';
import { createKernelZodPlugin, FORBIDDEN_KERNEL_INPUTS } from '../scripts/kernel-build-plugin.mjs';
import type { HostContext } from '../src/host/sillytavern.js';
import type { Definition } from '../src/types.js';

const KAMI_OPTIONS = {
  kind: 'external' as const,
  scope: 'all-chats' as const,
  macroPrefix: false as const,
  blockTags: false as const,
  waitBeforeRequest: false,
  toastWarnings: false,
  enableGate: false,
  enableStatusBar: false,
  enableLauncher: false,
  cache: false as const,
};

function makeSolveDef(id = 'solve-ns-test'): Definition {
  return {
    id,
    version: '1.0.0',
    schema: z.object({
      hp: z.number().min(0).max(100).default(100),
      note: z.string().default('ok'),
    }),
    initialData: {},
  };
}

function makeKamiDef(id = 'kami-ns-test'): Definition {
  return {
    id,
    version: '1.0.0',
    schema: z.object({
      narrative: z.object({ scene: z.string().default('hall') }).default({ scene: 'hall' }),
      visual: z.object({ tags: z.string().default('1girl, solo') }).default({ tags: '1girl, solo' }),
    }),
    internal: ['visual'],
    initialData: {},
  };
}

function makeHostEnv() {
  const files = new Map<string, any[]>();
  const macros = new Map<string, any>();
  const handlers = new Map<string, Set<(...args: any[]) => unknown>>();
  const hooks: ((text: string) => string)[] = [];
  const toasts: Array<{ level: string; msg: string }> = [];
  let getCount = 0;
  let saveCount = 0;
  let genCount = 0;
  let saveDelayMs = 0;
  let saveGate: Promise<void> | undefined;
  let onGet: ((body: any) => void | Promise<void>) | undefined;

  const ctx: HostContext = {
    chatId: 'dual-chat-1',
    characterId: 0,
    groupId: null,
    characters: [
      { name: 'Alice', avatar: 'alice.png' },
      { name: 'Bob', avatar: 'bob.png' },
    ],
    chat: [{ mes: '开场白', extra: { thirdParty: 'greet-keep' } }],
    chatMetadata: { integrity: 'host-ok', thirdPartyMeta: { kept: true } },
    getRequestHeaders: () => ({}),
    updateChatMetadata: m => { ctx.chatMetadata = m; },
    macros: {
      registry: {
        registerMacro: (name: string, opts: any) => { macros.set(name, opts); return opts; },
        unregisterMacro: (name: string) => macros.delete(name),
      },
    },
    messageFormatter: {
      addHook: fn => { hooks.push(text => fn(text, {})); },
    },
    eventTypes: {
      GENERATION_STARTED: 'start',
      GENERATION_ENDED: 'end',
      GENERATION_STOPPED: 'stop',
      MESSAGE_SWIPED: 'swipe',
      MESSAGE_SWIPE_DELETED: 'swipeDeleted',
      CHAT_CHANGED: 'chat',
      MESSAGE_EDITED: 'edit',
      MESSAGE_DELETED: 'delete',
    },
    eventSource: {
      on: (name, fn) => {
        if (!handlers.has(name)) handlers.set(name, new Set());
        handlers.get(name)!.add(fn);
      },
      makeLast: (name, fn) => {
        if (!handlers.has(name)) handlers.set(name, new Set());
        handlers.get(name)!.add(fn);
      },
      removeListener: (name, fn) => { handlers.get(name)?.delete(fn); },
    },
  };

  const baseFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : 'url' in input ? input.url : input.href;
    const url = new URL(rawUrl, 'http://localhost:11451');
    if (url.pathname === '/version') return Response.json({ pkgVersion: '1.19.0' });
    if (url.pathname.startsWith('/api/backends/chat-completions/generate')) {
      genCount++;
      return Response.json({ ok: true });
    }
    const req = new Request(typeof input === 'object' && 'clone' in input ? input.clone() : url, init);
    const bytes = Buffer.from(await req.arrayBuffer());
    const text = req.headers.get('content-encoding') === 'gzip'
      ? (await import('node:zlib')).gunzipSync(bytes).toString('utf8')
      : bytes.toString('utf8');
    const body = text ? JSON.parse(text) : {};
    if (url.pathname === '/api/chats/get') {
      getCount++;
      if (onGet) await onGet(body);
      return Response.json(files.get(body.file_name) ?? {});
    }
    if (url.pathname === '/api/chats/save') {
      saveCount++;
      if (saveGate) await saveGate;
      if (saveDelayMs > 0) await new Promise(r => setTimeout(r, saveDelayMs));
      files.set(body.file_name, structuredClone(body.chat));
      return Response.json({ ok: true });
    }
    throw new Error(`未知请求: ${url.pathname}`);
  }) as typeof fetch;

  const scope: any = {
    SillyTavern: { getContext: () => ctx },
    location: new URL('http://localhost:11451/'),
    fetch: baseFetch,
    crypto,
    toastr: {
      warning: (msg: string) => toasts.push({ level: 'warning', msg }),
      info: (msg: string) => toasts.push({ level: 'info', msg }),
      error: (msg: string) => toasts.push({ level: 'error', msg }),
      clear: () => {},
    },
  };

  const emit = async (name: string, ...args: any[]) => {
    for (const handler of [...handlers.get(name) ?? []]) await handler(...args);
  };
  const waitIdle = async () => { await new Promise(r => setTimeout(r, 20)); };

  return {
    ctx, scope, baseFetch, files, macros, handlers, hooks, toasts, emit, waitIdle,
    stats: () => ({ getCount, saveCount, genCount }),
    resetStats: () => { getCount = 0; saveCount = 0; genCount = 0; },
    setSaveDelay: (ms: number) => { saveDelayMs = ms; },
    setSaveGate: (p: Promise<void> | undefined) => { saveGate = p; },
    setOnGet: (fn: ((body: any) => void | Promise<void>) | undefined) => { onGet = fn; },
  };
}

const idbReq = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

async function readStoreKeys(dbName: string, storeName: string): Promise<string[]> {
  const db = await idbReq(indexedDB.open(dbName, 2));
  try {
    const tx = db.transaction(storeName, 'readonly');
    const keys = await idbReq(tx.objectStore(storeName).getAllKeys());
    return keys.map(String).sort();
  } finally {
    db.close();
  }
}

test('两个命名空间联合修改只写一次，重复提交幂等，过期提交不覆盖', async () => {
  const env = makeHostEnv(), kernel = installKernel({ scope: env.scope });
  const solve = kernel.openNamespace('solve', { kind: 'native', cache: false });
  const kami = kernel.openNamespace('kami', KAMI_OPTIONS);
  try {
    await solve.sessions.register(makeSolveDef(), { characters: ['alice.png'], attach: { cache: false } });
    await kami.sessions.register(makeKamiDef(), { attach: { cache: false } });
    const a = solve.controller!, b = kami.controller!;
    const changes = {
      solve: { expectedHead: a.runtime.headId, operations: { $inc: { hp: -5 } } },
      kami: { expectedHead: b.runtime.headId, operations: { $set: { 'narrative.scene': 'gate' } } },
    };
    env.resetStats();
    const commits = await kernel.submitTogether(changes, 'joint-1');
    assert.equal(a.getValue('hp'), 95);
    assert.equal(b.getValue('narrative.scene'), 'gate');
    assert.ok(env.ctx.chat[0]!.mes.includes('joint-1'));
    assert.equal((await kernel.submitTogether(changes, 'joint-1')).solve!.id, commits.solve!.id);
    await assert.rejects(kernel.submitTogether(changes, 'joint-2'), { code: 'HEAD_CHANGED' });
    assert.equal(env.stats().saveCount, 1);
    await a.refresh(); await b.refresh();
    assert.equal(a.getValue('hp'), 95);
    assert.equal(b.getValue('narrative.scene'), 'gate');
  } finally { await kami.dispose(); await solve.dispose(); }
});

test('联合写入有一方无法准备时不写入，不留下可拆分重试的半份草稿', async () => {
  const env = makeHostEnv(), kernel = installKernel({ scope: env.scope });
  const a = kernel.openNamespace('left', KAMI_OPTIONS), b = kernel.openNamespace('right', KAMI_OPTIONS);
  try {
    await a.sessions.register(makeSolveDef('left-card'), { attach: { cache: false } });
    await b.sessions.register(makeSolveDef('right-card'), { attach: { cache: false } });
    const x = a.controller!, y = b.controller!;
    env.resetStats();
    await assert.rejects(kernel.submitTogether({
      left: { expectedHead: x.runtime.headId, operations: { $inc: { hp: -5 } } },
      right: { expectedHead: y.runtime.headId, operations: { $set: { note: 'a'.repeat(1_000_001) } } },
    }, 'joint-too-large'), { code: 'OPERATIONS_TOO_LARGE' });
    assert.equal(env.stats().saveCount, 0);
    assert.equal(x.getPending().length + y.getPending().length, 0);
    await x.refresh(); await y.refresh();
    assert.equal(x.getValue('hp'), 100);
    assert.equal(y.getValue('note'), 'ok');
  } finally { await a.dispose(); await b.dispose(); }
});

async function cacheFixture(id: string) {
  const core = new SolveCore(await compile({
    id,
    version: '1',
    schema: z.object({ hp: z.number() }),
    initialData: { hp: 100 },
  }));
  const { archive, headId } = await createArchive(core, { chatId: 'same-chat', messageId: 'root', swipeId: '0' });
  return { archive, headId, state: await restore(archive, headId) };
}

test('1. 无 UI 依赖与体积 / manifest 守卫', async () => {
  const require = createRequire(resolve('package.json'));
  const esbuild = require('esbuild') as typeof import('esbuild');
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  const banner = `/*! SOLVE ${pkg.version} | Copyright 2026 aforgomon41-create and SOLVE contributors | SPDX-License-Identifier: AGPL-3.0-only | Source: SOURCE_CODE.zip included in release packages | Project: https://github.com/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine | See LICENSE and THIRD_PARTY_NOTICES.txt. */`;
  const zodStats = { locales: 0, external: 0, jsonSchema: 0 };
  const kernelBuild = await esbuild.build({
    entryPoints: ['src/kernel-entry.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    write: false,
    metafile: true,
    outfile: 'kernel.min.js',
    banner: { js: banner },
    plugins: [createKernelZodPlugin(process.cwd(), zodStats)],
  });
  assert.ok(zodStats.locales > 0 && zodStats.external > 0, 'kernel-trim-zod 插件必须命中 zod 内部路径');
  const inputs = Object.keys(kernelBuild.metafile!.inputs).map(p => p.replaceAll('\\', '/'));
  const offending = inputs.filter(input => FORBIDDEN_KERNEL_INPUTS.some(pattern => input.includes(pattern)));
  assert.deepEqual(offending, [], `kernel.min.js 混入禁入依赖/源码：${offending.join(', ')}`);
  const kernelBytes = kernelBuild.outputFiles![0]!.contents;
  const kernelGzip = gzipSync(kernelBytes).length;
  assert.ok(kernelGzip <= 512 * 1024, `kernel.min.js gzip 超限：${kernelGzip} B > 524288 B`);

  const loaderBuild = await esbuild.build({
    entryPoints: ['src/kernel-loader.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    write: false,
    metafile: true,
    outfile: 'kernel-loader.min.js',
  });
  const loaderGzip = gzipSync(loaderBuild.outputFiles![0]!.contents).length;
  assert.ok(loaderGzip <= 4 * 1024, `kernel-loader.min.js gzip 超限：${loaderGzip} B > 4096 B`);

  if (existsSync('dist/kernel.min.js') && existsSync('dist/kernel-manifest.json')) {
    const distBuf = await readFile('dist/kernel.min.js');
    const manifest = JSON.parse(await readFile('dist/kernel-manifest.json', 'utf8'));
    assert.equal(manifest.abiVersion, 1);
    assert.equal(manifest.version, VERSION);
    assert.equal(manifest.bytes, distBuf.length);
    assert.equal(manifest.gzipBytes, gzipSync(distBuf).length);
    assert.equal(manifest.sha256, createHash('sha256').update(distBuf).digest('hex'));
  }
});

test('2. 双命名空间并发写入与保存回读', async () => {
  const env = makeHostEnv();
  const solveApi = installRuntime({ scope: env.scope, native: true });
  const kernel = env.scope[KERNEL_REGISTRY_KEY];
  const kamiLease = kernel.openNamespace('kami', KAMI_OPTIONS);

  await solveApi.register(makeSolveDef(), { characters: ['alice.png'], attach: { cache: false } });
  await kamiLease.sessions.register(makeKamiDef(), { attach: { cache: false } });
  await kamiLease.sessions.settled();

  const solveCtrl = solveApi.controller!;
  const kamiCtrl = kamiLease.controller!;
  assert.ok(solveCtrl && kamiCtrl && solveCtrl !== kamiCtrl);

  // Add an assistant reply with an in-band block and foreign extra/variable fields
  env.ctx.chat.push({
    mes: '你好，冒险者。<solve_operate>{"$inc":{"hp":-5}}</solve_operate>',
    extra: { foreignExtra: 'keep-me' },
    swipe_id: 0,
    swipes: ['你好，冒险者。<solve_operate>{"$inc":{"hp":-5}}</solve_operate>'],
    swipe_info: [{ extra: { foreignSwipeExtra: 'keep-swipe' } }],
    variables: [{ foreignVar: 42 }],
  });
  await solveCtrl.processMessage(1);
  // Concurrent submissions across both namespaces serialize cleanly on solve-kernel:<chatId>
  await Promise.all([
    solveCtrl.submit({ $inc: { hp: -15 } }, { index: 1 }),
    kamiCtrl.submit({ $set: { 'narrative.scene': 'tavern', 'visual.tags': '1girl, tavern' } }, { index: 1 }),
  ]);
  await Promise.all([
    solveCtrl.submit({ $set: { note: 'second' } }, { index: 1 }),
    kamiCtrl.submit({ $set: { 'narrative.scene': 'forest' } }, { index: 1 }),
  ]);

  assert.equal(solveCtrl.getValue('hp'), 80);
  assert.equal(solveCtrl.getValue('note'), 'second');
  assert.equal(kamiCtrl.getValue('narrative.scene'), 'forest');
  assert.equal(kamiCtrl.getValue('visual.tags'), '1girl, tavern');
  // Headless namespace never leaked its data into solve or into message text
  assert.equal(env.ctx.chat[1]!.mes.includes('tavern'), false);
  assert.equal(env.ctx.chat[1]!.mes.includes('forest'), false);
  assert.equal(env.ctx.chat[1]!.extra!.foreignExtra, 'keep-me');
  assert.equal(env.ctx.chat[1]!.swipe_info![0]!.extra!.foreignSwipeExtra, 'keep-swipe');
  assert.equal(env.ctx.chat[1]!.variables![0]!.foreignVar, 42);
  assert.equal(env.ctx.chatMetadata.thirdPartyMeta.kept, true);

  // Re-binding an already-bound floor preserves format-3 compact ref
  assert.ok(env.ctx.chat[1]!.extra!.solve.ref, 'floor 1 should have compact format-3 ref');
  solveCtrl.adapter.binding(1);
  assert.ok(env.ctx.chat[1]!.extra!.solve.ref, 'adapter.binding() must preserve compact format-3 ref');

  // Native /api/chats/save (JSON and gzip) preserves both namespaces and foreign fields
  const nativeBody = JSON.stringify({
    file_name: env.ctx.chatId,
    avatar_url: 'alice.png',
    ch_name: 'Alice',
    force: false,
    chat: [{ chat_metadata: env.ctx.chatMetadata }, ...env.ctx.chat],
  });
  const jsonRes = await env.scope.fetch('/api/chats/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: nativeBody,
  });
  assert.equal(jsonRes.ok, true);
  const gzipRes = await env.scope.fetch('/api/chats/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body: new Blob([gzipSync(nativeBody)]),
  });
  assert.equal(gzipRes.ok, true);

  const disk = env.files.get(env.ctx.chatId)!;
  const solveDisk = archiveFromChat(disk[0].chat_metadata, disk.slice(1), 'solve')!;
  const kamiDisk = archiveFromChat(disk[0].chat_metadata, disk.slice(1), 'kami')!;
  assert.equal((await restore(solveDisk, Object.values(solveDisk.heads).at(-1)!)).data.hp, 80);
  assert.equal(((await restore(kamiDisk, Object.values(kamiDisk.heads).at(-1)!)).data.narrative as any).scene, 'forest');
  assert.equal(disk[0].chat_metadata.thirdPartyMeta.kept, true);
  assert.equal(disk[2].extra.foreignExtra, 'keep-me');
  assert.equal(disk[2].swipe_info[0].extra.foreignSwipeExtra, 'keep-swipe');
  assert.equal(disk[2].variables[0].foreignVar, 42);

  // Unbound chat and group chat remain strictly non-blocking
  const unboundRes = await env.scope.fetch('/api/chats/save', {
    method: 'POST',
    body: JSON.stringify({ file_name: 'other-chat', avatar_url: 'alice.png', chat: [{ chat_metadata: {} }, { mes: 'plain' }] }),
  });
  assert.equal(unboundRes.ok, true);
  const groupRes = await env.scope.fetch('/api/chats/save', {
    method: 'POST',
    body: JSON.stringify({ file_name: env.ctx.chatId, avatar_url: 'alice.png', is_group: true, chat: [{ chat_metadata: {} }, { mes: 'group' }] }),
  });
  assert.equal(groupRes.ok, true);

  // Switching chat mid-native-save must NOT throw STALE_BINDING or block the tavern save
  const origChatId = env.ctx.chatId;
  env.setOnGet(() => { env.ctx.chatId = 'other-switched-chat'; });
  try {
    const switchRes = await env.scope.fetch('/api/chats/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: nativeBody,
    });
    assert.equal(switchRes.ok, true);
  } finally {
    env.setOnGet(undefined);
    env.ctx.chatId = origChatId;
  }

  // An uncommitted sibling binding() stub on a new message must not leak to disk when 'kami' saves
  env.ctx.chat.push({
    mes: '新楼层',
    extra: { solve: { messageId: 'stub', swipeId: 'stub', nativeIndex: 0 } },
    swipe_id: 0,
    swipes: ['新楼层'],
    swipe_info: [{ extra: {} }],
    variables: [{}],
  });
  await kamiCtrl.submit({ $set: { 'narrative.scene': 'ruins' } }, { index: 2 });
  const diskAfterKami = env.files.get(env.ctx.chatId)!;
  assert.equal(diskAfterKami[3].extra?.solve, undefined, 'uncommitted sibling format-3 stub must not leak to disk');

  // Untainted sole-greeting overwrite that clears 'kami' commits must be rejected with ARCHIVE_OWNERSHIP (marks controller dirty)
  const wipingBody = JSON.stringify({
    file_name: env.ctx.chatId,
    avatar_url: 'alice.png',
    ch_name: 'Alice',
    force: false,
    chat: [{ chat_metadata: { ...env.ctx.chatMetadata, tainted: false, kami: { ...env.ctx.chatMetadata.kami } } }, { mes: '开场白', extra: {} }],
  });
  await assert.rejects(
    () => env.scope.fetch('/api/chats/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: wipingBody }),
    (err: any) => err?.code === 'ARCHIVE_OWNERSHIP',
  );

  await kamiLease.dispose();
  solveApi.uninstall();
});

test('3. 双命名空间 Swipe 切换与单次位移删除', async () => {
  const env = makeHostEnv();
  const solveApi = installRuntime({ scope: env.scope, native: true });
  const kernel = env.scope[KERNEL_REGISTRY_KEY];
  const kamiLease = kernel.openNamespace('kami', KAMI_OPTIONS);

  await solveApi.register(makeSolveDef(), { characters: ['alice.png'], attach: { cache: false } });
  await kamiLease.sessions.register(makeKamiDef(), { attach: { cache: false } });
  await kamiLease.sessions.settled();

  // Only ONE shared MESSAGE_SWIPE_DELETED listener on eventSource
  assert.equal(env.handlers.get('swipeDeleted')?.size, 1);

  const solveCtrl = solveApi.controller!;
  const kamiCtrl = kamiLease.controller!;
  const msg: any = {
    mes: 's0<solve_operate>{"$inc":{"hp":-10}}</solve_operate>',
    swipe_id: 0,
    swipes: ['s0<solve_operate>{"$inc":{"hp":-10}}</solve_operate>'],
    swipe_info: [{ extra: {} }],
    extra: {},
    variables: [{ thirdParty: 'tp-0' }],
  };
  env.ctx.chat.push(msg);

  // Commit swipe 0
  await solveCtrl.processMessage(1);
  await kamiCtrl.submit({ $set: { 'narrative.scene': 's0-scene' } }, { index: 1 });
  const solveHead0 = msg.extra.solve.headId;
  const kamiHead0 = msg.extra.kami.headId;

  // Create and commit swipe 1
  msg.swipe_id = 1;
  msg.swipes.push('s1<solve_operate>{"$inc":{"hp":-25}}</solve_operate>');
  msg.swipe_info.push({ extra: {} });
  msg.variables.push({ thirdParty: 'tp-1' });
  msg.mes = msg.swipes[1];
  msg.extra = {};
  await env.emit('swipe', 1);
  await solveCtrl.processMessage(1);
  await kamiCtrl.submit({ $set: { 'narrative.scene': 's1-scene' } }, { index: 1 });

  // Create and commit swipe 2
  msg.swipe_id = 2;
  msg.swipes.push('s2<solve_operate>{"$inc":{"hp":-40}}</solve_operate>');
  msg.swipe_info.push({ extra: {} });
  msg.variables.push({ thirdParty: 'tp-2' });
  msg.mes = msg.swipes[2];
  msg.extra = {};
  await env.emit('swipe', 1);
  await solveCtrl.processMessage(1);
  await kamiCtrl.submit({ $set: { 'narrative.scene': 's2-scene' } }, { index: 1 });
  const solveHead2 = msg.extra.solve.headId;
  const kamiHead2 = msg.extra.kami.headId;

  // Verify switching back to swipe 0 restores both namespaces cleanly
  msg.swipe_id = 0;
  msg.mes = msg.swipes[0];
  msg.extra = structuredClone(msg.swipe_info[0].extra);
  await env.emit('swipe', 1);
  assert.equal(solveCtrl.getValue('hp'), 90);
  assert.equal(kamiCtrl.getValue('narrative.scene'), 's0-scene');

  // Simulate SillyTavern deleting swipeId=1 (variables still length 3, swipes/swipe_info already spliced to length 2)
  msg.swipes.splice(1, 1);
  msg.swipe_info.splice(1, 1);
  msg.swipe_id = 1;
  assert.equal(msg.variables.length, 3);
  await env.emit('swipeDeleted', { messageId: 1, swipeId: 1, newSwipeId: 1 });
  await env.waitIdle();

  // message.variables MUST have shifted EXACTLY ONCE (3 -> 2)
  assert.equal(msg.variables.length, 2);
  assert.equal(msg.variables[0].thirdParty, 'tp-0');
  assert.equal(msg.variables[1].thirdParty, 'tp-2');
  assert.equal(msg.swipe_info[0].extra.solve.headId, solveHead0);
  assert.equal(msg.swipe_info[0].extra.solve.nativeIndex, 0);
  assert.equal(msg.swipe_info[1].extra.solve.headId, solveHead2);
  assert.equal(msg.swipe_info[1].extra.solve.nativeIndex, 1);
  assert.equal(msg.swipe_info[0].extra.kami.headId, kamiHead0);
  assert.equal(msg.swipe_info[0].extra.kami.nativeIndex, 0);
  assert.equal(msg.swipe_info[1].extra.kami.headId, kamiHead2);
  assert.equal(msg.swipe_info[1].extra.kami.nativeIndex, 1);
  assert.equal(msg.extra.solve.headId, solveHead2);
  assert.equal(msg.extra.kami.headId, kamiHead2);
  assert.ok(msg.swipe_info[0].extra.solve.ref, 'surviving solve swipe_info[0] keeps format-3 ref');
  assert.ok(msg.swipe_info[1].extra.kami.ref, 'surviving kami swipe_info[1] keeps format-3 ref');
  assert.ok(msg.extra.solve.ref, 'selected solve extra keeps format-3 ref');
  assert.ok(msg.extra.kami.ref, 'selected kami extra keeps format-3 ref');
  assert.equal(solveCtrl.getValue('hp'), 60);
  assert.equal(kamiCtrl.getValue('narrative.scene'), 's2-scene');

  await kamiLease.dispose();
  solveApi.uninstall();
});

test('4. 双顺序启动竞态与 upgradeToFull', async () => {
  // Order A: Full SOLVE starts first, external Loader reuses with 0 fetches
  const envA = makeHostEnv();
  const fullA = installRuntime({ scope: envA.scope, native: true });
  let loaderFetches = 0;
  const loaderKernelA = await loadSolveKernel({
    scope: envA.scope,
    fetcher: (async () => { loaderFetches++; throw new Error('should not fetch'); }) as typeof fetch,
  });
  assert.equal(loaderFetches, 0);
  assert.equal(loaderKernelA, envA.scope[KERNEL_REGISTRY_KEY]);
  const kamiA = loaderKernelA.openNamespace('kami', KAMI_OPTIONS);
  await fullA.register(makeSolveDef(), { characters: ['alice.png'], attach: { cache: false } });
  await kamiA.sessions.register(makeKamiDef(), { attach: { cache: false } });
  assert.equal(fullA.controller?.ready, true);
  assert.equal(kamiA.controller?.ready, true);
  await kamiA.dispose();
  fullA.uninstall();

  // Order B: Headless Kernel loads first and opens 'kami'; full SOLVE calls upgradeToFull in-place
  const envB = makeHostEnv();
  const kernelB = installKernel({ scope: envB.scope });
  const kamiCache = new IndexedDbCache(indexedDB, 'upgrade-cache-' + crypto.randomUUID(), {}, 'kami');
  const kamiB = kernelB.openNamespace('kami', { ...KAMI_OPTIONS, cache: kamiCache });
  await kamiB.sessions.register(makeKamiDef(), { attach: { cache: kamiCache } });
  const kamiCtrlBefore = kamiB.controller!;
  envB.ctx.chat.push({ mes: 'hi', extra: {}, swipe_id: 0, swipes: ['hi'], swipe_info: [{ extra: {} }], variables: [{}] });
  await kamiCtrlBefore.submit({ $set: { 'narrative.scene': 'castle' } }, { index: 1 });
  let hookCalls = 0;
  kernelB[KERNEL_FULL_HOOK] = () => { hookCalls++; };

  const fullB = installRuntime({ scope: envB.scope, native: true, debugger: { url: 'about:blank' } });
  // Repeating installRuntime must not tear down 'kami' or duplicate listeners
  const fullBAgain = installRuntime({ scope: envB.scope, native: true });
  assert.equal(fullBAgain, fullB);
  assert.equal(envB.scope[KERNEL_REGISTRY_KEY], kernelB);
  assert.equal(kernelB.isNative, true);
  assert.equal(kamiB.controller, kamiCtrlBefore);
  assert.equal(kamiB.controller!.isDisposed, false);
  assert.equal(kamiB.controller!.getValue('narrative.scene'), 'castle');
  assert.equal(hookCalls, 1, '重复调用 installRuntime 不得重复触发 previousHook');
  assert.equal(envB.handlers.get('swipeDeleted')?.size, 1);

  await fullB.register(makeSolveDef(), { characters: ['alice.png'], attach: { cache: false } });
  assert.equal(fullB.controller?.ready, true);
  assert.equal(kamiB.controller, kamiCtrlBefore);
  await kamiB.dispose();
  fullB.uninstall();
  kamiCache.close();

  // Order C: Concurrent loadSolveKernel calls coalesce through __SOLVE_KERNEL_LOADING__ and execute in host realm
  const makeLoaderScope = () => {
    const base = makeHostEnv().scope;
    const blobs = new Map<string, string>();
    let seq = 0;
    let scriptInjections = 0;
    const fakeKernel = { abiVersion: 1, abiMinor: 0, version: VERSION, openNamespace() {}, upgradeToFull() { return this; } };
    base.indexedDB = indexedDB;
    base.Blob = Blob;
    base.URL = {
      createObjectURL: (blob: Blob) => {
        const key = `blob:host-realm/${++seq}`;
        void blob.text().then(t => blobs.set(key, t));
        return key;
      },
      revokeObjectURL: (key: string) => { blobs.delete(key); },
    };
    base.document = {
      createElement: (tag: string) => ({
        tagName: tag.toUpperCase(),
        type: '',
        src: '',
        onload: undefined as (() => void) | undefined,
        onerror: undefined as (() => void) | undefined,
        remove() {},
      }),
      head: {
        append(el: any) {
          scriptInjections++;
          queueMicrotask(() => {
            if (blobs.has(el.src) || String(el.src).startsWith('blob:host-realm/')) {
              base[KERNEL_REGISTRY_KEY] = fakeKernel;
              el.onload?.();
            } else {
              el.onerror?.();
            }
          });
        },
      },
    };
    return { scope: base, fakeKernel, scriptInjections: () => scriptInjections };
  };

  const envC = makeLoaderScope();
  let manifestFetches = 0;
  const code = '/* kernel fixture */ export const ok = true;';
  const sha256 = createHash('sha256').update(code).digest('hex');
  const manifest = { abiVersion: 1, abiMinor: 0, version: VERSION, url: 'kernel.min.js', sha256, bytes: code.length, gzipBytes: 20, generatedAt: new Date().toISOString() };
  let releaseManifest!: () => void;
  const gate = new Promise<void>(r => { releaseManifest = r; });
  const coalesceFetch = (async (url: RequestInfo | URL) => {
    const s = String(url);
    if (s.endsWith('kernel-manifest.json')) {
      manifestFetches++;
      await gate;
      return Response.json(manifest);
    }
    return new Response(code, { status: 200, headers: { 'content-type': 'text/javascript' } });
  }) as typeof fetch;
  const sharedCacheDb = 'loader-c-' + crypto.randomUUID();
  const p1 = loadSolveKernel({ scope: envC.scope, sources: ['https://example.test/kernel-v1/'], fetcher: coalesceFetch, cacheDbName: sharedCacheDb });
  const p2 = loadSolveKernel({ scope: envC.scope, sources: ['https://example.test/kernel-v1/'], fetcher: coalesceFetch, cacheDbName: sharedCacheDb });
  assert.ok(envC.scope.__SOLVE_KERNEL_LOADING__);
  releaseManifest();
  const [k1, k2] = await Promise.all([p1, p2]);
  assert.equal(k1, envC.fakeKernel);
  assert.equal(getKernelUpdateStatus(envC.scope)?.running.sha256, sha256);
  assert.equal(k2, envC.fakeKernel);
  assert.equal(manifestFetches, 1, '并发 loadSolveKernel 必须合并为单次远端拉取');
  assert.equal(envC.scriptInjections(), 1, 'Kernel 必须通过 host document.head 注入一次');
  assert.equal(envC.scope.__SOLVE_KERNEL_LOADING__, undefined);

  // Offline IDB cache hit on a fresh scope with a throwing fetcher
  const envOffline = makeLoaderScope();
  let offlineFetches = 0;
  const offlineKernel = await loadSolveKernel({
    scope: envOffline.scope,
    sources: ['https://example.test/kernel-v1/'],
    cacheDbName: sharedCacheDb,
    fetcher: (async () => { offlineFetches++; throw new Error('offline'); }) as typeof fetch,
  });
  assert.equal(offlineKernel, envOffline.fakeKernel);
  assert.equal(getKernelUpdateStatus(envOffline.scope)?.source, 'cache');
  assert.equal(envOffline.scriptInjections(), 1);
  await new Promise(r => setTimeout(r, 15));

  // Cross-origin manifest URL & SHA-256 mismatch both fail over to secondary mirror
  const envFallback = makeLoaderScope();
  const hitSources: string[] = [];
  const fallbackKernel = await loadSolveKernel({
    scope: envFallback.scope,
    sources: [
      'https://cross.example/kernel-v1/',
      'https://badsha.example/kernel-v1/',
      'https://good.example/kernel-v1/',
    ],
    cacheDbName: 'loader-fb-' + crypto.randomUUID(),
    fetcher: (async (url: RequestInfo | URL) => {
      const s = String(url);
      hitSources.push(s);
      if (s.startsWith('https://cross.example/')) {
        return Response.json({ ...manifest, url: 'https://evil.example/kernel.min.js' });
      }
      if (s.startsWith('https://badsha.example/')) {
        if (s.endsWith('kernel-manifest.json')) return Response.json({ ...manifest, sha256: '0'.repeat(64) });
        return new Response(code, { status: 200 });
      }
      if (s.endsWith('kernel-manifest.json')) return Response.json(manifest);
      return new Response(code, { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(fallbackKernel, envFallback.fakeKernel);
  assert.equal(hitSources.some(s => s.startsWith('https://evil.example/')), false, '拒绝跨源 manifest url');
  assert.equal(hitSources.some(s => s.startsWith('https://good.example/kernel-v1/kernel.min.js')), true, '应回退到备用镜像');
});

test('5. ABI 握手与跨主版本 / 冲突校验', () => {
  // Same major, different version -> reuse without error
  const sameMajorScope: any = {
    __SOLVE_KERNEL__: { abiVersion: 1, abiMinor: 0, version: '1.99.0', upgradeToFull() { return this; } },
  };
  assert.equal(installKernel({ scope: sameMajorScope }).version, '1.99.0');

  // Cross-major -> throw KERNEL_ABI_INCOMPATIBLE with clear Chinese error
  const crossMajorScope: any = {
    __SOLVE_KERNEL__: { abiVersion: 2, abiMinor: 0, version: '2.0.0' },
  };
  assert.throws(
    () => installKernel({ scope: crossMajorScope }),
    (err: any) => err?.code === 'KERNEL_ABI_INCOMPATIBLE' && /不兼容/u.test(err.message) && /2\.0\.0/u.test(err.message) && /v1/u.test(err.message),
  );
  assert.throws(
    () => installRuntime({ scope: crossMajorScope }),
    (err: any) => err?.code === 'KERNEL_ABI_INCOMPATIBLE' && /不兼容/u.test(err.message),
  );

  // Non-handshake global SOLVE collision -> RUNTIME_COLLISION
  assert.throws(
    () => installKernel({ scope: { SOLVE: {} } }),
    (err: any) => err?.code === 'RUNTIME_COLLISION',
  );

  // Namespace conflicts: storageKey & blockTags
  const env = makeHostEnv();
  const kernel = installKernel({ scope: env.scope });
  const a = kernel.openNamespace('alpha', { storageKey: 'shared_slot', blockTags: { model: 'alpha_op', mutual: 'alpha_user' }, cache: false });
  assert.throws(
    () => kernel.openNamespace('beta', { storageKey: 'shared_slot', cache: false }),
    (err: any) => err?.code === 'NAMESPACE_STORAGE_CONFLICT',
  );
  assert.throws(
    () => kernel.openNamespace('gamma', { blockTags: { model: 'alpha_op' }, cache: false }),
    (err: any) => err?.code === 'BLOCK_TAG_CONFLICT',
  );
  assert.throws(
    () => kernel.openNamespace('alpha', { enableStatusBar: true, cache: false }),
    (err: any) => err?.code === 'NAMESPACE_OPTION_CONFLICT',
  );
  assert.throws(
    () => kernel.openNamespace('alpha', { enableLauncher: true, cache: false }),
    (err: any) => err?.code === 'NAMESPACE_OPTION_CONFLICT',
  );
  void a.dispose();
});

test('6. scope: all-chats 与无头零干扰验证', async () => {
  const env = makeHostEnv();
  const kernel = installKernel({ scope: env.scope }); // non-native
  const kamiLease = kernel.openNamespace('kami', KAMI_OPTIONS);
  await kamiLease.sessions.register(makeKamiDef(), { attach: { cache: false } });
  await kamiLease.sessions.settled();
  assert.equal(kamiLease.controller?.ready, true);
  assert.equal(env.macros.size, 0, 'macroPrefix: false 不得注册任何宏');
  await assert.rejects(() => kamiLease.sessions.turnOff(), (err: any) => err?.code === 'GATE_DISABLED');
  assert.equal(env.ctx.chatMetadata.kami_off, undefined);

  // Switch character -> auto-binds under all-chats
  env.ctx.characterId = 1;
  env.ctx.chatId = 'bob-chat';
  env.ctx.chat = [{ mes: 'Bob greeting', extra: {} }];
  env.ctx.chatMetadata = {};
  await env.emit('chat');
  await kamiLease.sessions.settled();
  assert.equal(kamiLease.controller?.boundChatId, 'bob-chat');
  assert.equal(kamiLease.controller?.ready, true);

  // Group chat remains unbound
  env.ctx.groupId = 'group-1';
  await env.emit('chat');
  await kamiLease.sessions.settled();
  assert.equal(kamiLease.sessions.getStatus().phase, 'unbound');
  env.ctx.groupId = null;
  await env.emit('chat');
  await kamiLease.sessions.settled();

  // Ambiguous same-priority all-chats definitions -> AMBIGUOUS_DEFINITION
  const envAmb = makeHostEnv();
  const kernelAmb = installKernel({ scope: envAmb.scope });
  const ambLease = kernelAmb.openNamespace('kami', KAMI_OPTIONS);
  await ambLease.sessions.register(makeKamiDef('def-a'), { attach: { cache: false } });
  await ambLease.sessions.register(makeKamiDef('def-b'), { attach: { cache: false } });
  envAmb.ctx.chatId = 'fresh-amb-chat';
  envAmb.ctx.chat = [{ mes: 'hi', extra: {} }];
  envAmb.ctx.chatMetadata = {};
  await ambLease.sessions.reconcile(true);
  await ambLease.sessions.settled();
  assert.equal(ambLease.sessions.getStatus().phase, 'error');
  assert.match(ambLease.sessions.getStatus().reason, /多个作者定义/u);
  await ambLease.dispose();

  // Zero-interference test while 'kami' is BUSY (blocked save)
  let releaseSave!: () => void;
  env.setSaveGate(new Promise<void>(r => { releaseSave = r; }));
  const pendingSubmit = kamiLease.controller!.submit({ $set: { 'narrative.scene': 'busy' } }, { index: 0 });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(kamiLease.controller!.busy, true);

  const chatPayload = [{ mes: '你好<solve_operate>[{"$set":{"hp":1}}]</solve_operate><solve_mutual_operate>[]</solve_mutual_operate>' }];
  const originalMes = chatPayload[0]!.mes;
  const t0 = performance.now();
  await env.scope.solve_generation_interceptor(chatPayload, 1000, () => { throw new Error('must not abort'); });
  const fetchRes = await env.scope.fetch('/api/backends/chat-completions/generate', { method: 'POST', body: '{}' });
  const elapsed = performance.now() - t0;
  assert.equal(fetchRes.ok, true);
  assert.ok(elapsed < 200, `无头命名空间忙态不得等待主对话请求（耗时 ${elapsed}ms）`);
  assert.equal(chatPayload[0]!.mes, originalMes, 'blockTags: false 不得改写正文');
  assert.equal(env.toasts.length, 0, 'toastWarnings: false 不得弹出任何 toastr');

  releaseSave();
  await pendingSubmit;

  // Headless namespace skips GENERATION_STARTED/ENDED side effects (no saveChat, no extra['kami'] stamp)
  let saveChatCalls = 0;
  env.ctx.saveChat = async () => { saveChatCalls++; };
  env.ctx.chat.push({ mes: '新故事回复', extra: {}, swipe_id: 0, swipes: ['新故事回复'], swipe_info: [{ extra: {} }], variables: [{}] });
  await env.emit('start', 'normal', {}, false);
  await env.emit('end');
  await env.waitIdle();
  assert.equal(saveChatCalls, 0, 'blockTags: false 不应触发冗余 saveChat()');
  assert.equal(env.ctx.chat.at(-1)!.extra?.kami, undefined, 'blockTags: false 不应在正文回复上写入空 extra[key]');
  await kamiLease.dispose();

  // waitBeforeRequest: false + custom blockTags must record REQUEST_UNTRACKED only once per intercept
  const envOnce = makeHostEnv();
  const kOnce = installKernel({ scope: envOnce.scope });
  const customLease = kOnce.openNamespace('custom_ns', {
    kind: 'external',
    scope: 'all-chats',
    macroPrefix: false,
    blockTags: { model: 'custom_op' },
    waitBeforeRequest: false,
    toastWarnings: false,
    enableGate: false,
    enableStatusBar: false,
    enableLauncher: false,
    cache: false,
  });
  await customLease.sessions.register(makeSolveDef('custom-def'), { attach: { cache: false } });
  await customLease.sessions.settled();
  // Make controller not ready so requestProblem() returns a problem
  customLease.controller!.handleSwipeDeletionError(new Error('needs check'));
  await envOnce.scope.solve_generation_interceptor([{ mes: 'hi<custom_op>{}</custom_op>' }], 1000, () => {});
  const untrackedCount = customLease.controller!.journal.read().filter(e => e.code === 'REQUEST_UNTRACKED').length;
  assert.equal(untrackedCount, 1, 'intercept 不得对非等待且带 blockTags 的命名空间重复记录 REQUEST_UNTRACKED');
  await customLease.dispose();

  // Default 'solve' preserves all 7 macros, promptText, hideBlocks, and toastWarnings
  const envS = makeHostEnv();
  const prevGlobalToastr = (globalThis as any).toastr;
  (globalThis as any).toastr = envS.scope.toastr;
  try {
    const solveApi = installRuntime({ scope: envS.scope });
    await solveApi.register(makeSolveDef(), { characters: ['alice.png'], attach: { cache: false } });
    assert.equal(envS.macros.size, 7);
    for (const name of ['solve_toon', 'solve_json', 'solve_val', 'solve_SOP', 'solve_schema', 'solve_guide', 'solve_feedback']) {
      assert.ok(envS.macros.has(name), `缺少宏 ${name}`);
    }
    const solveChat = [{ mes: '正文<solve_operate>{"$inc":{"hp":-1}}</solve_operate>' }];
    await envS.scope.solve_generation_interceptor(solveChat, 1000, () => {});
    assert.equal(solveChat[0]!.mes, '正文');
    assert.equal(envS.hooks[0]!('流式<solve_operate>{"a":1}'), '流式');
    // Force a not-ready state and verify 'solve' emits toastr.warning
    solveApi.controller!.handleSwipeDeletionError(new Error('solve needs check'));
    await envS.scope.solve_generation_interceptor([{ mes: 'next' }], 1000, () => {});
    assert.equal(envS.toasts.some(t => t.level === 'warning'), true, '默认 solve 命名空间仍应弹出警告 toast');
    solveApi.uninstall();
  } finally {
    if (prevGlobalToastr === undefined) delete (globalThis as any).toastr;
    else (globalThis as any).toastr = prevGlobalToastr;
  }
});

test('7. 单命名空间 dispose() 与 IndexedDbCache 清理隔离', async () => {
  // Lease disposal isolation & non-native full cleanup
  const env = makeHostEnv();
  const kernel = installKernel({ scope: env.scope }); // non-native
  const solveLease = kernel.openNamespace('solve', { cache: false });
  const kamiLease = kernel.openNamespace('kami', KAMI_OPTIONS);
  await solveLease.sessions.register(makeSolveDef(), { characters: ['alice.png'], attach: { cache: false } });
  await kamiLease.sessions.register(makeKamiDef(), { attach: { cache: false } });
  await kamiLease.sessions.settled();
  assert.equal(env.macros.size, 7);
  assert.equal(kernel.listNamespaces().length, 2);

  await kamiLease.dispose();
  // 'solve' stays completely intact
  assert.equal(env.macros.size, 7);
  assert.equal(solveLease.controller?.ready, true);
  assert.equal(kernel.listNamespaces().length, 1);
  assert.equal(kernel.listNamespaces()[0]!.namespace, 'solve');
  assert.equal(env.hooks[0]!('正文<solve_operate>{}'), '正文');

  // Disposing the last lease in non-native mode restores fetch & removes interceptor + swipe listener
  await solveLease.dispose();
  assert.equal(env.scope.fetch, env.baseFetch);
  assert.equal(env.scope.solve_generation_interceptor, undefined);
  assert.equal(env.handlers.get('swipeDeleted')?.size ?? 0, 0);

  // native: true + SOLVE.uninstall() cleanly disposes 'solve' while preserving 'kami'
  const envN = makeHostEnv();
  const solveNative = installRuntime({ scope: envN.scope, native: true });
  const kernelN = envN.scope[KERNEL_REGISTRY_KEY];
  const kamiNative = kernelN.openNamespace('kami', KAMI_OPTIONS);
  await solveNative.register(makeSolveDef(), { characters: ['alice.png'], attach: { cache: false } });
  await kamiNative.sessions.register(makeKamiDef(), { attach: { cache: false } });
  await kamiNative.sessions.settled();
  assert.equal(envN.macros.size, 7);
  solveNative.uninstall();
  assert.equal(kernelN.listNamespaces().some((n: any) => n.namespace === 'solve'), false, 'uninstall 后不得遗留孤儿 solve 命名空间');
  assert.equal(envN.macros.size, 0, 'uninstall 后应注销全部 solve 宏');
  assert.equal(kamiNative.controller?.ready, true, 'uninstall 不得中断兄弟命名空间 kami');
  await kamiNative.dispose();
  assert.equal(envN.scope.fetch, envN.baseFetch);
  assert.equal(envN.scope.solve_generation_interceptor, undefined);
  assert.equal(envN.handlers.get('swipeDeleted')?.size ?? 0, 0);

  // Multi-lease shared namespace: disposing one lease only unregisters its own owner registrations
  const envShared = makeHostEnv();
  const kernelShared = installKernel({ scope: envShared.scope });
  const l1 = kernelShared.openNamespace('shared', { macroPrefix: false, blockTags: false, cache: false });
  const l2 = kernelShared.openNamespace('shared', { macroPrefix: false, blockTags: false, cache: false });
  await l1.sessions.register(makeSolveDef('def-shared-a'), { characters: ['alice.png'], attach: { cache: false } });
  await l2.sessions.register(makeKamiDef('def-shared-b'), { characters: ['bob.png'], attach: { cache: false } });
  assert.equal(kernelShared.listNamespaces()[0]!.providerCount, 2);
  await l1.dispose();
  const afterL1 = kernelShared.listNamespaces();
  assert.equal(afterL1.length, 1);
  assert.equal(afterL1[0]!.providerCount, 1);
  const remainingIds = l2.sessions.getStatus().registered.map((r: any) => r.id);
  assert.deepEqual(remainingIds, ['def-shared-b']);
  await l2.dispose();
  assert.equal(kernelShared.listNamespaces().length, 0);

  // IndexedDbCache strict namespace key isolation & clearSnapshots() scoping
  const dbName = 'ns-cache-' + crypto.randomUUID();
  const solveCache = new IndexedDbCache(indexedDB, dbName, { maxSnapshots: 1 }, 'solve');
  const kamiCache = new IndexedDbCache(indexedDB, dbName, { maxSnapshots: 1 }, 'kami');
  const f1 = await cacheFixture('same-def-solve');
  const f2 = await cacheFixture('same-def-kami');
  // Force identical sessionId across both namespaces
  f2.archive.sessionId = f1.archive.sessionId;
  const sid = f1.archive.sessionId;

  await solveCache.put(f1.archive, f1.headId, f1.state);
  await kamiCache.put(f2.archive, f2.headId, f2.state);
  await solveCache.savePending(sid, [{ ns: 'solve' }]);
  await kamiCache.savePending(sid, [{ ns: 'kami' }]);

  // Verify raw IDB keys: 'solve' unprefixed, 'kami' prefixed
  assert.deepEqual(await readStoreKeys(dbName, 'snapshots'), [`kami:${sid}:${f2.headId}`, `${sid}:${f1.headId}`].sort());
  assert.deepEqual(await readStoreKeys(dbName, 'pending'), [`kami:${sid}`, sid].sort());

  // LRU eviction within 'kami' must NOT evict 'solve'
  const f2Next = structuredClone(f2.state);
  f2Next.data.hp = 50;
  const c2 = await buildCommit(f2.archive, f2.headId, f2.archive.commits[f2.headId]!.genesisId, f2.state, f2Next, { chatId: 'same-chat', messageId: 'm2', swipeId: '0' }, [], [], {}, '');
  f2.archive.commits[c2.id] = c2;
  await kamiCache.put(f2.archive, c2.id, f2Next);
  assert.equal((await solveCache.getStats()).snapshots, 1);
  assert.equal((await kamiCache.getStats()).snapshots, 1);
  await solveCache.restore(f1.archive, f1.headId);
  assert.equal(solveCache.lastRestoreSource, 'snapshot');

  // clearSnapshots() in 'kami' leaves 'solve' snapshots and both pending drafts intact
  await kamiCache.clearSnapshots();
  assert.equal((await kamiCache.getStats()).snapshots, 0);
  assert.equal((await solveCache.getStats()).snapshots, 1);
  assert.deepEqual(await solveCache.loadPending(sid), [{ ns: 'solve' }]);
  assert.deepEqual(await kamiCache.loadPending(sid), [{ ns: 'kami' }]);

  // clearSnapshots() in 'solve' leaves 'kami' snapshots & pending intact
  await kamiCache.put(f2.archive, c2.id, f2Next);
  await solveCache.clearSnapshots();
  assert.equal((await solveCache.getStats()).snapshots, 0);
  assert.equal((await kamiCache.getStats()).snapshots, 1);
  assert.deepEqual(await solveCache.loadPending(sid), [{ ns: 'solve' }]);
  assert.deepEqual(await kamiCache.loadPending(sid), [{ ns: 'kami' }]);

  // Colon-containing sessionId in 'solve' must not be wiped by a sibling namespace matching the prefix
  const prefixCache = new IndexedDbCache(indexedDB, dbName, { maxSnapshots: 2 }, 'ch_1');
  const fColon = await cacheFixture('colon-solve');
  fColon.archive.sessionId = 'ch_1:intro';
  await solveCache.put(fColon.archive, fColon.headId, fColon.state);
  const fPrefix = await cacheFixture('prefix-ns');
  fPrefix.archive.sessionId = 'intro';
  await prefixCache.put(fPrefix.archive, fPrefix.headId, fPrefix.state);
  assert.equal((await solveCache.getStats()).snapshots, 1);
  assert.equal((await prefixCache.getStats()).snapshots, 1);
  await prefixCache.clearSnapshots();
  assert.equal((await prefixCache.getStats()).snapshots, 0);
  assert.equal((await solveCache.getStats()).snapshots, 1, '带冒号 sessionId 的 solve 快照不得被同名空间前缀误删');

  prefixCache.close();
  solveCache.close();
  kamiCache.close();
});
