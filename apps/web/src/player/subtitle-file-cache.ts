import type { SubtitleTrack } from '@moa/shared';
function stored(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

const imports = new WeakMap<SubtitleTrack, Blob>();
export function importedTrack(label: string, format: SubtitleTrack['format'], choiceId: string, blob: Blob): SubtitleTrack {
  const track: SubtitleTrack = { id: 'upload-' + crypto.randomUUID(), label, format, choiceId, source: 'upload', url: URL.createObjectURL(blob) };
  imports.set(track, blob);
  return track;
}
const databaseName = (account: string) => 'moa-lite.subtitle-files.' + account;
async function withFiles<T>(account: string, mode: IDBTransactionMode, use: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(databaseName(account), 1);
    open.onupgradeneeded = () => open.result.createObjectStore('files');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('files', mode);
      let result: T;
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
      use(tx.objectStore('files'), value => { result = value; });
    };
  });
}

/** Only the chosen, converted file enters the local cache. The raw archive never does. */
export function cacheSelectedUpload(track: SubtitleTrack, episodeId?: string) {
  const blob = imports.get(track), account = stored('moa-lite.account'), profile = stored('moa.profile');
  if (!blob || !track.choiceId || !account || !profile || blob.size > 10 * 1024 * 1024) return;
  const key = JSON.stringify([profile, track.choiceId]);
  return withFiles(account, 'readwrite', store => {
    store.put({ key, blob, episodeId, label: track.label, format: track.format, saved: Date.now() }, key);
    const all = store.getAll();
    all.onsuccess = () => {
      let bytes = 0, count = 0;
      for (const row of all.result.sort((a,b) => b.saved-a.saved || Number(b.key === key)-Number(a.key === key))) {
        bytes += row.blob.size;
        if (++count > 32 || bytes > 16 * 1024 * 1024) store.delete(row.key);
      }
    };
  }).catch(() => {});
}

export async function cachedUpload(choiceId: string, signal: AbortSignal): Promise<SubtitleTrack | null> {
  const account = stored('moa-lite.account'), profile = stored('moa.profile');
  if (!account || !profile) return null;
  const row = await withFiles<{ label: string; format: SubtitleTrack['format']; blob: Blob } | undefined>(account, 'readonly', (store, done) => {
    const read = store.get(JSON.stringify([profile, choiceId]));
    read.onsuccess = () => done(read.result);
  }).catch(() => undefined);
  if (!row || signal.aborted || stored('moa-lite.account') !== account || stored('moa.profile') !== profile) return null;
  return importedTrack(row.label, row.format, choiceId, row.blob);
}

export function forgetSubtitleFiles(account: string) {
  return new Promise<void>(resolve => {
    const request = indexedDB.deleteDatabase(databaseName(account));
    request.onsuccess = request.onerror = () => resolve();
  });
}

export async function localUploadShelf() {
  const account = stored('moa-lite.account'), profile = stored('moa.profile');
  if (!account || !profile) return [];
  return withFiles<Array<{id: string; label: string; format: 'vtt' | 'ass'; episodeId?: string}>>(account,'readonly',(store,done) => {
    const request = store.getAll();
    request.onsuccess = () => done(request.result.flatMap(row => {
      const [owner, id] = JSON.parse(row.key);
      return owner === profile ? [{id,label:row.label,format:row.format,episodeId:row.episodeId}] : [];
    }));
  });
}

export async function removeLocalUpload(choiceId: string) {
  const account = stored('moa-lite.account'), profile = stored('moa.profile');
  if (account && profile) await withFiles(account,'readwrite',store => { store.delete(JSON.stringify([profile,choiceId])); });
}
