import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { indexedDB } from 'fake-indexeddb';
import { checkKernelUpdate, getKernelHealth, getKernelUpdateStatus, loadSolveKernel, stopKernelUpdates, type OfflineOptions } from '../src/kernel-offline.js';
import { cache } from '../src/kernel-source.js';
import { randomId, sha256Hex } from '../src/portable-crypto.js';
import type { KernelManifest } from '../src/host/kernel.js';

const pair = generateKeyPairSync('ed25519');
const publicKey = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
const key = 'kernel-v1:signed:' + publicKey;
const lan = { getRandomValues: crypto.getRandomValues.bind(crypto) } as Crypto;
function release(version: string) {
  const bytes = new TextEncoder().encode(version);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const message = JSON.stringify(['SOLVE/kernel-v1', 1, 1, version, bytes.length, sha256]);
  const manifest: KernelManifest = { version, bytes: bytes.length, sha256, abiVersion: 1, abiMinor: 1,
    signature: sign(null, Buffer.from(message), pair.privateKey).toString('base64'),
    generatedAt: new Date().toISOString(), gzipBytes: 20, url: 'kernel.min.js' };
  return { manifest, bytes };
}
const base = release('1.0.0'), newer = release('1.0.1'), latest = release('1.0.10');
function fixture() {
  const calls: string[] = [];
  const requests: string[] = [];
  let pkg = newer;
  const options: OfflineOptions = {
    cacheDbName: crypto.randomUUID(), updateIntervalMs: 0, sources: ['https://test.invalid/'],
    bundled: { manifest: base.manifest, gzipBase64: gzipSync(base.bytes).toString('base64'), publicKey },
    fetcher: async url => {
      requests.push(String(url));
      return String(url).endsWith('.json') ? Response.json(pkg.manifest) : new Response(pkg.bytes);
    },
  };
  function page(fail = '') {
    let blob: Blob;
    const scope: any = Object.assign(new EventTarget(), {
      crypto: lan, indexedDB, Blob,
      URL: { createObjectURL(b: Blob) { blob = b; return 'blob:mock'; }, revokeObjectURL() {} },
      document: Object.assign(new EventTarget(), {
        createElement: () => ({}),
        head: { async append(el: any) {
          const version = await blob.text();
          calls.push(version);
          if (version === fail) return el.onerror();
          scope.__SOLVE_KERNEL__ = { abiVersion: 1, abiMinor: 1, version, openNamespace() {},
            engine: { compile() {}, z: { object() {} } } };
          el.onload();
        } },
      }),
    });
    return scope;
  }
  return { calls, requests, options, page, set(pkg2: typeof newer) { pkg = pkg2; } };
}

