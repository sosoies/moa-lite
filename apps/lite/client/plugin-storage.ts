import type { CloudPluginCall } from './plugin-runtime';
import type { PluginInstall } from './plugin-index';
import { accountLock } from './storage';

type Data = Record<string, unknown>;
type Cached = { id: string; generation: string; profile: string; value: Data; base?: Data };
const marker = (account: string) => 'moa-lite.pending-plugin-data.' + account;
let opening: Promise<IDBDatabase> | undefined;
function open() {
  return (opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('moa-lite-plugin-storage', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('profiles');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      opening = undefined;
      reject(request.error);
    };
  }));
}
async function cached(account: string, generation: string, profile: string) {
  const db = await open();
  return new Promise<Cached | undefined>((resolve, reject) => {
    const request = db.transaction('profiles').objectStore('profiles').get([account, generation, profile]);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function put(account: string, row: Cached, remove = false) {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('profiles', 'readwrite'),
      store = tx.objectStore('profiles'),
      key = [account, row.generation, row.profile];
    if (remove) store.delete(key);
    else store.put(row, key);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
async function list(account: string) {
  const db = await open();
  return new Promise<Cached[]>((resolve, reject) => {
    const request = db
      .transaction('profiles')
      .objectStore('profiles')
      .getAll(IDBKeyRange.bound([account], [account, []]));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export async function profilePluginData(
  account: string,
  plugin: PluginInstall,
  profile: string,
  value: Data | undefined,
  cloud: CloudPluginCall
) {
  if (
    value !== undefined &&
    (!value ||
      Array.isArray(value) ||
      typeof value !== 'object' ||
      new TextEncoder().encode(JSON.stringify(value)).length > 16384)
  )
    throw new Error('invalid-plugin-storage');
  return accountLock('plugins:' + account, async () => {
    const local = await cached(account, plugin.generation, profile);
    const row = { id: plugin.id, generation: plugin.generation, profile };
    if (local?.base || navigator.onLine === false) {
      if (value === undefined) return local?.value ?? {};
      localStorage.setItem(marker(account), '1');
      await put(account, { ...row, value, base: local?.base ?? local?.value ?? {} });
      return value;
    }
    let data: Data;
    try {
      data = await cloud('/lite/plugins/storage/' + plugin.id, {
        profile,
        revision: plugin.revision,
        generation: plugin.generation,
        value,
        // Three-way merging preserves changes from other devices since this profile's last read.
        ...(value !== undefined && local ? { base: local.value } : {})
      });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      if (value === undefined) return local?.value ?? {};
      localStorage.setItem(marker(account), '1');
      await put(account, { ...row, value, base: local?.value ?? {} });
      return value;
    }
    if (!same(data, local?.value)) await put(account, { ...row, value: data });
    return data;
  });
}
export async function reconcilePluginData(account: string, index: PluginInstall[], cloud: CloudPluginCall) {
  await accountLock('plugins:' + account, async () => {
    let pending = false;
    for (const row of await list(account)) {
      const plugin = index.find((p) => p.generation === row.generation);
      if (!plugin || !plugin.permissions.includes('storage')) {
        await put(account, row, true);
        continue;
      }
      if (!row.base) continue;
      if (!plugin.enabled) {
        pending = true;
        continue;
      }
      let value: Data;
      try {
        value = await cloud('/lite/plugins/storage/' + plugin.id, {
          profile: row.profile,
          generation: row.generation,
          revision: plugin.revision,
          value: row.value,
          base: row.base
        });
      } catch (error) {
        if ((error as { code?: string }).code === 'profile-required') {
          await put(account, row, true);
          continue;
        }
        throw error;
      }
      const { base, ...rest } = row;
      await put(account, { ...rest, value });
    }
    if (!pending) localStorage.removeItem(marker(account));
  });
}
