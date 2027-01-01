import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { canonical, fail } from '../json.js';
import { floorBinding, readFloor, type ReadableStorage } from './storage.js';
import type { HostMessage } from './sillytavern.js';
import { readToken, storeToken } from './storage-tokens.js';

function textMatches(text: string, digest: string) {
  return 'sha256:' + bytesToHex(sha256(new TextEncoder().encode(canonical(text)))) === digest;
}

// A host may reorder swipe_info and the corresponding variables in separate
// operations. Move only this namespace and only for a complete, one-to-one
// assignment proven by both the stored commit and the selected reply text.
function alignedSlots(message: HostMessage, key: string, storage: ReadableStorage | undefined) {
  const slots: Record<string, any>[] = message.variables;
  const choices = message.swipes, info = message.swipe_info;
  if (!storage || !choices || !info || choices.length < 2 ||
      choices.length !== info.length || choices[message.swipe_id ?? 0] !== message.mes) return slots;
  if (!info.some((s, i) => s?.extra?.[key]?.ref && s.extra[key].ref !== slots[i]?.[key]?.commit?.id)) return slots;
  const records = new Map<string, number>();
  for (const [i, slot] of slots.entries()) {
    const record = slot?.[key];
    if (!record) continue;
    const id = record.commit?.id;
    if (!id || record.version !== storage.version || records.has(id)) return slots;
    records.set(id, i);
  }
  const moves = new Map<number, number>();
  const used = new Set<number>();
  for (const [to, s] of info.entries()) {
    const ref = s?.extra?.[key]?.ref;
    if (!ref) continue;
    const from = records.get(ref);
    if (from === undefined || used.has(from)) return slots;
    used.add(from);
    if (from !== to) moves.set(from, to);
  }
  if (!moves.size || used.size !== records.size) return slots;
  let messageId: string | undefined;
  const ids = new Set<string>();
  for (const from of used) {
    const record = slots[from]![key], owner = floorBinding(record);
    if ((messageId && messageId !== owner.messageId) || ids.has(owner.swipeId)) return slots;
    messageId = owner.messageId;
    ids.add(owner.swipeId);
    const to = moves.get(from);
    if (to === undefined) continue;
    const active = message.extra?.[key];
    if (to === (message.swipe_id ?? 0) && active && !active.ref) return slots;
    const text = choices[to];
    if (typeof text !== 'string' || choices.indexOf(text) !== choices.lastIndexOf(text)
        || !textMatches(text, readFloor(record, owner, storage)[0]!.textDigest)) return slots;
  }
  const copy = slots.map(s => ({ ...s }));
  for (const from of moves.keys()) delete copy[from]![key];
  for (const [from, to] of moves) (copy[to] ??= {})[key] = slots[from]![key];
  return copy;
}

/**
 * Reconstruct only pointers, never actions or state. Slot order alone cannot
 * prove ownership after a host clone, slot deletion, or partially written swipe.
 * Keep the normal path to comparisons of the compact IDs (no hashing or replay).
 */
export function repairPointers(message: HostMessage, key: string, storage?: ReadableStorage) {
  if (message.is_user || message.is_system || !Array.isArray(message.variables)) return;
  const selected = message.swipe_id ?? 0;
  const slots = alignedSlots(message, key, storage);
  const current = message.extra?.[key];
  const swipes = message.swipes;
  const count = swipes?.length ?? 1;
  const pending: { index: number; ref: string; active: boolean }[] = [];
  const textAt = (i: number) => swipes ? swipes[i] : i === 0 ? message.mes : undefined;

  for (let i = 0; i < slots.length && i < count; i++) {
    const floor = slots[i]?.[key];
    if (floor?.version !== 3 && floor?.version !== 4) continue;
    const active = i === selected;
    const mirror = message.swipe_info?.[i]?.extra?.[key];
    const raw = floor.commit?.id;
    if (typeof raw !== 'string') fail('STORAGE_INVALID', '正式记录缺少提交编号');
    // The active owner and the per-swipe owner are independent copies.
    if ((!active || current?.ref === raw) && (mirror?.ref === raw || (!swipes && active))) continue;
    const text = textAt(i);
    if (typeof text !== 'string' || (active && text !== message.mes)) continue;
    if (!mirror?.ref && (!active || !current?.ref) && slots.some((peer: any, j: number) =>
      j !== i && peer?.[key]?.commit?.id === raw && message.swipe_info?.[j]?.extra?.[key]?.ref === raw)) continue;
    const owner = floorBinding(floor);
    const ref = storeToken(readToken(raw));
    const pointers = active ? [current, mirror] : [mirror];
    // An explicit new identity, an orphan carrier or an uncompressed pending
    // transaction must not be overwritten by a leftover variable slot.
    if (pointers.some(p => p && (p.commits || (p.ref === undefined &&
      Object.keys(p).some(k => k !== 'index' && k !== 'ref') &&
      (p.messageId !== owner.messageId || p.swipeId !== owner.swipeId || p.nativeIndex !== i))))) continue;
    const independent = pointers.some(p => p?.ref === ref);
    if (!independent && !storage) continue;
    if (storage) {
      const record = readFloor(floor, owner, storage)[0]!;
      if (!textMatches(text, record.textDigest)) {
        // A surviving exact reference may be a legitimate edit. Normal edit
        // validation must decide whether it needs replay.
        if (independent && pointers.every(p => !p || p.ref === ref)) continue;
        fail('STORAGE_HEAD_MISMATCH', '当前候选正文无法证明变量归属，保留原记录');
      }
      if (!independent && swipes?.some((s, j) => j !== i && s === text))
        fail('STORAGE_HEAD_MISMATCH', '多个候选正文相同，无法唯一确定变量归属');
    }
    for (let j = 0; j < slots.length; j++) {
      if (j === i) continue;
      const other = slots[j]?.[key];
      if (!other || ![3, 4].includes(other.version)) continue;
      const peer = floorBinding(other);
      if (peer.messageId !== owner.messageId || peer.swipeId === owner.swipeId || other.commit?.id === raw)
        fail('STORAGE_HEAD_MISMATCH', '同楼变量身份冲突，无法自动修复');
    }
    pending.push({ index: i, ref, active });
  }

  if (slots !== message.variables) message.variables = slots;
  for (const { index, ref, active } of pending) {
    const compact = { ref, ...(index ? { index } : {}) };
    if (active) (message.extra ??= {})[key] = { ...compact };
    // Rebuild a missing mirror only when the host has a real swipe slot.
    if (message.swipe_info?.[index] || swipes?.[index] !== undefined) {
      const list = message.swipe_info ??= [];
      while (list.length <= index) list.push({});
      const info = list[index] ??= {};
      (info.extra ??= {})[key] = compact;
    }
  }
}
