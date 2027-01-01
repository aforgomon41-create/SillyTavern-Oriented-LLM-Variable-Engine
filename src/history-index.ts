import jsonpatch from 'fast-json-patch';
import type { Operation as JsonPatch } from 'fast-json-patch';
import { EntityLocator, locateEntity } from './entities.js';
import { assertJson, at, canonical, clone, fail, pointer, segments } from './json.js';
import { hasAt, normalizeEntityId, parseReadPath, pathMayChange } from './read-index.js';
import type { Action, Archive, Binding, Commit, CompiledDefinition, Data, Genesis, Json } from './types.js';

export interface HistoryQueryOptions {
  /** Query the lineage ending at this commit instead of the runtime's current head. */
  commitId?: string;
  /** Chronological order; default is oldest first. */
  order?: 'asc' | 'desc';
}

interface ChangeBase {
  /** Position of the commit in the queried lineage (0 is the root commit). */
  order: number;
  commitId: string;
  parentId: string | null;
  binding: Binding;
  actionIds: string[];
  sources: Action['source'][];
  existsBefore: boolean;
  existsAfter: boolean;
  before?: Json;
  after?: Json;
  /** Data patch operations in this commit that can touch the queried value. */
  patches: JsonPatch[];
}

export interface FieldHistoryEntry extends ChangeBase {
  /** Resolved JSON Pointer of the queried field. */
  path: string;
}

export interface EntityHistoryEntry extends ChangeBase {
  entityId: string;
  pointerBefore?: string;
  pointerAfter?: string;
}

interface TimelineOp { raw: JsonPatch; parts: string[]; complex: boolean }
interface TimelineCommit { commit: Commit; order: number; ops: TimelineOp[] }

function applyStep(data: Data, step: TimelineCommit): Data {
  try {
    const next = jsonpatch.applyPatch(data, clone(step.commit.dataPatch), true, true, true).newDocument as Data;
    assertJson(next);
    return next;
  } catch {
    fail('PATCH_CORRUPT', `状态补丁无效：${step.commit.id}`);
  }
}

function ordered<T>(entries: T[], options: HistoryQueryOptions): T[] {
  const order = options.order ?? 'asc';
  if (order !== 'asc' && order !== 'desc') fail('INVALID_ARGUMENT', 'order 只能是 asc 或 desc');
  const result = clone(entries);
  if (order === 'desc') result.reverse();
  return result;
}

function baseEntry(step: TimelineCommit, beforeExists: boolean, before: Json | undefined, afterExists: boolean, after: Json | undefined, patches: JsonPatch[]): ChangeBase {
  const commit = step.commit;
  return {
    order: step.order,
    commitId: commit.id,
    parentId: commit.parentId,
    binding: clone(commit.binding),
    actionIds: commit.actions.map(action => action.actionId),
    sources: [...new Set(commit.actions.map(action => action.source))],
    existsBefore: beforeExists,
    existsAfter: afterExists,
    ...(beforeExists ? { before: before as Json } : {}),
    ...(afterExists ? { after: after as Json } : {}),
    patches
  };
}

/**
 * One lazily-built index for a single lineage (root -> target commit). The lineage
 * metadata and parsed patch paths are built on first use. Field and entity histories
 * are each computed on first query and cached for this lineage; callers always receive
 * detached copies. The index is read-only and never writes to the archive or runtime.
 */
export class LineageHistoryIndex {
  readonly genesis: Genesis;
  private readonly timeline: TimelineCommit[];
  private readonly fieldCache = new Map<string, FieldHistoryEntry[]>();
  private readonly entityCache = new Map<string, EntityHistoryEntry[]>();
  private finalData?: Data;
  private targetLocator?: EntityLocator;
  /** Number of field/entity timelines actually computed (cache misses). */
  fieldBuilds = 0;
  entityBuilds = 0;

