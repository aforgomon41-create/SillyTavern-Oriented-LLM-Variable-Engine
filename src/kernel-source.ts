import type { KernelManifest, SolveKernelV1 } from './host/kernel.js';

export interface KernelLoaderOptions {
  scope?: any;
  sources?: string[];
  timeoutMs?: number;
  cacheTimeoutMs?: number;
  cacheDbName?: string;
  fetcher?: typeof fetch;
}

export type Entry = { manifest: KernelManifest; bytes?: Uint8Array | ArrayBuffer; code?: string };
export type Cache = Entry & { previous?: Entry; pending?: Entry; rejected?: string[] };
export type Digest = (bytes: Uint8Array, api: Crypto) => Promise<string>;
export const REGISTRY_KEY = '__SOLVE_KERNEL__';
const LOADING_KEY = '__SOLVE_KERNEL_LOADING__';
const STORE = 'blobs';

export const DEFAULT_KERNEL_SOURCES: readonly string[] = Object.freeze([
  'https://testingcf.jsdelivr.net/gh/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine@gh-pages/kernel-v1/',
  'https://cdn.jsdelivr.net/gh/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine@gh-pages/kernel-v1/',
  'https://aforgomon41-create.github.io/SillyTavern-Oriented-LLM-Variable-Engine/kernel-v1/',
]);

export function defaultScope(): any {
  if (typeof window === 'undefined') return globalThis;
  try { if (window.parent !== window && (window.parent as any).SillyTavern?.getContext) return window.parent; } catch { /* another origin */ }
  return window;
}

// Read and modify within one transaction so a slower tab cannot overwrite a newer download.
export function cache(scope: any, options: KernelLoaderOptions, key: string, update?: (value?: Cache) => Cache | undefined): Promise<Cache | undefined> {
  return new Promise(resolve => {
    let db: IDBDatabase | undefined, tx: IDBTransaction | undefined, value: Cache | undefined, done = false;
    const timer = setTimeout(() => finish(), options.cacheTimeoutMs ?? 500);
    function finish(result?: Cache) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!result) { try { tx?.abort(); } catch { /* inactive */ } }
      db?.close();
      resolve(result);
    }
    try {
      const idb: IDBFactory = scope.indexedDB ?? globalThis.indexedDB;
      const req = idb.open(options.cacheDbName ?? 'solve-kernel-loader-cache', 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
      req.onerror = req.onblocked = () => finish();
      req.onsuccess = () => {
        db = req.result;
        if (done) { db.close(); return; }
        try {
          tx = db.transaction(STORE, update ? 'readwrite' : 'readonly');
          tx.onabort = tx.onerror = () => finish();
          tx.oncomplete = () => finish(value);
          const store = tx.objectStore(STORE), read = store.get(key);
          read.onsuccess = () => {
            try {
              value = read.result;
              if (update && (value = update(value))) store.put(value, key);
            } catch { finish(); }
          };
        } catch { finish(); }
      };
    } catch { finish(); }
  });
}

export function compare(a: KernelManifest, b: KernelManifest) {
  const parts = b.version.split('.');
  for (const [i, v] of a.version.split('.').entries()) {
    const delta = +v - Number(parts[i]);
    if (delta) return delta;
  }
  return 0;
}

export function compatible(m?: KernelManifest): m is KernelManifest {
  return m?.abiVersion === 1 && Number.isSafeInteger(m.abiMinor) && m.abiMinor >= 0
    && typeof m.version === 'string' && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(m.version)
    && typeof m.sha256 === 'string' && /^[a-f\d]{64}$/i.test(m.sha256)
    && Number.isInteger(m.bytes) && m.bytes > 0 && m.bytes <= 8 * 1024 * 1024;
}

export async function verify(entry: Entry, digest: Digest, scope: any): Promise<Uint8Array> {
  const raw = entry.bytes, m = entry.manifest;
  const bytes = raw ? new Uint8Array(raw) : new TextEncoder().encode(entry.code);
  if (!compatible(m) || m.bytes !== bytes.length || await digest(bytes, scope.crypto ?? globalThis.crypto) !== m.sha256.toLowerCase())
    throw new Error('Kernel SHA-256 或长度校验失败');
  return bytes;
}

