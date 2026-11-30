import { profileDataChanges } from './account-data.js';
import { removedProfilePins } from './profile-pins.js';
import {ApiFailure} from '../domain.js';
import { changeDocument, type SyncChange, type SyncDocument } from './upstream-sync.js';
import { updateDocument, type DocumentStore } from './documents.js';
import { compareSyncEvents, requiresSyncV2, syncSchema, syncOrder } from '../sync-schema.js';
const numeric = new Set(['kids', 'season', 'number', 'duration', 'detail_at', 'tmdb_id', 'score', 'checked_at', 'position', 'completed', 'changed_at', 'episodes_updated_at', 'observed_at', 'withdrawn', 'hidden']);
const nullable: Record<string, string[]> = { profiles: ['avatar'], media: ['folder_id'], episodes: ['thumb'], lite_catalog_marks: ['episodes_updated_at'], tmdb_links: ['kind', 'tmdb_id', 'season', 'score'] };
export function validateChanges(input: any): { since: number; changes: SyncChange[] } {
  if (!Number.isSafeInteger(input?.since) || input.since < 0 || !Array.isArray(input.changes) || input.changes.length > 100) throw new Error('invalid-sync');
  if (input.protocol !== undefined && input.protocol !== 2) throw new Error('invalid-sync');
  const seen = new Set<string>();
  for (const row of input.changes) {
    if (!row || typeof row.key !== 'string' || row.key.length > 1000 || seen.has(row.key) || !Number.isSafeInteger(row.base) || row.base < 0) throw new Error('invalid-sync');
    let key; try { key = JSON.parse(row.key); } catch { throw new Error('invalid-sync'); }
    const schema = Array.isArray(key) ? syncSchema[key[0]] : undefined;
    if (!schema || key.length !== schema.key.length + 1 || JSON.stringify(key) !== row.key || key.slice(1).some((id: unknown) => typeof id !== 'string' || !id || id.length > 200 || /[\x00-\x1f]/.test(id))) throw new Error('invalid-sync');
    if (row.value !== null && (!row.value || Array.isArray(row.value) || typeof row.value !== 'object' || Buffer.byteLength(JSON.stringify(row.value)) > 16000)) throw new Error('invalid-sync');
    if (row.value !== null && (Object.keys(row.value).some(name => !schema.fields.includes(name)) || schema.key.some((name, index) => row.value[name] !== key[index + 1]) || schema.fields.some(name => !Object.hasOwn(row.value, name)))) throw new Error('invalid-sync');
    if (row.value && Object.values(row.value).some(value => value !== null && (typeof value !== 'string' && typeof value !== 'number' || typeof value === 'number' && !Number.isFinite(value)))) throw new Error('invalid-sync');
    if (row.value && schema.fields.some(field => row.value[field] === null ? !(nullable[key[0]] ?? []).includes(field) : typeof row.value[field] !== (numeric.has(field) ? 'number' : 'string'))) throw new Error('invalid-sync');
    if (row.value && key[0] === 'profiles' && (!row.value.name.trim() || row.value.name.length > 200 || !['red', 'blue', 'green', 'amber', 'violet', 'teal'].includes(row.value.color) || ![0, 1].includes(row.value.kids))) throw new Error('invalid-sync');
    if (row.value) for (const field of ['value', 'metadata', 'headers']) if (Object.hasOwn(row.value, field)) {
      try { if (typeof row.value[field] !== 'string' || !JSON.parse(row.value[field] as string) || Array.isArray(JSON.parse(row.value[field] as string))) throw new Error(); } catch { throw new Error('invalid-sync'); }
    }
    if (row.value && key[0] === 'media' && row.value.folder_id !== null) throw new Error('invalid-sync');
    if (requiresSyncV2(key[0]) && row.value) {
      if (input.protocol !== 2) throw new Error('invalid-sync');
      for (const name of ['changed_at', 'observed_at', 'episodes_updated_at']) if (row.value[name] != null && (!Number.isSafeInteger(row.value[name]) || row.value[name] < 0)) throw new Error('invalid-sync');
      if (row.value.hidden !== undefined && ![0, 1].includes(row.value.hidden) || row.value.withdrawn !== undefined && ![0, 1].includes(row.value.withdrawn)) throw new Error('invalid-sync');
      if (row.value.updated_at !== undefined && (!Number.isFinite(Date.parse(row.value.updated_at)) || new Date(row.value.updated_at).toISOString() !== row.value.updated_at)) throw new Error('invalid-sync');
      if (key[0] === 'continue_visibility' && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.value.token)) throw new Error('invalid-sync');
      if (key[0] === 'subtitle_choices' && !/^(?:off|(?:extension|online|translation|upload):[a-f0-9]{64})$/.test(row.value.choice)) throw new Error('invalid-sync');
    }
    seen.add(row.key);
  }
  // A tab with an older bundle may share IndexedDB with an upgraded tab. Its
  // snapshotter proposes deleting unfamiliar keys that it cannot represent.
  return { since: input.since, changes: input.changes.filter((row: SyncChange) => input.protocol === 2 || !requiresSyncV2(JSON.parse(row.key)[0])) };
}
// Some dependency rows exist solely for a choice made on a newer device.
// A legacy projection has no way to retain them when generating its next snapshot.
function legacyChoiceParents(doc: SyncDocument) {
  const media = new Set<unknown>(), episodes = new Set<unknown>();
  for (const [key, row] of Object.entries(doc.rows)) {
    if (!row.value) continue;
    const [table] = JSON.parse(key);
    if (table === 'continue_visibility') media.add(row.value.media_id);
    if (table === 'subtitle_choices') {
      episodes.add(row.value.episode_id);
      media.add(doc.rows[JSON.stringify(['episodes', row.value.episode_id])]?.value?.media_id);
    }
  }
  return (table: string, id: string) => (['media','source_media','tmdb_links','lite_work_identity'].includes(table) && media.has(id)) ||
    (['episodes','source_episodes','lite_episode_identity'].includes(table) && episodes.has(id));
}