test('局域网 HTTP 的摘要与 UUID 兼容原生格式，缺少安全随机源时报错', async () => {
  for (const text of ['', '角色🙂\n', 'x'.repeat(100_000)]) {
    const bytes = new TextEncoder().encode(text);
    assert.equal(await sha256Hex(bytes, lan), createHash('sha256').update(bytes).digest('hex'));
    assert.equal(await sha256Hex(bytes, lan), await sha256Hex(bytes));
  }
  assert.match(randomId(lan), /^[a-f0-9]{8}-(?:[a-f0-9]{4}-)4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.throws(() => randomId({} as Crypto), /安全随机/);
});

test('首次离线启动不等待外网，数据库阻塞超时和拒绝访问均可用，共用一个实例', async () => {
  const f = fixture();
  for (const blocked of [true, false]) {
    const scope = f.page();
    const request: any = {};
    Object.defineProperty(scope, 'indexedDB', { get() {
      if (blocked) return { open: () => request };
      throw Error('denied');
    } });
    const opts = { ...f.options, scope, cacheTimeoutMs: 10 };
    const [a, b] = await Promise.all([loadSolveKernel(opts), loadSolveKernel(opts)]);
    assert.equal(a, b);
    assert.equal(getKernelUpdateStatus(scope)?.source, 'bundled');
    if (blocked) {
      let closed = false;
      request.result = { close: () => { closed = true; } };
      request.onsuccess();
      assert.equal(closed, true);
    }
  }
  assert.deepEqual(f.calls, ['1.0.0', '1.0.0']);
  assert.deepEqual(f.requests, []);
});

test('签名更新在下次启动晋级，不热切换。主副本受损可回退并重新获取完整包', async () => {
  const f = fixture(), first = f.page();
  const initial = await loadSolveKernel({ ...f.options, scope: first });
  await Promise.all([checkKernelUpdate(first), checkKernelUpdate(first)]);
  assert.equal(f.requests.length, 2);
  assert.equal(initial.version, '1.0.0');
  assert.equal(getKernelUpdateStatus(first)?.available?.version, '1.0.1');
  const second = f.page();
  assert.equal((await loadSolveKernel({ ...f.options, scope: second })).version, '1.0.1');
  await checkKernelUpdate(second);
  assert.equal(f.requests.length, 3, '相同版本只查清单');
  f.set(latest);
  await checkKernelUpdate(second);
  const third = f.page();
  assert.equal((await loadSolveKernel({ ...f.options, scope: third })).version, '1.0.10');
  f.set(newer);
  await checkKernelUpdate(third);
  assert.equal(f.requests.length, 6, '旧镜像不触发降级');
  const row = await cache(third, f.options, key, old => ({ ...old!, bytes: Uint8Array.of(0) }));
  assert.equal(row?.previous?.manifest.version, '1.0.1');
  const fourth = f.page();
  assert.equal((await loadSolveKernel({ ...f.options, scope: fourth })).version, '1.0.1');
  assert.match(getKernelUpdateStatus(fourth)?.fallbackReason ?? '', /SHA/);
  f.set(latest);
  await checkKernelUpdate(fourth);
  assert.equal(getKernelUpdateStatus(fourth)?.available?.version, '1.0.10');
});

test('执行失败的候选被隔离，稳定版继续使用，后续更高版本仍可升级', async () => {
  const f = fixture(), a = f.page();
  await loadSolveKernel({ ...f.options, scope: a });
  await checkKernelUpdate(a);
  const b = f.page('1.0.1');
  assert.equal((await loadSolveKernel({ ...f.options, scope: b })).version, '1.0.0');
  await checkKernelUpdate(b);
  assert.deepEqual(f.calls, ['1.0.0', '1.0.1', '1.0.0']);
  assert.equal(f.requests.length, 3);
  f.set(latest);
  await checkKernelUpdate(b);
  assert.equal((await loadSolveKernel({ ...f.options, scope: f.page() })).version, '1.0.10');
});

test('签名或正文篡改、未签名、预发布及跨源脚本均拒绝，不污染缓存', async () => {
  const f = fixture(), scope = f.page();
  await loadSolveKernel({ ...f.options, scope });
  for (const change of [{ signature: '' }, { version: '1.9.0' }, { version: '1.2.0-rc.1' }, { abiMinor: 2 }, { url: 'https://wrong.test/kernel.js' }]) {
    f.set({ ...newer, manifest: { ...newer.manifest, ...change } });
    assert.ok((await checkKernelUpdate(scope))?.updateError);
  }
  assert.equal(f.requests.length, 5);
  f.set({ ...newer, bytes: base.bytes });
  assert.match((await checkKernelUpdate(scope))?.updateError ?? '', /SHA/);
  assert.equal(await cache(scope, f.options, key), undefined);
  const unsigned = f.page();
  await loadSolveKernel({ ...f.options, publicKey: '', scope: unsigned, updateIntervalMs: 1 });
  assert.match((await checkKernelUpdate(unsigned))?.updateError ?? '', /公钥/);
  assert.equal(f.requests.length, 7);
});

test('多源取最新兼容正式版，慢响应体按时退出，更新去重且可停止', async () => {
  const f = fixture(), scope = f.page();
  const calls: string[] = [];
  await loadSolveKernel({ ...f.options, scope, updateIntervalMs: 60000, timeoutMs: 20,
    sources: ['https://slow.invalid/', 'https://old.invalid/', 'https://latest.invalid/'],
    fetcher: async url => {
      const s = String(url);
      calls.push(s);
      if (s.includes('slow')) return { ok: true, json: () => new Promise(() => {}) } as any;
      const pkg = s.includes('old') ? newer : latest;
      return s.endsWith('.json') ? Response.json(pkg.manifest) : new Response(pkg.bytes);
    } });
  scope.dispatchEvent(new Event('online'));
  assert.equal((await checkKernelUpdate(scope))?.available?.version, '1.0.10');
  assert.equal(calls.length, 4);
  stopKernelUpdates(scope);
  scope.dispatchEvent(new Event('online'));
  await checkKernelUpdate(scope);
  assert.equal(calls.length, 4);
});

test('内核已启动时聊天可能错位。复用不覆盖运行实例', async () => {
  const f = fixture(), scope = f.page();
  const k = await loadSolveKernel({ ...f.options, scope });
  assert.equal(await loadSolveKernel({ ...f.options, scope }), k);
  const ctrl = { ready: true, boundChatId: 'old', chatId: 'new' };
  const lease: any = { controller: {}, sessions: { getStatus: () => ({ phase: 'ready', chatId: 'new', controller: ctrl }) } };
  const status = getKernelHealth(scope, lease);
  assert.equal(status.kernelReady, true);
  assert.equal(status.chatReady, false);
  ctrl.boundChatId = 'new';
  assert.equal(getKernelHealth(scope, lease).chatReady, true);
  scope.__SOLVE_KERNEL__ = { abiVersion: 2 };
  await assert.rejects(loadSolveKernel({ ...f.options, scope }), /ABI/);
  assert.equal(f.calls.length, 1);
});