// The deadline includes the response body, even for fetch adapters that ignore abort.
async function download(scope: any, options: KernelLoaderOptions, url: URL, json: boolean) {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const request = async () => {
    const fetcher = options.fetcher ?? scope.fetch?.bind(scope) ?? fetch;
    const res: Response = await fetcher(url.href, { signal: ac.signal, cache: 'no-cache', redirect: 'error' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return json ? res.json() : res.arrayBuffer();
  };
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new Error('Kernel 下载超时')); ac.abort(); }, options.timeoutMs ?? 15000);
  });
  try { return await Promise.race([request(), deadline]); } finally { clearTimeout(timer!); }
}

export async function fetchLatest(scope: any, options: KernelLoaderOptions, digest: Digest,
  accept: (m: KernelManifest) => boolean, current?: KernelManifest): Promise<Entry | undefined> {
  const sources = options.sources ?? DEFAULT_KERNEL_SOURCES;
  const results = await Promise.allSettled(sources.map(async base => {
    const root = new URL(base.endsWith('/') ? base : base + '/');
    if (root.protocol !== 'https:' && root.protocol !== 'http:') throw new Error('无效内核源');
    const manifest: KernelManifest = await download(scope, options, new URL('kernel-manifest.json', root), true);
    if (!compatible(manifest) || !manifest.url || !accept(manifest)) throw new Error('内核清单不兼容或未获信任');
    const url = new URL(manifest.url, root);
    if (url.origin !== root.origin || url.protocol !== root.protocol) throw new Error('拒绝跨源内核');
    return { manifest, url };
  }));
  const candidates = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []).sort((a, b) => compare(b.manifest, a.manifest));
  let error: unknown;
  for (const {manifest, url} of candidates) {
    if (current && (compare(manifest, current) <= 0 || current.sha256 === manifest.sha256)) continue;
    try {
      const bytes = await verify({ manifest, bytes: await download(scope, options, url, false) }, digest, scope);
      return { manifest, bytes };
    } catch (e) { error = e; }
  }
  if (error || !candidates.length) throw error ?? new Error('没有可用的 SOLVE 内核清单');
}

export async function singleFlight(scope: any, run: () => Promise<SolveKernelV1>): Promise<SolveKernelV1> {
  const existing = scope[REGISTRY_KEY];
  if (existing) {
    if (existing.abiVersion !== 1) throw Object.assign(new Error('当前页面的 SOLVE 内核不兼容，需要 ABI v1'), { code: 'KERNEL_ABI_INCOMPATIBLE' });
    return existing;
  }
  if (scope[LOADING_KEY]) return scope[LOADING_KEY];
  const job = Promise.resolve().then(run);
  scope[LOADING_KEY] = job;
  try { return await job; } finally { if (scope[LOADING_KEY] === job) delete scope[LOADING_KEY]; }
}

export interface KernelUpdateStatus {
  running: KernelManifest;
  available?: KernelManifest;
  source: 'cache' | 'network' | 'bundled';
  lastCheck?: number;
  updateError?: string;
  fallbackReason?: string;
}
const statuses = new WeakMap<object, KernelUpdateStatus>();
export function getKernelUpdateStatus(scope: object = defaultScope()) {
  const value = statuses.get(scope);
  return value && structuredClone(value);
}
export interface Policy {
  digest: Digest;
  accept: (m: KernelManifest) => boolean;
  key: string;
  bundled?: { manifest: KernelManifest; read: () => Uint8Array };
  afterStart?: (status: KernelUpdateStatus, check: () => Promise<void>) => void;
  health?: (kernel: SolveKernelV1, manifest: KernelManifest) => void;
}

function entryOnly(e: Entry): Entry {
  return { manifest: e.manifest, bytes: e.bytes, code: e.code };
}

