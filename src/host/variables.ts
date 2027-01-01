import { clone } from '../json.js';
import type { Archive, Commit, LogicalState } from '../types.js';
import type { HostMessage, SwipeArchive } from './sillytavern.js';
import { compactStorage, compactStorageV4, createFloorWriter, createFloorWriterV4 } from './storage.js';
import { commitsByOwner, headKey } from '../history.js';
import type { ReadableStorage } from './storage.js';

/** Tavern Helper reads message.variables[swipe_id] and chat_metadata.variables. */
export function messageVariableView(record: Commit) {
  const { actions, dataPatch, enginePatch, feedback, aliases, ...commit } = clone(record);
  return { version: 1, derived: true, headId: record.id, operations: actions, dataPatch, enginePatch, feedback, aliases, commit };
}

export function activeVariableView(commit: Commit, state: LogicalState, ready = true, reason = '') {
  return { headId: commit.id, stateHash: commit.stateHash, ready, ...(reason ? { reason } : {}),
    data: clone(state.data), engineState: clone(state.engineState) };
}

function variableSlots(message: HostMessage): Record<string, any>[] {
  const source = message.variables;
  const count = Math.max(message.swipes?.length ?? 1, message.swipe_info?.length ?? 0,
    Array.isArray(source) ? source.length : 0, (message.swipe_id ?? 0) + 1);
  return Array.from({ length: count }, (_, index) => {
    const item = source?.[index];
    return item && typeof item === 'object' && !Array.isArray(item) ? { ...item } : {};
  });
}

/** Store each revision once, in the corresponding standard message variable slot. */
export function writeMessageVariableViews(messages: HostMessage[], archive: Archive, storageKey = 'solve', version: 3 | 4 = 3): ReadableStorage {
  const storage = (version === 4 ? compactStorageV4 : compactStorage)(Object.values(archive.commits));
  const grouped = commitsByOwner(archive), writeFloor = storage.version === 4 ? createFloorWriterV4(storage) : createFloorWriter(storage);
  const owners = new Set(messages.flatMap(message => [message.extra?.[storageKey],
    ...(message.swipe_info ?? []).map(info => info.extra?.[storageKey])]).filter(Boolean).map(saved => headKey(saved)));
  const orphans = Object.values(archive.commits).filter(record => !owners.has(headKey(record.binding)));
  let carriedOrphans = false;
  for (const message of messages) {
    if (message.is_user || message.is_system) continue;
    const hasSolve = Boolean(message.extra?.[storageKey]?.messageId || message.swipe_info?.some(info => info?.extra?.[storageKey]?.messageId));
    if (!hasSolve) continue;
    const slots = variableSlots(message), selected = message.swipe_id ?? 0;
    for (let index = 0; index < slots.length; index++) {
      const saved: SwipeArchive | undefined = index === selected ? message.extra?.[storageKey] : message.swipe_info?.[index]?.extra?.[storageKey];
      const record = saved?.headId ? archive.commits[saved.headId] : undefined;
      if (record && saved?.messageId === record.binding.messageId && saved?.swipeId === record.binding.swipeId && saved?.nativeIndex === index) {
        const records = [...grouped.get(headKey(record.binding)) ?? []];
        if (!carriedOrphans) { records.push(...orphans); carriedOrphans = true; }
        slots[index]![storageKey] = writeFloor(record, records);
      } else delete slots[index]![storageKey];
    }
    message.variables = slots;
    for (const extra of [message.extra, ...(message.swipe_info ?? []).map(info => info.extra)]) if (extra?.[storageKey]) delete extra[storageKey].commits;
  }
  return storage;
}

/** Merge only the target namespace; never replace other namespaces' or scripts' variables. */
export function applyMessageVariableViews(live: HostMessage, saved: HostMessage, storageKey = 'solve'): void {
  const slots = variableSlots(live), projected = variableSlots(saved);
  while (slots.length < projected.length) slots.push({});
  for (let index = 0; index < slots.length; index++) {
    if (projected[index]?.[storageKey]) slots[index]![storageKey] = clone(projected[index]![storageKey]);
    else delete slots[index]![storageKey];
  }
  live.variables = slots;
}

export function variableViews(metadata: Record<string, any>, messages: HostMessage[], storageKey = 'solve') {
  return { active: metadata.variables?.[storageKey] ?? null, messages: messages.map(message => {
    if (message.is_user || message.is_system) return null;
    const slots = variableSlots(message);
    return slots.map(slot => slot[storageKey] ?? null);
  }) };
}
