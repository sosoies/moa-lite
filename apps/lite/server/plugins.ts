import { createHash, randomUUID } from 'node:crypto';
import { pluginCompatibility, pluginPackage } from '../../../packages/shared/src/plugin-package.js';
import type { WebsitePlugin, WebsitePluginData } from '@moa/shared';
import { ApiFailure } from '../../server/src/util.js';
import type { DocumentChange, DocumentStore } from './documents.js';

type Install = WebsitePlugin & { generation: string; previous?: WebsitePlugin };
export const emptyShared = () => ({ sources: [], repositories: [], backups: [], navigation: null });
const fail = (status: number, code: string): never => {
  throw new ApiFailure(status, code);
};
const blobKey = (digest: string) => 'plugin-file:' + digest;
const dataKey = (generation: string) => 'plugin-data:' + generation;

export async function pluginRoute(
  store: DocumentStore,
  actor: { id: string; role: string },
  method: string,
  route: string,
  input: any
) {
  const [, action, id] = route.split('/');
  if (!['install', 'toggle', 'remove', 'rollback', 'content', 'storage', 'data'].includes(action))
    fail(404, 'not-found');
  const admin = ['install', 'toggle', 'remove', 'rollback', 'data'].includes(action);
  if (admin && actor.role !== 'admin') fail(403, 'admin-required');
  if (method !== 'POST') fail(405, 'method-not-allowed');
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(id)) fail(400, 'invalid-plugin');
  const draft = action === 'install' ? pluginPackage(input.package) : undefined;
  if (draft && (draft.id !== id || !pluginCompatibility(draft).supported)) fail(400, 'plugin-incompatible');
  const digest = draft && createHash('sha256').update(JSON.stringify(draft)).digest('hex');
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await store.get('shared'),
      shared = row.value ?? emptyShared();
    const plugins: Install[] = shared.plugins ?? [],
      old = plugins.find((p) => p.id === id);
    if (!old && action !== 'install') fail(404, 'plugin-not-installed');
    if (!admin && !old?.enabled) fail(403, 'plugin-disabled');
    if ((input.revision ?? null) !== (old?.revision ?? null)) fail(409, 'plugin-revision-conflict');
    let updatedStorage: Record<string, unknown> | undefined;
    const changes: DocumentChange[] = [{ key: 'shared', revision: row.revision }];
    let next: Install | undefined = old;
    if (action === 'content') {
      const file = await store.get(blobKey(old!.revision));
      if (!file.value) fail(404, 'plugin-file-missing');
      return file.value;
    }
    if (action === 'data' || action === 'storage') {
      if (action === 'storage' && !old!.permissions.includes('storage'))
        fail(403, 'plugin-permission-required');
      if (input.generation && input.generation !== old!.generation) fail(409, 'plugin-generation-conflict');
      const key = dataKey(old!.generation),
        record = await store.get(key);
      const rows: Record<string, WebsitePluginData> = record.value ?? {};
      if (action === 'data') return Object.values(rows).map((r) => ({ ...r, profileId: r.profileId }));
      const profile = input.profile;
      if (typeof profile !== 'string' || !/^[\w-]{1,80}$/.test(profile)) fail(400, 'invalid-profile');
      const catalog = await store.get('sync:' + actor.id),
        owner = catalog.value?.rows?.[JSON.stringify(['profiles', profile])]?.value;
      if (!owner) fail(403, 'profile-required');
      const slot = JSON.stringify([actor.id, profile]),
        value = rows[slot]?.value ?? {};
      if (input.value === undefined) return value;
      let proposal = input.value;
      if (input.base !== undefined) {
        if (
          !input.base ||
          typeof input.base !== 'object' ||
          Array.isArray(input.base) ||
          Buffer.byteLength(JSON.stringify(input.base)) > 16384 ||
          !proposal ||
          typeof proposal !== 'object' ||
          Array.isArray(proposal)
        )
          fail(400, 'invalid-plugin-storage');
        const merged = new Map(Object.entries(value));
        for (const key of new Set([...Object.keys(input.base), ...Object.keys(proposal)])) {
          if (JSON.stringify(proposal[key]) === JSON.stringify(input.base[key])) continue;
          if (Object.hasOwn(proposal, key)) merged.set(key, proposal[key]);
          else merged.delete(key);
        }
        proposal = Object.fromEntries(merged);
      }
      const bytes = Buffer.byteLength(JSON.stringify(proposal));
      if (!input.value || typeof input.value !== 'object' || Array.isArray(input.value) || bytes > 16384)
        fail(400, 'invalid-plugin-storage');
      if (JSON.stringify(value) === JSON.stringify(proposal)) return value;
      rows[slot] = { profileId: profile, profileName: String(owner.name ?? profile), bytes, value: proposal };
      if (Buffer.byteLength(JSON.stringify(rows)) > 512 * 1024) fail(413, 'plugin-storage-limit');
      updatedStorage = proposal;
      changes.push(
        { key: 'sync:' + actor.id, revision: catalog.revision },
        { key, revision: record.revision, write: { value: rows } }
      );
    } else {
      if (draft && digest) {
        if (old?.revision === digest) return plugins;
        if (!old && plugins.length >= 32) fail(400, 'plugin-install-limit');
        const { html, script, ...manifest } = draft;
        const previous = old && (({ previous, generation, ...current }) => current)(old);
        next = {
          ...manifest,
          kind: script === undefined ? 'html' : 'script',
          revision: digest,
          enabled: old?.enabled ?? true,
          generation: old?.generation ?? randomUUID(),
          compatibility: pluginCompatibility(draft),
          ...(previous ? { previous } : {})
        };
        const blob = await store.get(blobKey(digest));
        if (!blob.value)
          changes.push({ key: blobKey(digest), revision: blob.revision, write: { value: draft } });
      } else if (action === 'toggle') {
        if (typeof input.enabled !== 'boolean') fail(400, 'invalid-request');
        if (old!.enabled === input.enabled) return plugins;
        next = { ...old!, enabled: input.enabled };
      } else if (action === 'rollback') {
        if (!old!.previous) fail(409, 'plugin-rollback-unavailable');
        const { generation, previous, ...current } = old!;
        next = { ...previous!, generation, enabled: current.enabled, previous: current };
      } else {
        next = undefined;
        const key = dataKey(old!.generation),
          data = await store.get(key);
        changes.push({ key, revision: data.revision, write: { delete: true } });
      }
      const index = plugins.filter((p) => p.id !== id);
      if (next) index.push(next);
      index.sort((a, b) => a.id.localeCompare(b.id));
      changes[0].write = {
        value: { ...shared, sourceRevision: shared.sourceRevision ?? row.revision, plugins: index }
      };
      for (const hash of new Set([old?.revision, old?.previous?.revision])) {
        if (!hash || index.some((p) => p.revision === hash || p.previous?.revision === hash)) continue;
        const key = blobKey(hash),
          blob = await store.get(key);
        changes.push({ key, revision: blob.revision, write: { delete: true } });
      }
      if (await store.transact!(changes)) return index;
      continue;
    }
    if (await store.transact!(changes)) return updatedStorage;
  }
  fail(409, 'plugin-write-conflict');
}