  constructor(readonly definition: CompiledDefinition, archive: Archive, targetId: string) {
    if (!Object.hasOwn(archive.commits, targetId)) fail('BROKEN_HISTORY', `找不到提交：${targetId}`);
    const chain: Commit[] = [], seen = new Set<string>();
    let current: string | null = targetId;
    while (current) {
      if (seen.has(current)) fail('HISTORY_CYCLE', '历史父链出现循环');
      seen.add(current);
      const commit: Commit | undefined = Object.hasOwn(archive.commits, current) ? archive.commits[current] : undefined;
      if (!commit || commit.id !== current) fail('BROKEN_HISTORY', `缺少提交：${current}`);
      chain.push(commit); current = commit.parentId;
    }
    chain.reverse();
    const root = chain[0]!;
    const genesis = Object.hasOwn(archive.geneses, root.genesisId) ? archive.geneses[root.genesisId] : undefined;
    if (!genesis || genesis.definitionHash !== archive.definitionHash) fail('GENESIS_CORRUPT', '开局状态损坏或定义不符');
    this.genesis = genesis;
    this.timeline = chain.map((commit, order) => ({
      commit, order,
      ops: commit.dataPatch.map(raw => {
        try {
          return { raw, parts: segments(raw.path), complex: raw.op !== 'add' && raw.op !== 'replace' && raw.op !== 'remove' };
        } catch { fail('PATCH_CORRUPT', `状态补丁无效：${commit.id}`); }
      })
    }));
  }

  private ensureFinalData(): Data {
    if (this.finalData) return this.finalData;
    let data = clone(this.genesis.state.data);
    for (const step of this.timeline) if (step.ops.length) data = applyStep(data, step);
    this.finalData = data;
    return data;
  }

  private resolveFieldParts(path: string): string[] {
    const parsed = parseReadPath(path);
    if (parsed.kind === 'value') return parsed.parts;
    this.targetLocator ??= new EntityLocator(this.definition, { data: this.ensureFinalData(), engineState: this.genesis.state.engineState });
    return this.targetLocator.resolve(parsed.path);
  }

  private computeField(parts: string[]): FieldHistoryEntry[] {
    let data: Data = clone(this.genesis.state.data);
    const entries: FieldHistoryEntry[] = [];
    for (const step of this.timeline) {
      if (!step.ops.length) continue;
      const relevant = step.ops.some(op => op.complex || pathMayChange(op.parts, parts));
      if (!relevant) { data = applyStep(data, step); continue; }
      const beforeExists = hasAt(data, parts);
      const before = beforeExists ? clone(at(data, parts)) as Json : undefined;
      data = applyStep(data, step);
      const afterExists = hasAt(data, parts);
      const after = afterExists ? clone(at(data, parts)) as Json : undefined;
      if (beforeExists === afterExists && (!beforeExists || canonical(before) === canonical(after))) continue;
      const patches = step.ops.filter(op => op.complex || pathMayChange(op.parts, parts)).map(op => clone(op.raw));
      entries.push({ ...baseEntry(step, beforeExists, before, afterExists, after, patches), path: pointer(parts) });
    }
    this.finalData ??= data;
    return entries;
  }

  private computeEntity(id: string): EntityHistoryEntry[] {
    let data: Data = clone(this.genesis.state.data);
    let pointerParts = locateEntity(this.definition, data, id);
    const entries: EntityHistoryEntry[] = [];
    for (const step of this.timeline) {
      if (!step.ops.length) continue;
      const mayTouch = !pointerParts || step.ops.some(op => op.complex || pathMayChange(op.parts, pointerParts!));
      if (!mayTouch) { data = applyStep(data, step); continue; }
      const beforeParts = pointerParts;
      const beforeExists = !!beforeParts;
      const beforePointer = beforeParts ? pointer(beforeParts) : undefined;
      const before = beforeParts ? clone(at(data, beforeParts)) as Json : undefined;
      data = applyStep(data, step);
      const afterParts = locateEntity(this.definition, data, id);
      pointerParts = afterParts;
      const afterExists = !!afterParts;
      if (!beforeExists && !afterExists) continue;
      const afterPointer = afterParts ? pointer(afterParts) : undefined;
      const after = afterParts ? clone(at(data, afterParts)) as Json : undefined;
      const pointerChanged = beforePointer !== afterPointer;
      const valueChanged = beforeExists !== afterExists || (beforeExists && canonical(before) !== canonical(after));
      if (!pointerChanged && !valueChanged) continue;
      const patches = step.ops.filter(op => op.complex
        || (beforeParts && pathMayChange(op.parts, beforeParts))
        || (afterParts && pathMayChange(op.parts, afterParts))).map(op => clone(op.raw));
      entries.push({
        ...baseEntry(step, beforeExists, before, afterExists, after, patches),
        entityId: id,
        ...(beforePointer !== undefined ? { pointerBefore: beforePointer } : {}),
        ...(afterPointer !== undefined ? { pointerAfter: afterPointer } : {})
      });
    }
    this.finalData ??= data;
    return entries;
  }

