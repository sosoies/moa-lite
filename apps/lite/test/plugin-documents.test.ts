import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocuments } from '../server/documents.js';
import { pluginRoute } from '../server/plugins.js';
import { readShared, saveShared, runtimePreferences } from '../server/source-preferences.js';
import { rebaseShared } from '../client/shared-rebase.js';

const admin = { id: 'owner', role: 'admin' },
  viewer = { id: 'other', role: 'member' },
  id = 'fixture-tool';
const pkg = {
  id,
  name: 'Fixture',
  description: '',
  version: '1.0.0',
  apiVersion: 2,
  placements: ['home'],
  permissions: ['storage'],
  connect: [],
  script: 'void 0'
};
test('plugin document transactions retain approved versions, gate profile data and discard uninstalled executables', async () => {
  const db = new MemoryDocuments();
  const api = (action: string, body: any, actor = admin) =>
    pluginRoute(db, actor, 'POST', '/' + action + '/' + id, body);
  await assert.rejects(api('install', { package: pkg }, viewer), /admin-required/);
  const [first] = await api('install', { package: pkg, revision: null });
  assert.equal(JSON.stringify((await db.get('shared')).value).includes(pkg.script), false);
  assert.deepEqual(await api('content', { revision: first.revision }, viewer), pkg);
  await assert.rejects(
    api('storage', { revision: first.revision, profile: 'a' }, viewer),
    /profile-required/
  );
  await db.compareSet('sync:owner', 0, {
    rows: { '["profiles","a"]': { value: { name: 'A' } }, '["profiles","b"]': { value: { name: 'B' } } }
  });
  const storage = (profile: string, value?: any, base?: any) =>
    api('storage', { profile, value, base, generation: first.generation, revision: first.revision });
  await storage('a', { ours: 'original', other: 3 });
  await storage('a', { ours: 'offline', other: 1 }, { ours: 'original', other: 1 });
  assert.deepEqual(await storage('a'), { ours: 'offline', other: 3 });
  assert.deepEqual(await storage('b'), {});
  const drafts = await Promise.allSettled(
    ['2.0.0', '3.0.0'].map((version) =>
      api('install', { package: { ...pkg, version }, revision: first.revision })
    )
  );
  assert.equal(drafts.filter((d) => d.status === 'fulfilled').length, 1);
  const [current] = (await db.get('shared')).value.plugins;
  const [rollback] = await api('rollback', { revision: current.revision });
  assert.equal(rollback.revision, first.revision);
  await api('toggle', { revision: first.revision, enabled: false });
  await assert.rejects(api('content', { revision: first.revision }, viewer), /plugin-disabled/);
  assert.deepEqual(await api('remove', { revision: first.revision }), []);
  for (const key of [
    'plugin-file:' + first.revision,
    'plugin-file:' + current.revision,
    'plugin-data:' + first.generation
  ])
    assert.equal((await db.get(key)).value, null);
  const [fresh] = await api('install', { revision: null, package: pkg });
  assert.notEqual(fresh.generation, first.generation);
  await assert.rejects(storage('a', { stale: true }), /generation-conflict/);
});
test('legacy source and rollback preferences migrate once and stay out of shared synchronization and stale admin replacements', async () => {
  const db = new MemoryDocuments(),
    secret = 'a local unit-test encryption secret',
    old = 'legacy-secret-test',
    back = 'backup-secret-test';
  const source = { id: 'one', enabled: 1, sha256: 'a', preferences: JSON.stringify({ token: old }) };
  const backup = { source_id: 'one', sha256: 'b', preferences: JSON.stringify({ token: back }) };
  await db.compareSet('shared', 0, {
    repositories: [],
    sources: [source],
    backups: [backup],
    plugins: [{ id: 'retained' }]
  });
  const migrated = await readShared(db, secret);
  assert.equal(migrated.revision, 2);
  for (const row of [migrated, await db.get('shared')]) {
    const json = JSON.stringify(row);
    assert(!json.includes(old));
    assert(!json.includes(back));
  }
  assert(!Object.hasOwn(migrated.value, 'preferenceVault'));
  const ref = JSON.parse(migrated.value.sources[0].preferences).__moaLitePreferenceRef;
  const backupRef = JSON.parse(migrated.value.backups[0].preferences).__moaLitePreferenceRef;
  assert.notEqual(ref, backupRef);
  assert.deepEqual(await runtimePreferences(db, secret, 'one', ref, false), { token: old });
  await assert.rejects(runtimePreferences(db, secret, 'one', backupRef, false), /unavailable/);
  const oldClient = {
    repositories: [],
    sources: [{ ...source, enabled: 0, preferences: '{}' }],
    backups: [{ ...backup, preferences: '{}' }]
  };
  await saveShared(db, secret, 2, oldClient);
  assert.deepEqual((await readShared(db, secret)).value.plugins, [{ id: 'retained' }]);
  await assert.rejects(runtimePreferences(db, secret, 'one', ref, false), /unavailable/);
  assert.deepEqual(await runtimePreferences(db, secret, 'one', ref, true), { token: old });
  const rolled = await saveShared(db, secret, 3, {
    ...oldClient,
    sources: [{ ...source, sha256: 'b', preferences: JSON.stringify({ __moaLitePreferenceRef: backupRef }) }],
    backups: []
  });
  assert.deepEqual(await runtimePreferences(db, secret, 'one', backupRef, false), { token: back });
  assert.equal((await readShared(db, secret)).revision, rolled.revision);
});
test('a pending offline source edit survives a concurrent plugin change and disjoint settings', () => {
  const base = {
    sources: [{ id: 'one', enabled: 1, live: 0 }],
    repositories: [],
    backups: [],
    navigation: null
  };
  const pending = structuredClone(base);
  pending.sources[0].enabled = 0;
  const latest = { ...structuredClone(base), plugins: [{ id: 'another' }] };
  latest.sources[0].live = 1;
  const rebased = rebaseShared(base, pending, latest);
  assert.deepEqual(rebased.sources, [{ id: 'one', enabled: 0, live: 1 }]);
  assert.deepEqual(rebased.plugins, latest.plugins);
});

