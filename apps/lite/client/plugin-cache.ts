import type { WebsitePluginPackage } from '@moa/shared';
let opening: Promise<IDBDatabase> | undefined;
async function files() {
  return (opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('moa-lite-plugin-files', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      opening = undefined;
      reject(req.error);
    };
  }));
}
export async function readPlugin(account: string, hash: string): Promise<WebsitePluginPackage | undefined> {
  const db = await files();
  return new Promise((resolve, reject) => {
    const req = db.transaction('files').objectStore('files').get([account, hash]);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
export async function cachePlugin(account: string, hash: string, value: WebsitePluginPackage) {
  const db = await files();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').put(value, [account, hash]);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
export async function prunePlugins(account: string, keep: string[]) {
  const db = await files();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite'),
      store = tx.objectStore('files');
    const req = store.openKeyCursor(IDBKeyRange.bound([account, ''], [account, '\uffff']));
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        if (!keep.includes((cursor.key as string[])[1])) store.delete(cursor.key);
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