export async function removedProfileData(store: DocumentStore, accountId: string, profiles?: Set<string>) {
  const [changes,pins] = await Promise.all([profileDataChanges(store,accountId,profiles),removedProfilePins(store,accountId,profiles)]);
  return [...changes,pins];
}

export async function synchronize(store: DocumentStore, accountId: string, input: any) {
  const changes = validateChanges(input); let result: ReturnType<typeof changeDocument>;
  const visible = (doc: SyncDocument, reply: ReturnType<typeof changeDocument>) => {
    if (input.protocol !== 2) {
      for (const key of Object.keys(reply.rows)) if (requiresSyncV2(JSON.parse(key)[0])) delete reply.rows[key];
    } else if (input.restoreCatalog === true && changes.since > 0) {
      // The old client already advanced past these revisions without receiving the new rows.
      for (const [key, row] of Object.entries(doc.rows)) if (requiresSyncV2(JSON.parse(key)[0])) reply.rows[key] = row;
    }
    return reply;
  };
  if (!changes.changes.length) {
    const doc = (await store.get(`sync:${accountId}`)).value ?? { revision: 0, rows: {} };
    if (doc.deleted) throw new ApiFailure(401,'login-required');
    return visible(doc, changeDocument(doc, changes));
  }
  for (const change of changes.changes) if (change.value && JSON.parse(change.key)[0] === 'profiles') change.value.account_id = accountId;
  changes.changes.sort((a, b) => syncOrder(a.key) - syncOrder(b.key));
  const deletions = changes.changes.filter(change => change.value === null && JSON.parse(change.key)[0] === 'profiles');
  await updateDocument(store, `sync:${accountId}`, (saved: (SyncDocument & {deleted?:boolean}) | null) => {
    if (saved?.deleted) throw new ApiFailure(401,'login-required');
    const doc = saved ?? { revision: 0, rows: {} };
    const valid = [], rejected: string[] = [];
    const next = structuredClone(doc.rows);
    const protect = input.protocol === 2 ? undefined : legacyChoiceParents(doc);
    for (const incoming of changes.changes) {
      let change = incoming;
      const [table, id] = JSON.parse(change.key);
      const schema = syncSchema[table];
      const previous = doc.rows[change.key];
      if (change.value === null && protect?.(table, id)) { rejected.push(change.key); continue; }
      if (table === 'progress' && change.value && previous?.value
        && previous.value.position === change.value.position && previous.value.completed === change.value.completed) {
        // A pause can arrive before an offline hide. Only a change of position or completion
        // advances the viewing time. Explicit resumes also carry their own visibility event.
        if (previous.value.duration === change.value.duration) { rejected.push(change.key); continue; }
        change = { ...change, value: { ...change.value, updated_at: previous.value.updated_at } };
      }
      if (requiresSyncV2(table) && change.value && previous?.value) {
        if (compareSyncEvents(table, change.value, previous.value) <= 0) { rejected.push(change.key); continue; }
        change = { ...change, base: previous.version };
      }
      if (change.value && JSON.parse(change.key)[0] === 'profiles' && !next[change.key]?.value && Object.entries(next).filter(([key, row]) => JSON.parse(key)[0] === 'profiles' && row.value).length >= 5) { rejected.push(change.key); continue; }
      if (change.value && Object.entries(schema.refs ?? {}).some(([field, table]) => !next[JSON.stringify([table, change.value![field]])]?.value)) { rejected.push(change.key); continue; }
      valid.push(change);
      if ((next[change.key]?.version ?? 0) === change.base) next[change.key] = { version: 0, value: change.value };
    }
    const conflicts = changeDocument(doc, { since: changes.since, changes: valid }).conflicts;
    // Deleting a profile/media/episode also versions every dependent deletion.
    let removed;
    do {
      removed = false;
      for (const [key, row] of Object.entries(doc.rows)) {
        const schema = syncSchema[JSON.parse(key)[0]];
        if (row.value && Object.entries(schema.refs ?? {}).some(([field, table]) => !doc.rows[JSON.stringify([table, row.value![field]])]?.value)) {
          doc.rows[key] = { version: ++doc.revision, value: null }; removed = true;
        }
      }
    } while (removed);
    result = changeDocument(doc, { since: changes.since, changes: [] });
    result.conflicts = [...new Set([...conflicts, ...rejected])];
    for (const key of result.conflicts) result.rows[key] = doc.rows[key] ?? { version: 0, value: null };
    visible(doc, result);
    return doc;
  }, 0, deletions.length ? async doc => {
    const removed = deletions.filter(change => doc.rows[change.key]?.value === null);
    const ids = new Set<string>(removed.map(change => JSON.parse(change.key)[1]));
    return ids.size ? removedProfileData(store, accountId, ids) : [];
  } : undefined);
  return result!;
}