  /** Changes of one resolved field along this lineage, oldest first unless reversed. */
  field(path: string, options: HistoryQueryOptions = {}): FieldHistoryEntry[] {
    const parts = this.resolveFieldParts(path);
    const key = pointer(parts);
    let entries = this.fieldCache.get(key);
    if (!entries) {
      entries = this.computeField(parts);
      if (this.fieldCache.size >= 16) this.fieldCache.delete(this.fieldCache.keys().next().value!);
      this.fieldCache.set(key, entries); this.fieldBuilds++;
    }
    return ordered(entries, options);
  }

  /** Changes of one entity (including creation, deletion and moves) along this lineage. */
  entity(id: string, options: HistoryQueryOptions = {}): EntityHistoryEntry[] {
    const normalized = normalizeEntityId(id);
    let entries = this.entityCache.get(normalized);
    if (!entries) {
      entries = this.computeEntity(normalized);
      if (this.entityCache.size >= 8) this.entityCache.delete(this.entityCache.keys().next().value!);
      this.entityCache.set(normalized, entries); this.entityBuilds++;
    }
    return ordered(entries, options);
  }
}

export interface HistoryIndexStats { lineageBuilds: number; fieldBuilds: number; entityBuilds: number }

/**
 * Lazy history-query facade exposed as `runtime.indexes`. No history work happens until
 * field/entity methods are called. Indexes are cached per archive object and target commit.
 */
export class RuntimeIndexes {
  private cache = new WeakMap<Archive, Map<string, LineageHistoryIndex>>();
  private counters: HistoryIndexStats = { lineageBuilds: 0, fieldBuilds: 0, entityBuilds: 0 };
  constructor(private readonly definition: CompiledDefinition, private readonly getArchive: () => Archive, private readonly getHead: () => string) {}

  private index(commitId?: string): LineageHistoryIndex {
    if (commitId !== undefined && (typeof commitId !== 'string' || !commitId)) fail('INVALID_ARGUMENT', 'commitId 必须是非空字符串');
    const archive = this.getArchive();
    const targetId = commitId ?? this.getHead();
    let byTarget = this.cache.get(archive);
    if (!byTarget) { byTarget = new Map(); this.cache.set(archive, byTarget); }
    let index = byTarget.get(targetId);
    if (!index) {
      index = new LineageHistoryIndex(this.definition, archive, targetId);
      if (byTarget.size >= 3) byTarget.delete(byTarget.keys().next().value!);
      byTarget.set(targetId, index);
      this.counters.lineageBuilds++;
    }
    return index;
  }

  field(path: string, options: HistoryQueryOptions = {}): FieldHistoryEntry[] {
    const index = this.index(options.commitId);
    const before = index.fieldBuilds;
    const result = index.field(path, options);
    this.counters.fieldBuilds += index.fieldBuilds - before;
    return result;
  }
  fieldHistory(path: string, options: HistoryQueryOptions = {}): FieldHistoryEntry[] { return this.field(path, options); }

  entity(id: string, options: HistoryQueryOptions = {}): EntityHistoryEntry[] {
    const index = this.index(options.commitId);
    const before = index.entityBuilds;
    const result = index.entity(id, options);
    this.counters.entityBuilds += index.entityBuilds - before;
    return result;
  }
  entityHistory(id: string, options: HistoryQueryOptions = {}): EntityHistoryEntry[] { return this.entity(id, options); }

  getStats(): HistoryIndexStats { return { ...this.counters }; }
  clear(): void { this.cache = new WeakMap(); this.counters = { lineageBuilds: 0, fieldBuilds: 0, entityBuilds: 0 }; }
}
