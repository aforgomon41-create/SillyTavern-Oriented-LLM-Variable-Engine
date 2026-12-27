import type { KernelManifest, SolveKernelV1 } from './host/kernel.js';

export interface KernelLoaderOptions {
  scope?: any;
  sources?: string[];
  timeoutMs?: number;
  cacheDbName?: string;
  fetcher?: typeof fetch;
}

export interface KernelUpdateStatus {
  running: KernelManifest;
  available?: KernelManifest;
  source: 'cache' | 'network';
}
const updateStatus = new WeakMap<object, KernelUpdateStatus>();
export function getKernelUpdateStatus(scope: object = defaultScope()): KernelUpdateStatus | undefined {
  const status = updateStatus.get(scope);
  return status && structuredClone(status);
}

const REGISTRY_KEY = '__SOLVE_KERNEL__';
const LOADING_KEY = '__SOLVE_KERNEL_LOADING__';
const STORE_NAME = 'blobs';
const CACHE_KEY = 'kernel-v1';

export const DEFAULT_KERNEL_SOURCES: readonly string[] = Object.freeze([
  'https://testingcf.jsdelivr.net/gh/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine@gh-pages/kernel-v1/',
  'https://cdn.jsdelivr.net/gh/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine@gh-pages/kernel-v1/',
  'https://aforgomon41-create.github.io/SillyTavern-Oriented-LLM-Variable-Engine/kernel-v1/',
]);

function defaultScope(): any {
  if (typeof window === 'undefined') return globalThis;
  try { if (window.parent !== window && (window.parent as any).SillyTavern?.getContext) return window.parent; } catch { /* ignore */ }
  return window;
}

async function sha256Hex(bytes: ArrayBuffer | Uint8Array, cryptoApi: Crypto = crypto): Promise<string> {
  const buf = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
  const digest = await cryptoApi.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

interface CachedKernelEntry { manifest: KernelManifest; bytes?: Uint8Array | ArrayBuffer; code?: string; previous?: CachedKernelEntry }

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
}

async function openCache(dbName: string, idb?: IDBFactory): Promise<IDBDatabase | undefined> {
  if (!idb) return undefined;
  return new Promise(resolve => {
    try {
      const req = idb.open(dbName, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE_NAME)) req.result.createObjectStore(STORE_NAME); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
}

async function readCache(dbName: string, idb?: IDBFactory): Promise<CachedKernelEntry | undefined> {
  const db = await openCache(dbName, idb);
  if (!db) return undefined;
  try {
    const tx = db.transaction(STORE_NAME, 'readonly');
    return await idbReq(tx.objectStore(STORE_NAME).get(CACHE_KEY));
  } catch { return undefined; } finally { db.close(); }
}

async function writeCache(dbName: string, entry: CachedKernelEntry, idb?: IDBFactory): Promise<void> {
  const db = await openCache(dbName, idb);
  if (!db) return;
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    await idbReq(tx.objectStore(STORE_NAME).put(entry, CACHE_KEY));
  } catch { /* best-effort offline cache */ } finally { db.close(); }
}

async function fetchWithTimeout(fetcher: typeof fetch, url: string, timeoutMs: number): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error(`timeout:${url}`)), timeoutMs);
  try { return await fetcher(url, { signal: abort.signal }); } finally { clearTimeout(timer); }
}

