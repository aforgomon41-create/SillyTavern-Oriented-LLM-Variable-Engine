import { canonical, clone, fail } from '../json.js';
import type { Action, Archive, Batch, Commit, Json, SettingsPatch } from '../types.js';
import { readToken, storeToken } from './storage-tokens.js';

interface CommitContext { genesisId: string; semantics: string; chatId: string; generationToken?: string }
type ContextTuple = [string, string, string, string?];
interface StorageV2 { version: 2; contexts: CommitContext[] }
interface StorageV3 { version: 3; contexts: ContextTuple[]; hashes: string[] }
export type CompactStorage = StorageV2 | StorageV3;
/**
 * Opt-in format 4. Old engines reject it with STORAGE_VERSION, so it is never written by default.
 * Shared tables are content-addressed by canonical JSON and rebuild the exact same commits.
 */
export interface StorageV4 {
  version: 4; contexts: ContextTuple[]; hashes: string[];
  /** Stored actions without actionId, shared by every floor and revision. */
  actionBodies?: Record<string, unknown>[];
  /** JSON Patch operations without `value`, shared by dataPatch and enginePatch. */
  patchShapes?: Record<string, unknown>[];
}
export type ReadableStorage = CompactStorage | StorageV4;
type EncodedAction = [string, number];
type EncodedPatchOp = [number] | [number, Json];
interface CompactCommit {
  id: string; parentId?: string | null; context?: number;
  baseHash?: string; stateHash?: string; opsDigest?: string; textDigest?: string;
  checks?: number[];
  binding?: { messageId: string; swipeId: string } | [string, string];
}
interface StoredAction { actionId: string; operations?: Batch; source?: 'model' | 'user'; module?: string; enabled?: boolean; settings?: SettingsPatch; authorInputs?: Json }
interface StoredRecord {
  commit: CompactCommit;
  operations?: StoredAction[]; operationsPrefix?: number;
  dataPatch?: Commit['dataPatch']; dataSame?: 1; enginePatch?: Commit['enginePatch'];
  feedback?: Commit['feedback']; feedbackPrefix?: number;
  aliases?: Commit['aliases'];
}
export interface StoredFloor extends StoredRecord { version: 2 | 3; history?: StoredRecord[] }
interface StoredRecordV4 {
  commit: CompactCommit;
  operations?: EncodedAction[]; operationsPrefix?: number; operationsFrom?: number;
  dataPatch?: EncodedPatchOp[]; dataSame?: 1; dataFrom?: number;
  enginePatch?: EncodedPatchOp[]; engineFrom?: number;
  feedback?: Commit['feedback']; feedbackPrefix?: number; feedbackFrom?: number;
  aliases?: Commit['aliases']; aliasFrom?: number;
}
export interface StoredFloorV4 extends StoredRecordV4 { version: 4; history?: StoredRecordV4[] }
export type AnyStoredFloor = StoredFloor | StoredFloorV4;

