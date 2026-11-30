export type ImageTicket = { url: string; expires: number };
const prefix = 'moa-lite.image-tickets.';
const isImageKey = (key: unknown) => typeof key === 'string' && /^source-[0-9a-f]{40}$/.test(key);
// The source-image ID already hashes the URL and headers. Legacy keys included raw request headers.
export function restoreImageTickets(accountId: string, tickets: Map<string, ImageTicket>, storage = localStorage) {
  try {
    const saved = JSON.parse(storage.getItem(prefix + accountId) ?? '[]');
    if (!Array.isArray(saved)) return;
    if (saved.some(([key]) => !isImageKey(key))) storage.removeItem(prefix + accountId);
    for (const [key, value] of saved.slice(-256)) if (isImageKey(key) && typeof value?.url === 'string' && value.url.startsWith('/api/lite/image?ticket=') && value.expires > Date.now()) tickets.set(key, value);
  } catch { /* Storage may be disabled; normal image requests still work. */ }
}
export function persistImageTickets(accountId: string, tickets: Map<string, ImageTicket>, storage = localStorage) {
  try {
    const entries = [...tickets].filter(([key, ticket]) => isImageKey(key) && ticket.expires > Date.now()).slice(-256);
    let value = JSON.stringify(entries);
    while (value.length > 256 * 1024 && entries.length) { entries.shift(); value = JSON.stringify(entries); }
    storage.setItem(prefix + accountId, value);
  } catch { /* Quota or private browsing: cache is optional. */ }
}
export function clearImageTickets(accountId: string, storage = localStorage) {
  try { storage.removeItem(prefix + accountId); } catch {}
}
