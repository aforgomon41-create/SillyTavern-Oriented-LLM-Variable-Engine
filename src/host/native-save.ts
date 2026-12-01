import { archiveFromChat, browserWriteLock } from './sillytavern.js';

/** Lightweight serialization for unbound saves: never blocks non-SOLVE chats or group chats. */
export async function guardUnboundNativeSave(body: any, _headers: Record<string, string>, _fetcher: typeof fetch, send: () => Promise<Response>): Promise<Response> {
  if (!body?.file_name) return send();
  return browserWriteLock(`solve:${body.file_name}`, async () => {
    // Only warn in console if an unbound save strips an active in-memory SOLVE header; never block the tavern's save.
    try {
      const incoming = Array.isArray(body.chat) && body.chat.length ? archiveFromChat(body.chat[0].chat_metadata ?? {}, body.chat.slice(1)) : undefined;
      if (!incoming && body.chat?.[0]?.chat_metadata?.solve) console.warn('[SOLVE] 原生保存携带了未完整解析的 SOLVE 元数据');
    } catch { /* ignore */ }
    return send();
  });
}