function contextOf(record: Commit): CommitContext {
  const { chatId, generationToken } = record.binding;
  return { genesisId: record.genesisId, semantics: record.semantics, chatId,
    ...(generationToken === undefined ? {} : { generationToken }) };
}
function tupleOf(context: CommitContext): ContextTuple {
  return [storeToken(context.genesisId), context.semantics, context.chatId,
    ...(context.generationToken === undefined ? [] : [storeToken(context.generationToken)])] as ContextTuple;
}
export function compactStorage(records: Commit[]): StorageV3 {
  const contexts = new Map<string, ContextTuple>(), hashes = new Set<string>();
  for (const record of records) {
    const tuple = tupleOf(contextOf(record)); contexts.set(canonical(tuple), tuple);
    for (const value of [record.baseHash, record.stateHash, record.opsDigest, record.textDigest]) hashes.add(storeToken(value));
  }
  return { version: 3, contexts: [...contexts.values()], hashes: [...hashes] };
}
/** Opt-in format 4 storage: same contexts and hashes as format 3 plus shared action bodies and patch shapes. */
export function compactStorageV4(records: Commit[]): StorageV4 {
  const contexts = new Map<string, ContextTuple>(), hashes = new Set<string>();
  for (const record of records) {
    const tuple = tupleOf(contextOf(record)); contexts.set(canonical(tuple), tuple);
    for (const value of [record.baseHash, record.stateHash, record.opsDigest, record.textDigest]) hashes.add(storeToken(value));
  }
  const actionBodies = collectActionBodies(records), patchShapes = collectPatchShapes(records);
  return { version: 4, contexts: [...contexts.values()], hashes: [...hashes],
    ...(actionBodies.length ? { actionBodies } : {}), ...(patchShapes.length ? { patchShapes } : {}) };
}
function collectActionBodies(records: Commit[]): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [], seen = new Set<string>();
  for (const record of records) for (const action of record.actions) {
    const { actionId: _actionId, ...body } = storeAction(action);
    const key = canonical(body);
    if (!seen.has(key)) { seen.add(key); bodies.push(body); }
  }
  return bodies;
}
function collectPatchShapes(records: Commit[]): Record<string, unknown>[] {
  const shapes: Record<string, unknown>[] = [], seen = new Set<string>();
  for (const record of records) for (const patch of [record.dataPatch, record.enginePatch]) for (const operation of patch) {
    const { value: _value, ...shape } = operation as unknown as Record<string, unknown>;
    const key = canonical(shape);
    if (!seen.has(key)) { seen.add(key); shapes.push(shape); }
  }
  return shapes;
}
function isPrefix(value: unknown[], full: unknown[]): boolean {
  return value.length > 0 && value.length <= full.length && canonical(value) === canonical(full.slice(0, value.length));
}
function storeAction(action: Action): StoredAction {
  return { actionId: storeToken(action.actionId),
    ...(action.kind === 'module' ? { module: action.module, enabled: action.enabled }
      : action.kind === 'settings' ? { settings: clone(action.settings) }
      : { operations: clone(action.operations), ...(action.source === 'user' ? { source: 'user' as const } : {}) }),
    ...(action.authorInputs === undefined ? {} : { authorInputs: clone(action.authorInputs) }) };
}
function readAction(action: StoredAction): Action {
  if (!action || typeof action !== 'object' || Array.isArray(action)) fail('STORAGE_INVALID', '操作记录格式无效');
  const common = { actionId: readToken(action.actionId), ...(action.authorInputs === undefined ? {} : { authorInputs: clone(action.authorInputs) }) };
  if (Object.hasOwn(action, 'module')) {
    if (typeof action.module !== 'string' || typeof action.enabled !== 'boolean') fail('STORAGE_INVALID', '模块动作无效');
    return { ...common, kind: 'module', source: 'user', module: action.module, enabled: action.enabled };
  }
  if (Object.hasOwn(action, 'settings')) {
    if (!action.settings || typeof action.settings !== 'object' || Array.isArray(action.settings)) fail('STORAGE_INVALID', '设置动作无效');
    return { ...common, kind: 'settings', source: 'user', settings: clone(action.settings) };
  }
  if (!Object.hasOwn(action, 'operations') || !action.operations || typeof action.operations !== 'object' || (action.source !== undefined && action.source !== 'user')) fail('STORAGE_INVALID', '操作记录来源无效');
  return { ...common, kind: 'operations', source: action.source ?? 'model', operations: clone(action.operations!) };
}
export function storeFloor(head: Commit, records: Commit[], storage: StorageV3): StoredFloor {
  return createFloorWriter(storage)(head, records);
}
/** Explicit opt-in writer for format 4; callers must first build storage with compactStorageV4. */
export function storeFloorV4(head: Commit, records: Commit[], storage: StorageV4): StoredFloorV4 {
  return createFloorWriterV4(storage)(head, records);
}
/** One synchronous packing pass shares lookup tables, without changing format 3. */
export function createFloorWriter(storage: StorageV3): (head: Commit, records: Commit[]) => StoredFloor {
  const contexts = new Map<string, number>(), hashes = new Map<string, number>();
  storage.contexts.forEach((item, index) => { const key = canonical(item); if (!contexts.has(key)) contexts.set(key, index); });
  storage.hashes.forEach((value, index) => { if (!hashes.has(value)) hashes.set(value, index); });
  return (head, records) => {
    const owner = head.binding;
    const encode = (record: Commit, historical: boolean): StoredRecord => {
      const contextKey = canonical(tupleOf(contextOf(record))), context = contexts.get(contextKey);
      if (context === undefined || canonical(storage.contexts[context]) !== contextKey) fail('STORAGE_CONTEXT', '提交缺少存储上下文');
      const checks = [record.baseHash, record.stateHash, record.opsDigest, record.textDigest].map(value => {
        const key = storeToken(value), index = hashes.get(key);
        if (index === undefined || storage.hashes[index] !== key) fail('STORAGE_CONTEXT', '提交缺少校验上下文');
        return index;
      });
      const commit: CompactCommit = { id: storeToken(record.id), ...(record.parentId ? { parentId: storeToken(record.parentId) } : {}),
        ...(context ? { context } : {}), checks };
      if (!historical || record.binding.messageId !== owner.messageId || record.binding.swipeId !== owner.swipeId)
        commit.binding = [storeToken(record.binding.messageId), storeToken(record.binding.swipeId)];
      return { commit,
        ...(historical && isPrefix(record.actions, head.actions) ? { operationsPrefix: record.actions.length }
          : record.actions.length || !historical ? { operations: record.actions.map(storeAction) } : {}),
        ...(historical && record.dataPatch.length && canonical(record.dataPatch) === canonical(head.dataPatch) ? { dataSame: 1 as const }
          : record.dataPatch.length || !historical ? { dataPatch: clone(record.dataPatch) } : {}),
        ...(record.enginePatch.length ? { enginePatch: clone(record.enginePatch) } : {}),
        ...(historical && isPrefix(record.feedback, head.feedback) ? { feedbackPrefix: record.feedback.length }
          : record.feedback.length ? { feedback: clone(record.feedback) } : {}),
        ...(Object.keys(record.aliases).length ? { aliases: clone(record.aliases) } : {}) };
    };
    const history = records.filter(record => record.id !== head.id).map(record => encode(record, true));
    return { version: 3, ...encode(head, false), ...(history.length ? { history } : {}) };
  };
}

