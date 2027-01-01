import { fail } from '../json.js';
import { floorBinding } from './storage.js';
import { readToken, storeToken } from './storage-tokens.js';
import type { HostMessage } from './sillytavern.js';
import type { Archive } from '../types.js';

export interface SwipeDeletionEvent { messageId: number; swipeId: number; newSwipeId: number }
export interface ShiftedSwipeVariables { message: HostMessage; previous: Record<string, any>[]; slots: Record<string, any>[] }

/** Shift message.variables slots ONCE for a swipe deletion, preserving sibling namespaces and foreign fields. */
export function shiftSwipeVariables(messages: HostMessage[], event: SwipeDeletionEvent): ShiftedSwipeVariables {
  const message = messages[event.messageId];
  if (!message?.swipes?.length || !Number.isInteger(event.newSwipeId) || typeof message.swipes[event.newSwipeId] !== 'string'
    || !Number.isInteger(event.swipeId) || event.swipeId < 0 || event.swipeId > message.swipes.length) fail('STORAGE_INVALID', '删除后的回复版本无效');
  const previous: Record<string, any>[] = Array.from({ length: Math.max(message.variables?.length ?? 0, message.swipes.length) }, (_, index) => ({ ...message.variables?.[index] }));
  // Helper may have shifted variables already. Otherwise shift the whole slot once, including foreign fields.
  const slots = previous.length === message.swipes.length + 1
    ? previous.filter((_slot, index) => index !== event.swipeId) : previous.slice(0, message.swipes.length);
  message.variables = slots;
  message.extra ??= {};
  message.mes = message.swipes[event.newSwipeId]!;
  return { message, previous, slots };
}

/** Rebind one namespace's floor pointers and headId on an already-shifted message.variables array. */
export function rebindSwipeDeletionNamespace(
  message: HostMessage,
  archive: Archive,
  event: SwipeDeletionEvent,
  storageKey = 'solve',
  previousSlots: Record<string, any>[] = message.variables ?? [],
): void {
  const records = new Map(previousSlots.flatMap(slot => slot?.[storageKey]?.commit?.id ? [[readToken(slot[storageKey].commit.id), slot[storageKey]] as const] : []));
  const slots = (message.variables ?? []) as Record<string, any>[];
  for (let index = 0; index < slots.length; index++) {
    const saved = message.swipe_info?.[index]?.extra?.[storageKey];
    const headId = index < (message.swipes?.length ?? 0) && saved ? saved.headId ?? (saved.ref ? readToken(saved.ref) : undefined) : undefined;
    const commit = headId ? archive.commits[headId] : undefined;
    if (!commit) { delete slots[index]![storageKey]; continue; }
    const floor = records.get(commit.id);
    if (!floor) fail('STORAGE_MISSING', '删除后缺少存活回复的正式变量');
    slots[index]![storageKey] = floor;
    const meta = { messageId: commit.binding.messageId, swipeId: commit.binding.swipeId, nativeIndex: index, headId: commit.id };
    if (floor.version === 3 || floor.version === 4) {
      const compact = { ref: storeToken(commit.id), ...(index ? { index } : {}), ...(saved.commits ? { commits: saved.commits } : {}) };
      for (const [k, v] of Object.entries(meta)) {
        Object.defineProperty(compact, k, { value: v, writable: true, configurable: true, enumerable: false });
      }
      message.swipe_info![index]!.extra![storageKey] = compact;
    } else {
      message.swipe_info![index]!.extra![storageKey] = { ...meta, ...(saved.commits ? { commits: saved.commits } : {}) };
    }
  }
  message.variables = slots;
  message.extra ??= {};
  const selected = message.swipe_info?.[event.newSwipeId]?.extra?.[storageKey];
  if (selected) {
    const copy = { ...selected };
    if (selected.ref !== undefined) {
      for (const k of ['messageId', 'swipeId', 'nativeIndex', 'headId'] as const) {
        if (selected[k] !== undefined) Object.defineProperty(copy, k, { value: selected[k], writable: true, configurable: true, enumerable: false });
      }
    }
    message.extra[storageKey] = copy;
  } else delete message.extra[storageKey];
}

/** 1.19 emits deletion before switching displayed text; stable identities survive index shifts. */
export function reconcileSwipeDeletion(messages: HostMessage[], archive: Archive, event: SwipeDeletionEvent, storageKey = 'solve'): void {
  const shifted = shiftSwipeVariables(messages, event);
  rebindSwipeDeletionNamespace(shifted.message, archive, event, storageKey, shifted.previous);
}

