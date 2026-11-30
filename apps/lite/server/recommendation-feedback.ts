import { ApiFailure } from '../domain.js';
import { type DocumentStore } from './documents.js';

export async function recommendationFeedback(store: DocumentStore, account: string, input: any) {
  const {profile, action, key} = input;
  if (typeof profile !== 'string' || !/^[\w-]{1,80}$/.test(profile) ||
      !['read','dismiss','undo','reset'].includes(action) ||
      ['dismiss','undo'].includes(action) && (typeof key !== 'string' || !/^(movie|tv):[1-9]\d{0,14}$/.test(key))) throw new ApiFailure(400,'invalid-recommendation');
  const storageKey = 'recommendation-feedback:' + account;
  const sync = await store.get('sync:' + account);
  const exists = (id: string) => Boolean(sync.value?.rows?.[JSON.stringify(['profiles',id])]?.value);
  if (!exists(profile)) throw new ApiFailure(404,'profile-not-found');
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await store.get(storageKey);
    const values: Record<string, string[]> = row.value ?? {};
    const old = Object.hasOwn(values,profile) ? values[profile] : [];
    if (action === 'read') return old;
    const set = new Set(old);
    if (action === 'reset') set.clear(); else if (action === 'undo') set.delete(key); else set.add(key);
    if (set.size > 3000) throw new ApiFailure(409,'recommendation-feedback-limit');
    if (set.size === old.length) return old;
    const next = Object.fromEntries(Object.entries(values).filter(([id]) => exists(id)));
    next[profile] = [...set];
    if (await store.compareSet(storageKey,row.revision,next)) return next[profile];
  }
  throw new ApiFailure(409,'storage-conflict');
}