/**
 * One synchronous packing pass for format 4. Action bodies and patch shapes come from the shared
 * storage tables; a historical revision may also point at an identical field of an earlier record
 * in the same floor (index 0 is the head). Nothing is inferred from state: every reference is exact.
 */
export function createFloorWriterV4(storage: StorageV4): (head: Commit, records: Commit[]) => StoredFloorV4 {
  if (!storage || storage.version !== 4 || !Array.isArray(storage.contexts) || !Array.isArray(storage.hashes)
    || (storage.actionBodies !== undefined && !Array.isArray(storage.actionBodies))
    || (storage.patchShapes !== undefined && !Array.isArray(storage.patchShapes))) fail('STORAGE_INVALID', '格式4共享表无效');
  const contexts = new Map<string, number>(), hashes = new Map<string, number>();
  storage.contexts.forEach((item, index) => { const key = canonical(item); if (!contexts.has(key)) contexts.set(key, index); });
  storage.hashes.forEach((value, index) => { if (!hashes.has(value)) hashes.set(value, index); });
  const bodies = storage.actionBodies ?? [], shapes = storage.patchShapes ?? [];
  const bodyIndex = new Map<string, number>(), shapeIndex = new Map<string, number>();
  const bodyKeys = bodies.map(body => canonical(body)), shapeKeys = shapes.map(shape => canonical(shape));
  bodyKeys.forEach((key, index) => { if (!bodyIndex.has(key)) bodyIndex.set(key, index); });
  shapeKeys.forEach((key, index) => { if (!shapeIndex.has(key)) shapeIndex.set(key, index); });
  const encodeAction = (action: Action): EncodedAction => {
    const { actionId, ...body } = storeAction(action);
    const key = canonical(body), index = bodyIndex.get(key);
    if (index === undefined || bodyKeys[index] !== key) fail('STORAGE_CONTEXT', '提交缺少动作共享表');
    return [actionId, index];
  };
  const encodePatch = (patch: Commit['dataPatch']): EncodedPatchOp[] => patch.map(operation => {
    const source = operation as unknown as Record<string, unknown>;
    const { value, ...shape } = source;
    const key = canonical(shape), index = shapeIndex.get(key);
    if (index === undefined || shapeKeys[index] !== key) fail('STORAGE_CONTEXT', '提交缺少变更共享表');
    return Object.hasOwn(source, 'value') ? [index, clone(value) as Json] : [index];
  });
  return (head, records) => {
    const owner = head.binding;
    const ordered = [head, ...records.filter(record => record.id !== head.id)];
    // Canonical keys of every earlier record in this floor, so history only references exact equals.
    const seen = { actions: [] as string[], data: [] as string[], engine: [] as string[], feedback: [] as string[], aliases: [] as string[] };
    const encode = (record: Commit, index: number): StoredRecordV4 => {
      const contextKey = canonical(tupleOf(contextOf(record))), context = contexts.get(contextKey);
      if (context === undefined || canonical(storage.contexts[context]) !== contextKey) fail('STORAGE_CONTEXT', '提交缺少存储上下文');
      const checks = [record.baseHash, record.stateHash, record.opsDigest, record.textDigest].map(value => {
        const key = storeToken(value), hit = hashes.get(key);
        if (hit === undefined || storage.hashes[hit] !== key) fail('STORAGE_CONTEXT', '提交缺少校验上下文');
        return hit;
      });
      const commit: CompactCommit = { id: storeToken(record.id), ...(record.parentId ? { parentId: storeToken(record.parentId) } : {}),
        ...(context ? { context } : {}), checks };
      if (index === 0 || record.binding.messageId !== owner.messageId || record.binding.swipeId !== owner.swipeId)
        commit.binding = [storeToken(record.binding.messageId), storeToken(record.binding.swipeId)];
      const keys = { actions: canonical(record.actions), data: canonical(record.dataPatch), engine: canonical(record.enginePatch),
        feedback: canonical(record.feedback), aliases: canonical(record.aliases) };
      const stored: StoredRecordV4 = { commit };
      if (index === 0) {
        stored.operations = record.actions.map(encodeAction);
        stored.dataPatch = encodePatch(record.dataPatch);
        if (record.enginePatch.length) stored.enginePatch = encodePatch(record.enginePatch);
        if (record.feedback.length) stored.feedback = clone(record.feedback);
      } else {
        if (record.actions.length) {
          if (isPrefix(record.actions, head.actions)) stored.operationsPrefix = record.actions.length;
          else { const from = seen.actions.indexOf(keys.actions); if (from >= 0) stored.operationsFrom = from; else stored.operations = record.actions.map(encodeAction); }
        }
        if (record.dataPatch.length) {
          if (keys.data === seen.data[0]) stored.dataSame = 1;
          else { const from = seen.data.indexOf(keys.data); if (from >= 0) stored.dataFrom = from; else stored.dataPatch = encodePatch(record.dataPatch); }
        }
        if (record.enginePatch.length) {
          const from = seen.engine.indexOf(keys.engine);
          if (from >= 0) stored.engineFrom = from; else stored.enginePatch = encodePatch(record.enginePatch);
        }
        if (record.feedback.length) {
          if (isPrefix(record.feedback, head.feedback)) stored.feedbackPrefix = record.feedback.length;
          else { const from = seen.feedback.indexOf(keys.feedback); if (from >= 0) stored.feedbackFrom = from; else stored.feedback = clone(record.feedback); }
        }
      }
      if (Object.keys(record.aliases).length) {
        const from = seen.aliases.indexOf(keys.aliases);
        if (from >= 0) stored.aliasFrom = from; else stored.aliases = clone(record.aliases);
      }
      seen.actions.push(keys.actions); seen.data.push(keys.data); seen.engine.push(keys.engine);
      seen.feedback.push(keys.feedback); seen.aliases.push(keys.aliases);
      return stored;
    };
    const headStored = encode(head, 0);
    const history = ordered.slice(1).map((record, offset) => encode(record, offset + 1));
    return { version: 4, ...headStored, ...(history.length ? { history } : {}) };
  };
}

