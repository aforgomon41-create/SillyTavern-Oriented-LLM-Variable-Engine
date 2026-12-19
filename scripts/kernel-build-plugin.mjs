export const FORBIDDEN_KERNEL_INPUTS = [
  'node_modules/react/',
  'node_modules/react-dom/',
  'node_modules/radix-ui/',
  'node_modules/lucide-react/',
  'node_modules/@xyflow/react/',
  'node_modules/@dagrejs/dagre/',
  'node_modules/@dnd-kit/',
  'node_modules/json-edit-react/',
  'src/ui/',
  'src/debug/',
  'src/host/statusbar.tsx',
  'src/host/gate.tsx',
  'src/host/bgm.ts',
  'src/host/buttons.ts',
  'src/host/images.ts',
  'src/host/inject.ts',
  'src/official/',
];

/**
 * Trim unused zod v4 locales (keep en only), unused JSON-schema roundtrip helpers,
 * and the core barrel export in dist/kernel.min.js ONLY (full carriers keep full zod).
 */
export function createKernelZodPlugin(cwd = process.cwd(), stats = { locales: 0, external: 0, jsonSchema: 0 }) {
  const isZod = args => args.importer.replaceAll('\\', '/').includes('node_modules/zod/');
  return {
    name: 'kernel-trim-zod',
    setup(b) {
      b.onResolve({ filter: /^\.\.\/locales\/index\.js$/ }, args =>
        isZod(args) ? { path: 'zod-locales', namespace: 'zod-trim' } : null,
      );
      b.onLoad({ filter: /^zod-locales$/, namespace: 'zod-trim' }, () => {
        stats.locales++;
        return {
          contents: 'export { default as en } from "./node_modules/zod/v4/locales/en.js";',
          resolveDir: cwd,
        };
      });
      b.onResolve({ filter: /(?:^|\/)to-json-schema\.js$/ }, args =>
        isZod(args) ? { path: 'zod-tjs', namespace: 'zod-trim' } : null,
      );
      b.onLoad({ filter: /^zod-tjs$/, namespace: 'zod-trim' }, () => {
        stats.jsonSchema++;
        return {
          contents: [
            'export const createToJSONSchemaMethod = () => () => { throw new Error("toJSONSchema is not bundled in SOLVE Kernel v1"); };',
            'export const createStandardJSONSchemaMethod = () => ({ version: 1, vendor: "zod", jsonSchema: { input: () => ({}), output: () => ({}) } });',
            'export function toJSONSchema() { throw new Error("toJSONSchema is not bundled in SOLVE Kernel v1"); }',
          ].join('\n'),
        };
      });
      b.onResolve({ filter: /(?:^|\/)json-schema-processors\.js$/ }, args =>
        isZod(args) ? { path: 'zod-jsp', namespace: 'zod-trim' } : null,
      );
      b.onLoad({ filter: /^zod-jsp$/, namespace: 'zod-trim' }, () => {
        stats.jsonSchema++;
        return {
          contents: 'export const allProcessors = {}; export function toJSONSchema() { throw new Error("toJSONSchema is not bundled in SOLVE Kernel v1"); }',
        };
      });
      b.onResolve({ filter: /(?:^|\/)json-schema-generator\.js$/ }, args =>
        isZod(args) ? { path: 'zod-jsg', namespace: 'zod-trim' } : null,
      );
      b.onLoad({ filter: /^zod-jsg$/, namespace: 'zod-trim' }, () => {
        stats.jsonSchema++;
        return {
          contents: 'export class JSONSchemaGenerator {}',
        };
      });
      b.onLoad({ filter: /zod[\\/]v4[\\/]classic[\\/]external\.js$/ }, () => {
        stats.external++;
        return {
          contents: [
            'export * from "./schemas.js";',
            'export * from "./checks.js";',
            'export * from "./errors.js";',
            'export * from "./parse.js";',
            'export * from "./compat.js";',
            'export { config, NEVER } from "../core/core.js";',
            'export { globalRegistry, registry } from "../core/registries.js";',
            'export { clone, toZod } from "../core/util.js";',
            'export * as util from "../core/util.js";',
            'export * as regexes from "../core/regexes.js";',
            'export { treeifyError, prettifyError, formatError, flattenError } from "../core/errors.js";',
            'export { deepPartial } from "./deep-partial.js";',
            'export { input, output } from "./in-out.js";',
            'export * as locales from "../locales/index.js";',
            'export * as coerce from "./coerce.js";',
          ].join('\n'),
          resolveDir: `${cwd}/node_modules/zod/v4/classic`,
        };
      });
    },
  };
}
