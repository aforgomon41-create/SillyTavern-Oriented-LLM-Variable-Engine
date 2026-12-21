import type { Plugin } from 'esbuild';
export declare const FORBIDDEN_KERNEL_INPUTS: readonly string[];
export interface KernelZodTrimStats { locales: number; external: number; jsonSchema: number }
export declare function createKernelZodPlugin(cwd?: string, stats?: KernelZodTrimStats): Plugin;