export function floorBinding(floor: AnyStoredFloor): { messageId: string; swipeId: string } {
  const binding = floor.commit?.binding;
  if ((floor.version !== 3 && floor.version !== 4) || !Array.isArray(binding) || binding.length !== 2) fail('STORAGE_INVALID', '楼层缺少身份绑定');
  return { messageId: readToken(binding[0]), swipeId: readToken(binding[1]) };
}
export function readFloor(floor: AnyStoredFloor, owner: { messageId: string; swipeId: string }, storage: ReadableStorage): Commit[] {
  if (storage?.version === 4 || floor?.version === 4) {
    if (!floor || floor.version !== 4 || storage?.version !== 4) fail('STORAGE_INVALID', '楼层正式记录格式无效');
    return readFloorV4(floor as StoredFloorV4, owner, storage as StorageV4);
  }
  floor = floor as StoredFloor; storage = storage as CompactStorage;
  if (!floor || typeof floor !== 'object' || Array.isArray(floor)
    || floor.version !== storage?.version || ![2, 3].includes(floor.version) || !Array.isArray(storage.contexts)
    || !floor.commit || typeof floor.commit !== 'object' || !Array.isArray(floor.operations) || !Array.isArray(floor.dataPatch)
    || (floor.history !== undefined && !Array.isArray(floor.history))) fail('STORAGE_INVALID', '楼层正式记录格式无效');
  const modern = storage.version === 3;
  const actions: Action[] = modern ? floor.operations.map(readAction) : clone(floor.operations) as Action[];
  const prefix = <T>(count: number | undefined, values: T[]): T[] | undefined => {
    if (count === undefined) return undefined;
    if (!Number.isInteger(count) || count < 1 || count > values.length) fail('STORAGE_INVALID', '历史共享记录越界');
    return clone(values.slice(0, count));
  };
  return [floor, ...(floor.history ?? [])].map(stored => {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored) || !stored.commit || typeof stored.commit !== 'object') fail('STORAGE_INVALID', '历史共享记录格式无效');
    const metadata = stored.commit, rawContext = storage.contexts[metadata.context ?? 0];
    if (!rawContext || !metadata.id || (stored.operations !== undefined && stored.operationsPrefix !== undefined)
      || (stored.feedback !== undefined && stored.feedbackPrefix !== undefined)
      || (stored.dataSame !== undefined && (stored.dataSame !== 1 || stored.dataPatch !== undefined || !modern))) fail('STORAGE_INVALID', '提交存储上下文或共享记录无效');
    let context: CommitContext, binding = owner;
    if (modern) {
      if (!Array.isArray(rawContext) || !Array.isArray(metadata.checks) || metadata.checks.length !== 4) fail('STORAGE_INVALID', '提交校验上下文无效');
      context = { genesisId: readToken(rawContext[0]), semantics: rawContext[1], chatId: rawContext[2],
        ...(rawContext[3] === undefined ? {} : { generationToken: readToken(rawContext[3]) }) };
      if (metadata.binding !== undefined) {
        if (!Array.isArray(metadata.binding) || metadata.binding.length !== 2) fail('STORAGE_INVALID', '提交绑定无效');
        binding = { messageId: readToken(metadata.binding[0]), swipeId: readToken(metadata.binding[1]) };
      }
    } else { context = rawContext as CommitContext; binding = (metadata.binding ?? owner) as typeof owner; }
    const checks = storage.version === 3 ? metadata.checks!.map(index => {
      const value = storage.hashes?.[index];
      if (!Number.isInteger(index) || typeof value !== 'string') fail('STORAGE_INVALID', '提交校验索引无效');
      return readToken(value);
    }) : [metadata.baseHash!, metadata.stateHash!, metadata.opsDigest!, metadata.textDigest!];
    const { genesisId, semantics, chatId, generationToken } = context;
    return { id: modern ? readToken(metadata.id) : metadata.id, parentId: modern ? metadata.parentId ? readToken(metadata.parentId) : null : metadata.parentId!, genesisId, semantics,
      binding: { chatId, ...clone(binding), ...(generationToken === undefined ? {} : { generationToken }) },
      baseHash: checks[0]!, stateHash: checks[1]!, opsDigest: checks[2]!, textDigest: checks[3]!,
      actions: stored.operations === undefined ? prefix(stored.operationsPrefix, actions) ?? [] : modern ? stored.operations.map(readAction) : clone(stored.operations) as Action[],
      dataPatch: clone(stored.dataSame ? floor.dataPatch! : stored.dataPatch ?? []), enginePatch: clone(stored.enginePatch ?? []),
      feedback: clone(stored.feedback ?? prefix(stored.feedbackPrefix, floor.feedback ?? []) ?? []), aliases: clone(stored.aliases ?? {}) };
  });
}

