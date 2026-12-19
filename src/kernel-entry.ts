import * as engine from './kernel-engine.js';
import { hostWindow, installKernel, NAMESPACE_PATTERN, KERNEL_REGISTRY_KEY, KERNEL_ABI_VERSION, KERNEL_ABI_MINOR } from './host/kernel.js';

export const kernel = installKernel({ scope: hostWindow() });
export { engine, hostWindow, installKernel, NAMESPACE_PATTERN, KERNEL_REGISTRY_KEY, KERNEL_ABI_VERSION, KERNEL_ABI_MINOR };
export default kernel;