async function fetchVerified(sources: readonly string[], fetcher: typeof fetch, timeoutMs: number, cryptoApi: Crypto): Promise<{ manifest: KernelManifest; bytes: Uint8Array }> {
  let lastError: unknown;
  for (const base of sources) {
    const norm = base.endsWith('/') ? base : `${base}/`;
    try {
      const baseUrl = new URL(norm);
      const mRes = await fetchWithTimeout(fetcher, `${norm}kernel-manifest.json`, timeoutMs);
      if (!mRes.ok) throw new Error(`HTTP ${mRes.status}`);
      const manifest = (await mRes.json()) as KernelManifest;
      if (manifest.abiVersion !== 1 || typeof manifest.sha256 !== 'string' || !manifest.url) {
        throw Object.assign(new Error(`不兼容的 Kernel manifest（abiVersion=${String(manifest.abiVersion)}）`), { code: 'KERNEL_ABI_INCOMPATIBLE' });
      }
      const scriptUrl = new URL(manifest.url, baseUrl);
      if ((scriptUrl.protocol !== 'https:' && scriptUrl.protocol !== 'http:') || scriptUrl.origin !== baseUrl.origin) {
        throw new Error('Kernel manifest 地址不允许跨源或非法协议');
      }
      const cRes = await fetchWithTimeout(fetcher, scriptUrl.href, timeoutMs);
      if (!cRes.ok) throw new Error(`HTTP ${cRes.status}`);
      const bytes = new Uint8Array(await cRes.arrayBuffer());
      const actual = await sha256Hex(bytes, cryptoApi);
      if (bytes.byteLength !== manifest.bytes || actual !== manifest.sha256.toLowerCase()) throw new Error('Kernel SHA-256 校验失败');
      return { manifest, bytes };
    } catch (error) {
      if ((error as { code?: string; previous?: CachedKernelEntry })?.code === 'KERNEL_ABI_INCOMPATIBLE') throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error('所有 SOLVE Kernel 下载源均不可用');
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

function assertCompatibleKernel(scope: any): SolveKernelV1 | undefined {
  const existing = scope[REGISTRY_KEY] as SolveKernelV1 | undefined;
  if (!existing) return undefined;
  if (existing.abiVersion !== 1) {
    throw Object.assign(
      new Error(`页面已加载不兼容主版本的 SOLVE Kernel（当前 ABI v${existing.abiVersion} / ${existing.version}，需要 ABI v1），请统一版本后刷新`),
      { code: 'KERNEL_ABI_INCOMPATIBLE' },
    );
  }
  return existing;
}

/** Load or reuse window.__SOLVE_KERNEL__ (v1) with coalescing, SHA-256 verification, and offline caching. */
export async function loadSolveKernel(options: KernelLoaderOptions = {}): Promise<SolveKernelV1> {
  const scope = options.scope ?? defaultScope();
  const reused = assertCompatibleKernel(scope);
  if (reused) return reused;
  if (scope[LOADING_KEY]) return scope[LOADING_KEY] as Promise<SolveKernelV1>;
  const sources = options.sources ?? DEFAULT_KERNEL_SOURCES;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const cacheDbName = options.cacheDbName ?? 'solve-kernel-loader-cache';
  const fetcher: typeof fetch = options.fetcher ?? (scope.fetch ? scope.fetch.bind(scope) : fetch);
  const cryptoApi: Crypto = scope?.crypto ?? crypto;
  const idb: IDBFactory | undefined = scope?.indexedDB ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  const promise = (async () => {
    const entry = await readCache(cacheDbName, idb);
    for (const cached of [entry, entry?.previous]) {
      if (cached?.manifest?.abiVersion !== 1) continue;
      const cachedBytes = cached.bytes
        ? (ArrayBuffer.isView(cached.bytes) ? new Uint8Array(cached.bytes.buffer, cached.bytes.byteOffset, cached.bytes.byteLength) : cached.bytes instanceof ArrayBuffer ? new Uint8Array(cached.bytes) : undefined)
        : typeof cached.code === 'string' ? new TextEncoder().encode(cached.code) : undefined;
      if (cachedBytes) {
        const digest = await sha256Hex(cachedBytes, cryptoApi);
        if (typeof cached.manifest.sha256 === 'string' && cachedBytes.byteLength === cached.manifest.bytes && digest === cached.manifest.sha256.toLowerCase()) {
          try { await execModule(scope, new TextDecoder().decode(cachedBytes)); } catch { /* retry from verified sources */ }
          const loaded = assertCompatibleKernel(scope);
          if (loaded) {
            const status: KernelUpdateStatus = { running: cached.manifest, source: 'cache' };
            updateStatus.set(scope, status);
            void fetchVerified(sources, fetcher, timeoutMs, cryptoApi).then(fresh => {
              if (fresh.manifest.sha256 !== cached.manifest.sha256 && !(Date.parse(fresh.manifest.generatedAt) < Date.parse(cached.manifest.generatedAt))) {
                status.available = fresh.manifest;
                return writeCache(cacheDbName, { ...fresh, previous: { manifest: cached.manifest, bytes: cachedBytes } }, idb);
              }
            }).catch(() => undefined);
            return loaded;
          }
        }
      }
    }
    const fresh = await fetchVerified(sources, fetcher, timeoutMs, cryptoApi);
    await execModule(scope, new TextDecoder().decode(fresh.bytes));
    const loaded = assertCompatibleKernel(scope);
    if (!loaded) throw new Error('SOLVE Kernel 执行后未注册 window.__SOLVE_KERNEL__');
    updateStatus.set(scope, { running: fresh.manifest, source: 'network' });
    await writeCache(cacheDbName, fresh, idb);
    return loaded;
  })().finally(() => { delete scope[LOADING_KEY]; });
  scope[LOADING_KEY] = promise;
  return promise;
}
