import { randomUUID } from 'node:crypto';
import { decrypt, encrypt } from './secrets.js';
import type { DocumentStore } from './documents.js';
import { ApiFailure } from '../../server/src/util.js';

const marker = '__moaLitePreferenceRef';
type Vault = Record<string, { source: string; ciphertext: string }>;
const entries = (value: any) => [...(value?.sources ?? []), ...(value?.backups ?? [])];
const values = (input: unknown): Record<string, unknown> => {
  const parsed = JSON.parse(typeof input === 'string' ? input : '{}');
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Buffer.byteLength(JSON.stringify(parsed)) > 2 * 1024 * 1024
  )
    throw new ApiFailure(400, 'invalid-source-preferences');
  return parsed;
};
function protect(input: any, old: any, secret: string) {
  const value = structuredClone(input),
    prior: Vault = old?.preferenceVault ?? {},
    vault: Vault = {};
  for (const row of entries(value)) {
    const id = row.id ?? row.source_id;
    let prefs = values(row.preferences);
    let ref = prefs[marker];
    delete prefs[marker];
    if (ref === undefined) {
      // A client loaded before migration may submit a partially redacted settings form.
      const sameFile = (item: any) => (item.id ?? item.source_id) === id && item.sha256 === row.sha256;
      const last =
        (row.source_id ? old?.backups : old?.sources)?.find(sameFile) ?? entries(old).find(sameFile);
      if (last) {
        const previous = values(last.preferences);
        ref = previous[marker];
        delete previous[marker];
        prefs = { ...previous, ...prefs };
      }
    }
    const record = typeof ref === 'string' && prior[ref]?.source === id ? prior[ref] : undefined;
    if (ref && !record) throw new ApiFailure(409, 'source-preferences-conflict');
    if (Object.keys(prefs).length) {
      const base = record ? decrypt(record.ciphertext, secret) : {};
      const merged = { ...base, ...prefs };
      if (!record || JSON.stringify(base) !== JSON.stringify(merged)) {
        ref = randomUUID();
        vault[ref as string] = { source: id, ciphertext: encrypt(merged, secret) };
      } else vault[ref as string] = record;
    } else if (record) vault[ref as string] = record;
    row.preferences = JSON.stringify(ref ? { [marker]: ref } : {});
  }
  delete value.preferenceVault;
  delete value.plugins;
  if (Object.keys(vault).length) value.preferenceVault = vault;
  if (old?.plugins) value.plugins = old.plugins;
  return value;
}
const redact = (row: { revision: number; value: any }) => {
  if (!row.value) return row;
  const { preferenceVault, ...value } = row.value;
  return { revision: row.revision, value };
};
export async function readShared(store: DocumentStore, secret: string) {
  for (let tries = 0; tries < 8; tries++) {
    const row = await store.get('shared');
    if (
      !entries(row.value).some((item) => Object.keys(values(item.preferences)).some((key) => key !== marker))
    )
      return redact(row);
    const value = { ...protect(row.value, row.value, secret), sourceRevision: row.revision + 1 };
    if (await store.compareSet('shared', row.revision, value))
      return redact({ revision: row.revision + 1, value });
  }
  throw new ApiFailure(409, 'shared-settings-conflict');
}
export async function saveShared(store: DocumentStore, secret: string, revision: number, input: any) {
  const old = await store.get('shared');
  const value = { ...protect(input, old.value, secret), sourceRevision: revision + 1 };
  if (old.revision !== revision || !(await store.compareSet('shared', revision, value)))
    throw new ApiFailure(409, 'shared-settings-conflict');
  return redact({ revision: revision + 1, value });
}
export async function runtimePreferences(
  store: DocumentStore,
  secret: string,
  id: string,
  ref: unknown,
  admin: boolean
) {
  const { value } = await store.get('shared'),
    row = value?.sources?.find((s: any) => s.id === id);
  if (
    !row ||
    (!row.enabled && !admin) ||
    values(row.preferences)[marker] !== ref ||
    typeof ref !== 'string' ||
    value.preferenceVault?.[ref]?.source !== id
  )
    throw new ApiFailure(403, 'source-preferences-unavailable');
  return decrypt(value.preferenceVault[ref].ciphertext, secret);
}
