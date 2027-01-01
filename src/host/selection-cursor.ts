import type { HostMessage } from './sillytavern.js';
import type { SolveRuntime } from '../runtime.js';

type Marker = {
  index: number;
  message: HostMessage;
  swipe: number;
  count: number;
  head?: string;
  ref?: string;
  text?: string;
};

/**
 * Reuse a verified parent between host events. A missed swipe can still be
 * detected at multi-choice rows; an edit can introduce an action in a plain
 * row. No commit decoding or cloning is involved in these probes.
 */
export class SelectionCursor {
  private readonly revision: number;
  private readonly watched: Marker[] = [];
  private length: number;
  private tail?: Marker;
  private anchor?: Marker;
  private head?: string;

  constructor(private runtime: SolveRuntime, private chat: HostMessage[], private key: string, private inBand: boolean) {
    this.revision = runtime.getRevision();
    this.length = chat.length;
  }

  private mark(index: number, message: HostMessage): Marker {
    const p = message.extra?.[this.key];
    return { index, message, swipe: message.swipe_id ?? 0, count: message.swipes?.length ?? 1,
      head: p?.headId, ref: p?.ref, text: !p?.headId && this.inBand ? message.mes : undefined };
  }

  observe(index: number, message: HostMessage) {
    if (message.is_user || message.is_system) return;
    const recorded = message.extra?.[this.key]?.headId;
    if (recorded) this.anchor = this.mark(index, message);
    if ((message.swipes?.length ?? 1) > 1 || (!recorded && this.inBand)) this.watched.push(this.mark(index, message));
  }

  confirm(head: string) {
    this.head = head;
    const last = this.chat.at(-1);
    if (last) this.tail = this.mark(this.chat.length - 1, last);
  }

  private unchanged(mark?: Marker) {
    if (!mark) return true;
    const m = this.chat[mark.index];
    if (!m || m !== mark.message || (m.swipe_id ?? 0) !== mark.swipe ||
        (m.swipes?.length ?? 1) !== mark.count || (mark.text !== undefined && mark.text !== m.mes)) return false;
    const p = m.extra?.[this.key];
    return p?.headId === mark.head && p?.ref === mark.ref;
  }

  current(runtime: SolveRuntime, chat: HostMessage[]): string | undefined {
    if (!this.head || runtime !== this.runtime || runtime.getRevision() !== this.revision ||
        chat !== this.chat || chat.length < this.length || !this.unchanged(this.anchor) || !this.unchanged(this.tail)) return;
    for (const row of this.watched) if (!this.unchanged(row)) return;
    // Ordinary turns append uncommitted rows. A restored/reinserted row
    // carrying history instead requires validation before trusting the tail.
    for (let i = this.length; i < chat.length; i++) {
      const m = chat[i]!, pointer = m.extra?.[this.key];
      if (pointer?.headId || pointer?.ref || m.swipe_info?.[m.swipe_id ?? 0]?.extra?.[this.key]?.ref ||
          m.variables?.[m.swipe_id ?? 0]?.[this.key]) return;
    }
    if (chat.length > this.length) {
      for (let i = this.length; i < chat.length; i++) this.observe(i, chat[i]!);
      this.tail = this.mark(chat.length - 1, chat.at(-1)!);
      this.length = chat.length;
    }
    return this.head;
  }
}