export async function start(scope: any, options: KernelLoaderOptions, policy: Policy) {
  const { key, digest, accept, bundled } = policy;
  const access = (update?: (old?: Cache) => Cache | undefined) => cache(scope, options, key, update);
  const saved = await access();
  const corrupt = new Set<string>();
  const rejected = new Set(Array.isArray(saved?.rejected) ? saved.rejected : []);
  const allowed = (m: KernelManifest) => !rejected.has(m.sha256) && accept(m);
  const local: Entry[] = [saved?.pending, saved, saved?.previous].filter((e): e is Entry =>
    !!e && !!(e.bytes || e.code) && compatible(e.manifest) && allowed(e.manifest));
  if (bundled) local.push(bundled);
  local.sort((a, b) => compare(b.manifest, a.manifest) || Number(b === bundled) - Number(a === bundled));
  let reason: string | undefined;
  let selected: Entry | undefined;
  let source: KernelUpdateStatus['source'] = 'cache';
  for (const item of local) {
    if (item !== bundled && rejected.has(item.manifest.sha256)) continue;
    let verified = false;
    try {
      const bytes = await verify(item === bundled ? { manifest: item.manifest, bytes: bundled.read() } : item, digest, scope);
      verified = true;
      await activate(scope, item.manifest, bytes, policy);
      selected = item;
      if (item === bundled) source = 'bundled';
      break;
    } catch (err) {
      reason = String(err);
      if (item !== bundled) (verified ? rejected : corrupt).add(item.manifest.sha256);
      if (scope[REGISTRY_KEY]) {
        // Do not replace a registered instance that may already have consumers.
        await access(old => old && ({ ...old, rejected: [...rejected].slice(-8) }));
        throw err;
      }
    }
  }
  if (!selected) {
    if (bundled) throw new Error(reason ?? '内置内核不可用');
    const fresh = await fetchLatest(scope, options, digest, allowed);
    if (!fresh) throw new Error('无法加载内核');
    await activate(scope, fresh.manifest, fresh.bytes as Uint8Array, policy);
    selected = fresh;
    source = 'network';
  }
  const active = selected;
  const running = active.manifest;
  const status: KernelUpdateStatus = { running, source, fallbackReason: reason };
  statuses.set(scope, status);
  if (source === 'network' || (source === 'cache' && active !== saved) || reason) {
    // Do not duplicate the embedded bytes. A manifest-only record can hold a pending update.
    await access(old => {
      if (old && compatible(old.manifest) && allowed(old.manifest) && !corrupt.has(old.manifest.sha256) && compare(old.manifest, running) > 0) return old;
      const keep = (e?: Entry): Entry | undefined => !!(e?.bytes || e?.code) && compatible(e.manifest)
        && allowed(e.manifest) && !corrupt.has(e.manifest.sha256) && e.manifest.sha256 !== running.sha256 ? entryOnly(e) : undefined;
      const previous = keep(old) ?? keep(old?.previous);
      const candidate = keep(old?.pending);
      const pending = candidate && compare(candidate.manifest, running) > 0 ? candidate : undefined;
      return { ...entryOnly(active), previous, pending, rejected: [...rejected].slice(-8) };
    });
  }
  async function check() {
    status.lastCheck = Date.now();
    const fresh = await fetchLatest(scope, options, digest, allowed, status.available ?? running);
    if (fresh) {
      const stored = await access(old => {
        if (old?.rejected?.includes(fresh.manifest.sha256)) return undefined;
        if (old && [old.manifest, old.pending?.manifest].some(m => compatible(m) && allowed(m) && compare(m, fresh.manifest) >= 0)) return old;
        return { ...(old ?? entryOnly(active)), pending: fresh };
      });
      if (!stored) throw new Error('内核更新未保存，本机缓存不可用');
      status.available = stored.pending?.manifest ?? stored.manifest;
    }
    delete status.updateError;
  }
  if (policy.afterStart) policy.afterStart(status, check);
  else if (source === 'cache') void check().catch(err => { status.updateError = String(err); });
  return scope[REGISTRY_KEY] as SolveKernelV1;
}

async function activate(scope: any, m: KernelManifest, bytes: Uint8Array, policy: Policy) {
  if (!scope[REGISTRY_KEY]) await execModule(scope, new TextDecoder().decode(bytes));
  const kernel = scope[REGISTRY_KEY];
  if (kernel?.abiVersion !== 1 || typeof kernel.openNamespace !== 'function') throw new Error('未正确注册 SOLVE Kernel');
  policy.health?.(kernel, m);
}

async function execModule(scope: any, code: string): Promise<void> {
  const doc = scope?.document;
  const urlApi = scope?.URL ?? URL;
  const BlobCtor = scope?.Blob ?? Blob;
  const url = urlApi.createObjectURL(new BlobCtor([code], { type: 'text/javascript' }));
  try {
    if (doc?.head && typeof doc.createElement === 'function') {
      await new Promise<void>((resolve, reject) => {
        const script = doc.createElement('script');
        script.type = 'module';
        script.src = url;
        script.onload = () => { script.remove?.(); resolve(); };
        script.onerror = () => { script.remove?.(); reject(new Error('SOLVE Kernel 模块执行失败')); };
        doc.head.append(script);
      });
    } else {
      await import(/* @vite-ignore */ url);
    }
  } finally {
    urlApi.revokeObjectURL(url);
  }
}