test('overlapping device changes keep the committed package, its rollback and preferences together', () => {
  const version = (name: string) => ({id:'one', code:name, sha256:name, installed_entry:name, preferences:name, type:'series', enabled:1});
  const index = (name: string) => ({
    sources:[version(name)], backups:[{source_id:'one', code:'from-'+name}], navigation:{tabs:[name]}, repositories:[]
  });
  const base = index('base'), pending = index('local'), remote = index('remote');
  pending.sources[0].enabled = 0;
  let conflicts = 0;
  const result = rebaseShared(base, pending, remote, () => conflicts++);
  assert(conflicts > 0);
  assert.deepEqual(result, {...remote, sources:[{...version('remote'), enabled:0}]});
  const removal = {...base, sources:[], backups:[]};
  assert.equal(rebaseShared(base, removal, remote), remote);
  assert.equal(rebaseShared(base, pending, {...removal, navigation:remote.navigation}).sources.length, 0);
  assert.equal(rebaseShared(base, index('remote'), remote), remote, 'identical version changes need no additional write');
});

test('a server preference rotation wins over a stale package edit without replaying an expired secret reference', () => {
  const base = {sources:[{id:'one', code:'v1', preferences:'old'}], backups:[], repositories:[]};
  const pending = { ...base, sources:[{id:'one', code:'v2', preferences:'old'}], backups:[{source_id:'one', code:'v1', preferences:'old'}]};
  const remote = { ...base, sources:[{preferences:'rotated', id:'one', code:'v1'}]};
  assert.equal(rebaseShared(base,pending,remote), remote);
});
