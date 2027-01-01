import { defaultScope, singleFlight, start, type KernelLoaderOptions } from './kernel-source.js';
export { DEFAULT_KERNEL_SOURCES, getKernelUpdateStatus, type KernelLoaderOptions, type KernelUpdateStatus } from './kernel-source.js';

/** Small remote entry for HTTPS. For an embedded fallback use kernel-offline.min.js. */
export async function loadSolveKernel(options: KernelLoaderOptions = {}) {
  const scope = options.scope ?? defaultScope();
  return singleFlight(scope, () => start(scope, options, {
    key: 'kernel-v1', accept: () => true,
    async digest(bytes, crypto) {
      if (!crypto?.subtle) throw new Error('当前环境缺少 WebCrypto，请使用离线加载器');
      const result = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
      return Array.from(new Uint8Array(result), b => b.toString(16).padStart(2, '0')).join('');
    },
  }));
}
