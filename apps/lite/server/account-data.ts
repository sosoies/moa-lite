import type { DocumentChange, DocumentStore } from './documents.js';

type Document = Awaited<ReturnType<DocumentStore['get']>>;

// Fence the registry and data rows together so a concurrent install or write cannot leave an orphan.
export async function profileDataChanges(store: DocumentStore, account: string, profiles?: Set<string>) {
  const feedbackKey = 'recommendation-feedback:' + account;
  const [shared, feedback] = await Promise.all([store.get('shared'), store.get(feedbackKey)]);
  const changes: DocumentChange[] = [{key: 'shared', revision: shared.revision}];
  const keepProfile = (id: string) => profiles !== undefined && !profiles.has(id);
  function retain(key: string, row: Document, keep: (id: string) => boolean) {
    const before = Object.entries(row.value ?? {});
    const after = before.filter(([id]) => keep(id));
    const change: DocumentChange = {key, revision: row.revision};
    if (after.length !== before.length) {
      change.write = after.length ? {value: Object.fromEntries(after)} : {delete: true};
    }
    changes.push(change);
  }

  retain(feedbackKey, feedback, keepProfile);
  const plugins: {generation: string}[] = shared.value?.plugins ?? [];
  const data = await Promise.all(plugins.map(async plugin => {
    const key = 'plugin-data:' + plugin.generation;
    return {key, row: await store.get(key)};
  }));
  for (const {key, row} of data) {
    retain(key, row, slot => {
      const [owner, id] = JSON.parse(slot);
      return owner !== account || keepProfile(id);
    });
  }
  return changes;
}

export async function deletedAccountChanges(store: DocumentStore, account: string): Promise<DocumentChange[]> {
  const key = 'sync:' + account;
  const [sync, changes] = await Promise.all([store.get(key), profileDataChanges(store, account)]);
  const value = {deleted: true, revision: (sync.value?.revision ?? 0) + 1, rows: {}};
  changes.push({key, revision: sync.revision, write: {value}});
  return changes;
}