// A streamed reroll can copy a previous candidate's compact reference into
// swipe_info while the message already owns a new, uncommitted identity.
// Only ignore the redundant copy when it cannot own any formal record.
function copiedEmptySwipe(message: HostMessage, key: string, slot: number, extra?: Record<string, any>): boolean {
  const active = message.extra?.[key], copy = extra?.[key], count = message.swipes?.length;
  return !!count && slot === message.swipe_id && slot >= 0 && slot < count
    && message.swipes?.[slot] === message.mes && message.swipe_info?.length === count
    && extra === message.swipe_info[slot]?.extra && extra !== message.extra
    && !!active?.messageId && !!active.swipeId && active.nativeIndex === slot
    && !active.ref && !active.headId && !active.commits
    && Number.isInteger(copy?.index) && copy.index >= 0 && copy.index < slot
    && Object.keys(copy).every(k => k === 'ref' || k === 'index')
    && Array.isArray(message.variables) && message.variables.length === count
    && message.variables.every((v: Record<string, unknown> | null) => v?.[key] == null);
}

/** Hydrate only host identity pointers; persisted floor records stay compact and readable. */
export function expandPointers(messages: HostMessage[], storageKey = 'solve'): void {
  for (const message of messages) {
    const selected = message.swipe_id ?? 0;
    const targets: Array<{ extra: Record<string, any> | undefined; isActive: boolean; slotIndex: number }> = [
      { extra: message.extra, isActive: true, slotIndex: selected },
      ...(message.swipe_info ?? []).map((info, i) => ({ extra: info?.extra, isActive: i === selected, slotIndex: i })),
    ];
    for (const { extra, isActive, slotIndex } of targets) {
      const saved = extra?.[storageKey];
      if (!saved || saved.ref === undefined) continue;
      if (Object.getOwnPropertyDescriptor(saved, 'messageId')?.enumerable === false) continue;
      const refId = readToken(saved.ref);
      const declaredIndex = saved.index ?? 0;
      let resolvedIndex = declaredIndex;
      let floor = message.variables?.[resolvedIndex]?.[storageKey];
      if (!Number.isInteger(resolvedIndex) || resolvedIndex < 0 || ![3, 4].includes(floor?.version) || readToken(floor.commit?.id) !== refId) {
        const slotFloor = message.variables?.[slotIndex]?.[storageKey];
        if ([3, 4].includes(slotFloor?.version) && readToken(slotFloor.commit?.id) === refId) {
          resolvedIndex = slotIndex;
          floor = slotFloor;
        } else {
          const found = (message.variables ?? []).findIndex((v: any) => [3, 4].includes(v?.[storageKey]?.version) && readToken(v[storageKey].commit?.id) === refId);
          if (found >= 0) {
            resolvedIndex = found;
            floor = message.variables![found]![storageKey];
          } else if (!isActive || copiedEmptySwipe(message, storageKey, slotIndex, extra)) {
            delete extra![storageKey];
            continue;
          } else {
            fail('STORAGE_MISSING', '楼层正式记录缺少或回复指针不一致');
          }
        }
      }
      if (!isActive && resolvedIndex !== slotIndex) {
        const ownerExtra = resolvedIndex === selected
          ? message.extra?.[storageKey]
          : message.swipe_info?.[resolvedIndex]?.extra?.[storageKey];
        if (ownerExtra?.ref === saved.ref) {
          delete extra![storageKey];
          continue;
        }
      }
      const expanded = { ref: saved.ref, ...(resolvedIndex ? { index: resolvedIndex } : {}), ...(saved.commits ? { commits: saved.commits } : {}) };
      for (const [key, value] of Object.entries({ ...floorBinding(floor), nativeIndex: resolvedIndex, headId: refId }))
        Object.defineProperty(expanded, key, { value, writable: true, configurable: true, enumerable: false });
      extra![storageKey] = expanded;
    }
    // A host can replace message.extra during a swipe while retaining the
    // selected slot. Restore only the pointer verified against that exact
    // slot's formal record above. A fresh overswipe has no such slot.
    const choice = message.swipe_info?.[selected]?.extra?.[storageKey];
    if (!message.extra?.[storageKey] && choice?.ref !== undefined && choice.nativeIndex === selected &&
        choice.headId && message.swipes?.[selected] === message.mes) {
      (message.extra ??= {})[storageKey] = Object.defineProperties({}, Object.getOwnPropertyDescriptors(choice));
    }
  }
}
export function compactPointers(messages: HostMessage[], storageKey = 'solve'): void {
  for (const message of messages) {
    for (const extra of [message.extra, ...(message.swipe_info ?? []).map(info => info.extra)]) {
      const saved = extra?.[storageKey];
      if (!saved?.headId) continue;
      const index = saved.nativeIndex, floor = message.variables?.[index]?.[storageKey];
      if (![3, 4].includes(floor?.version) || readToken(floor.commit.id) !== saved.headId) fail('STORAGE_HEAD_MISMATCH', '无法保存回复指针');
      const binding = floorBinding(floor);
      if (binding.messageId !== saved.messageId || binding.swipeId !== saved.swipeId) fail('STORAGE_HEAD_MISMATCH', '无法保存消息绑定');
      extra![storageKey] = { ref: storeToken(saved.headId), ...(index ? { index } : {}) };
    }
  }
}
