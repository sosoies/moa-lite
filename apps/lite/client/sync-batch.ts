import { requiresSyncV2, syncOrder, type SyncChange } from '../sync-schema.js';

interface Batch {
  protocol: 2;
  accountId: string;
  since: number;
  sharedRevision: number;
  sourceRevision?:number;
  restoreCatalog: boolean;
  changes: SyncChange[];
}

const extended = (change: SyncChange) => requiresSyncV2(JSON.parse(change.key)[0]);

export async function exchangeSyncBatch(
  state: { sync?: { revision: number; protocol?: number }; shared?: { revision: number; value?:{sourceRevision?:number} } } | undefined,
  accountId: string, pending: SyncChange[], exchange: (body: Batch) => Promise<any>,
) {
  const upgraded = state?.sync?.protocol === 2;
  const changes = pending.filter(change => upgraded || !extended(change))
    .sort((a,b) => syncOrder(a.key) - syncOrder(b.key)).slice(0, 100);
  const body: Batch = { protocol: 2, accountId, since: state?.sync?.revision ?? 0,
    ...(state?.shared?.value ? {sourceRevision:state.shared.value.sourceRevision ?? state.shared.revision} : {}),
    sharedRevision: state?.shared?.revision ?? 0, restoreCatalog: !upgraded, changes };
  try {
    return { response: await exchange(body), submitted: changes };
  } catch (error) {
    // A loaded bundle may outlive a deployment rollback. Negotiate without a
    // write before acknowledging anything or falling back to the older fields.
    if (!upgraded || !changes.some(extended) || (error as {code?: string})?.code !== 'invalid-sync') throw error;
    const response = await exchange({ ...body, changes: [], restoreCatalog: true });
    if (response.protocol === 2) throw error;
    return { response, submitted: [] };
  }
}

export function hasSendableChanges(pending: SyncChange[], protocol?: number) {
  return pending.some(change => protocol === 2 || !extended(change));
}