/** Decode opt-in format 4 back into the same full commits; every reference is bounds-checked. */
function readFloorV4(floor: StoredFloorV4, owner: { messageId: string; swipeId: string }, storage: StorageV4): Commit[] {
  const bodies = storage.actionBodies ?? [], shapes = storage.patchShapes ?? [];
  if (!floor || typeof floor !== 'object' || Array.isArray(floor) || floor.version !== 4
    || storage?.version !== 4 || !Array.isArray(storage.contexts) || !Array.isArray(storage.hashes)
    || !Array.isArray(bodies) || !Array.isArray(shapes)
    || !floor.commit || typeof floor.commit !== 'object' || Array.isArray(floor.commit)
    || !Array.isArray(floor.operations) || !Array.isArray(floor.dataPatch)
    || (floor.history !== undefined && !Array.isArray(floor.history))) fail('STORAGE_INVALID', '楼层正式记录格式无效');
  const records: StoredRecordV4[] = [floor, ...(floor.history ?? [])];
  const decoded: Pick<Commit, 'actions' | 'dataPatch' | 'enginePatch' | 'feedback' | 'aliases'>[] = [];
  const prefix = <T>(count: number | undefined, values: T[]): T[] | undefined => {
    if (count === undefined) return undefined;
    if (!Number.isInteger(count) || count < 1 || count > values.length) fail('STORAGE_INVALID', '历史共享记录越界');
    return clone(values.slice(0, count));
  };
  const actionsOf = (value: unknown): Action[] => {
    if (!Array.isArray(value)) fail('STORAGE_INVALID', '操作记录格式无效');
    return value.map(item => {
      if (!Array.isArray(item) || item.length !== 2) fail('STORAGE_INVALID', '操作记录格式无效');
      const actionId = item[0] as unknown, index = item[1] as unknown;
      if (typeof actionId !== 'string' || !Number.isInteger(index) || (index as number) < 0 || (index as number) >= bodies.length)
        fail('STORAGE_INVALID', '操作共享表引用无效');
      const body = bodies[index as number];
      if (!body || typeof body !== 'object' || Array.isArray(body)) fail('STORAGE_INVALID', '操作共享表条目无效');
      // The identity comes from the tuple; a crafted shared body cannot replace it.
      return readAction({ ...clone(body), actionId } as unknown as StoredAction);
    });
  };
  const patchOf = (value: unknown): Commit['dataPatch'] => {
    if (!Array.isArray(value)) fail('STORAGE_INVALID', '变更记录格式无效');
    return value.map(item => {
      if (!Array.isArray(item) || (item.length !== 1 && item.length !== 2)) fail('STORAGE_INVALID', '变更记录格式无效');
      const index = item[0] as unknown;
      if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= shapes.length) fail('STORAGE_INVALID', '变更共享表引用无效');
      const shape = shapes[index as number];
      if (!shape || typeof shape !== 'object' || Array.isArray(shape)) fail('STORAGE_INVALID', '变更共享表条目无效');
      const operation = clone(shape) as Record<string, unknown>;
      if (item.length === 2) operation.value = clone(item[1]) as Json;
      return operation as unknown as Commit['dataPatch'][number];
    });
  };
  return records.map((stored, index) => {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored) || !stored.commit || typeof stored.commit !== 'object' || Array.isArray(stored.commit))
      fail('STORAGE_INVALID', '历史共享记录格式无效');
    const metadata = stored.commit, rawContext = storage.contexts[metadata.context ?? 0];
    if (!rawContext || !metadata.id) fail('STORAGE_INVALID', '提交存储上下文或共享记录无效');
    const exclusive = (names: (keyof StoredRecordV4)[]) => {
      if (names.filter(name => stored[name] !== undefined).length > 1) fail('STORAGE_INVALID', '提交共享记录字段冲突');
    };
    exclusive(['operations', 'operationsPrefix', 'operationsFrom']);
    exclusive(['dataPatch', 'dataSame', 'dataFrom']);
    exclusive(['enginePatch', 'engineFrom']);
    exclusive(['feedback', 'feedbackPrefix', 'feedbackFrom']);
    exclusive(['aliases', 'aliasFrom']);
    if (index === 0 && (['operationsPrefix', 'operationsFrom', 'dataSame', 'dataFrom', 'engineFrom', 'feedbackPrefix', 'feedbackFrom', 'aliasFrom'] as (keyof StoredRecordV4)[])
      .some(name => stored[name] !== undefined)) fail('STORAGE_INVALID', '当前记录不能引用历史记录');
    if (!Array.isArray(rawContext) || !Array.isArray(metadata.checks) || metadata.checks.length !== 4) fail('STORAGE_INVALID', '提交校验上下文无效');
    const context: CommitContext = { genesisId: readToken(rawContext[0]), semantics: rawContext[1], chatId: rawContext[2],
      ...(rawContext[3] === undefined ? {} : { generationToken: readToken(rawContext[3]) }) };
    let binding = owner;
    if (metadata.binding !== undefined) {
      if (!Array.isArray(metadata.binding) || metadata.binding.length !== 2) fail('STORAGE_INVALID', '提交绑定无效');
      binding = { messageId: readToken(metadata.binding[0]), swipeId: readToken(metadata.binding[1]) };
    }
    const checks = metadata.checks.map(id => {
      if (!Number.isInteger(id)) fail('STORAGE_INVALID', '提交校验索引无效');
      const value = storage.hashes[id];
      if (typeof value !== 'string') fail('STORAGE_INVALID', '提交校验索引无效');
      return readToken(value);
    });
    const earlier = <K extends 'actions' | 'dataPatch' | 'enginePatch' | 'feedback' | 'aliases'>(from: number | undefined, kind: K):
      Pick<Commit, 'actions' | 'dataPatch' | 'enginePatch' | 'feedback' | 'aliases'>[K] => {
      if (!Number.isInteger(from) || (from as number) < 0 || (from as number) >= index) fail('STORAGE_INVALID', '历史共享记录引用越界');
      return decoded[from as number]![kind];
    };
    let actions: Action[];
    if (stored.operations !== undefined) actions = actionsOf(stored.operations);
    else if (stored.operationsPrefix !== undefined) actions = prefix(stored.operationsPrefix, decoded[0]!.actions) ?? [];
    else if (stored.operationsFrom !== undefined) actions = clone(earlier(stored.operationsFrom, 'actions'));
    else actions = [];
    let dataPatch: Commit['dataPatch'];
    if (stored.dataPatch !== undefined) dataPatch = patchOf(stored.dataPatch);
    else if (stored.dataSame !== undefined) {
      if (stored.dataSame !== 1) fail('STORAGE_INVALID', '历史共享记录格式无效');
      dataPatch = clone(decoded[0]!.dataPatch);
    } else if (stored.dataFrom !== undefined) dataPatch = clone(earlier(stored.dataFrom, 'dataPatch'));
    else dataPatch = [];
    let enginePatch: Commit['enginePatch'];
    if (stored.enginePatch !== undefined) enginePatch = patchOf(stored.enginePatch);
    else if (stored.engineFrom !== undefined) enginePatch = clone(earlier(stored.engineFrom, 'enginePatch'));
    else enginePatch = [];
    let feedback: Commit['feedback'];
    if (stored.feedback !== undefined) {
      if (!Array.isArray(stored.feedback)) fail('STORAGE_INVALID', '反馈记录格式无效');
      feedback = clone(stored.feedback);
    } else if (stored.feedbackPrefix !== undefined) feedback = prefix(stored.feedbackPrefix, decoded[0]!.feedback) ?? [];
    else if (stored.feedbackFrom !== undefined) feedback = clone(earlier(stored.feedbackFrom, 'feedback'));
    else feedback = [];
    let aliases: Commit['aliases'];
    if (stored.aliases !== undefined) {
      if (!stored.aliases || typeof stored.aliases !== 'object' || Array.isArray(stored.aliases)) fail('STORAGE_INVALID', '别名记录格式无效');
      aliases = clone(stored.aliases);
    } else if (stored.aliasFrom !== undefined) aliases = clone(earlier(stored.aliasFrom, 'aliases'));
    else aliases = {};
    const { genesisId, semantics, chatId, generationToken } = context;
    const commit: Commit = { id: readToken(metadata.id), parentId: metadata.parentId ? readToken(metadata.parentId) : null, genesisId, semantics,
      binding: { chatId, ...clone(binding), ...(generationToken === undefined ? {} : { generationToken }) },
      baseHash: checks[0]!, stateHash: checks[1]!, opsDigest: checks[2]!, textDigest: checks[3]!,
      actions, dataPatch, enginePatch, feedback, aliases };
    decoded.push({ actions: commit.actions, dataPatch: commit.dataPatch, enginePatch: commit.enginePatch, feedback: commit.feedback, aliases: commit.aliases });
    return commit;
  });
}

export function storeGeneses(archive: Archive) {
  return Object.fromEntries(Object.values(archive.geneses).map(genesis => [storeToken(genesis.id), {
    state: clone(genesis.state), stateHash: storeToken(genesis.stateHash),
    ...(genesis.definitionHash === archive.definitionHash ? {} : { definitionHash: genesis.definitionHash }) }]));
}
export function readGeneses(geneses: Record<string, any>, definitionHash: string): Archive['geneses'] {
  return Object.fromEntries(Object.entries(geneses).map(([key, value]) => {
    const id = readToken(key);
    return [id, { id, definitionHash: value.definitionHash ?? definitionHash, state: clone(value.state), stateHash: readToken(value.stateHash) }];
  }));
}
