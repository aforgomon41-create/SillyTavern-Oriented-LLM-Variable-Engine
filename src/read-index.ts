import { fail, safeKey, segments } from './json.js';

export type ParsedReadPath = { kind: 'value'; parts: string[] } | { kind: 'entity'; path: string };

/**
 * Parse a read path without touching entity state.
 * - `/a/b~1c` is a JSON Pointer.
 * - `a.b.c` is a dotted value path.
 * - `@entity.field` is returned as an entity path for a lazy EntityLocator lookup.
 * Validation and error codes match the original EntityGraph.resolve path rules.
 */
export function parseReadPath(path: string): ParsedReadPath {
  if (typeof path !== 'string' || !path) fail('INVALID_PATH', '路径必须是非空字符串');
  if (path.startsWith('/')) return { kind: 'value', parts: segments(path) };
  const parts = path.split('.');
  if (parts.some(p => !p)) fail('INVALID_PATH', '路径不能有空片段', path);
  if (parts[0]!.startsWith('@')) return { kind: 'entity', path };
  if (parts[0] === '$self') fail('SELF_UNBOUND', '$self 只能由绑定上下文的调用方展开');
  return { kind: 'value', parts: parts.map(k => { safeKey(k); return k; }) };
}

export function isEntityReadPath(path: string): boolean {
  return typeof path === 'string' && path.length > 0 && !path.startsWith('/') && path.split('.')[0]!.startsWith('@');
}

/** Own-property existence check that never walks the prototype chain. */
export function hasAt(root: unknown, parts: string[]): boolean {
  let current: any = root;
  for (const key of parts) {
    safeKey(key);
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return false;
    current = current[key];
  }
  return true;
}

/**
 * A patch op can change the value at `target` when their paths overlap, or when it
 * inserts/removes/replaces an element of an array that contains the target. A numeric
 * target segment at the first differing position is treated conservatively as an array
 * index, because a sibling add/remove shifts every later element.
 */
export function pathMayChange(opParts: string[], target: string[]): boolean {
  const common = Math.min(opParts.length, target.length);
  let i = 0;
  while (i < common && opParts[i] === target[i]) i++;
  if (i === common) return true;
  return /^(0|[1-9]\d*)$/u.test(target[i]!) && opParts.length === i + 1;
}

/** Validate an entity ID for history queries; accepts a leading @ but never a dotted field path. */
export function normalizeEntityId(input: string): string {
  if (typeof input !== 'string' || !input) fail('INVALID_ENTITY_ID', '实体 ID 不能为空');
  const id = input.startsWith('@') ? input.slice(1) : input;
  safeKey(id);
  if (!id || /[.@]/u.test(id)) fail('INVALID_ENTITY_ID', '实体 ID 不含点号或 @');
  return id;
}
