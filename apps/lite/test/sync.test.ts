import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryDocuments, updateDocument } from '../server/documents.js';
import { synchronize, validateChanges } from '../server/sync.js';
const key = (table: string, ...id: string[]) => JSON.stringify([table, ...id]);
const profile = { id: 'p', name: '프로필', color: 'blue', kids: 0, created_at: '2026-10-05', account_id: 'forged', avatar: null };
test('sync serializes concurrent changes, applies server revisions and isolates accounts', async () => {
  const store = new MemoryDocuments(), pk = key('profiles', 'p');
  const initial = await synchronize(store, 'one', { since: 0, changes: [{ key: pk, base: 0, value: profile }] });
  assert.equal(initial.rows[pk].value!.account_id, 'one');
  const [a, b] = await Promise.all(['A', 'B'].map(name => synchronize(store, 'one', { since: 1, changes: [{ key: pk, base: 1, value: { ...profile, name } }] })));
  assert.equal(a.conflicts.length + b.conflicts.length, 1);
  const restored = await synchronize(store, 'one', { since: 0, changes: [] }); assert.equal(restored.revision, 2);
  assert.deepEqual((await synchronize(store, 'two', { since: 0, changes: [] })).rows, {});
  assert.equal((await store.get('sync:one')).value.rows[pk].version, 2);
});
test('profile deletion cascades versioned tombstones and stale offline children cannot revive it', async () => {
  const store = new MemoryDocuments(), pk = key('profiles', 'p'), sk = key('settings', 'p');
  await synchronize(store, 'one', { since: 0, changes: [{ key: sk, base: 0, value: { id: 'p', value: '{}' } }, { key: pk, base: 0, value: profile }] });
  const removed = await synchronize(store, 'one', { since: 0, changes: [{ key: pk, base: 1, value: null }] });
  assert.equal(removed.rows[sk].value, null);
  const retry = await synchronize(store, 'one', { since: removed.revision, changes: [{ key: sk, base: 2, value: { id: 'p', value: '{"autoplayNext":true}' } }] });
  assert.deepEqual(retry.conflicts, [sk]); assert.equal(retry.rows[sk].value, null);
});
test('sync rejects unknown columns, malformed identities, invalid JSON, oversized rows and batches', () => {
  for (const row of [
    { key: key('profiles', 'other'), base: 0, value: profile },
    { key: key('profiles', 'p'), base: 0, value: { ...profile, malicious: 'column' } },
    { key: key('settings', 'p'), base: 0, value: { id: 'p', value: 'broken JSON' } },
    { key: key('profiles', 'p'), base: 0, value: { ...profile, name: {} } },
    { key: key('profiles', 'p'), base: 0, value: { ...profile, name: null } },
    { key: key('profiles', 'p'), base: 0, value: { ...profile, kids: '1' } },
    { key: key('profiles', 'p'), base: 0, value: { ...profile, name: 'x'.repeat(16000) } }
  ]) assert.throws(() => validateChanges({ since: 0, changes: [row] }), /invalid-sync/);
  assert.throws(() => validateChanges({ since: 0, changes: new Array(101).fill({}) }), /invalid-sync/);
});
test('cloud profile limit rejects concurrent sixth profiles without deleting existing data', async () => {
  const store = new MemoryDocuments();
  const result = await synchronize(store, 'one', { since: 0, changes: Array.from({ length: 6 }, (_, n) => ({ key: key('profiles', String(n)), base: 0, value: { ...profile, id: String(n) } })) });
  assert.deepEqual(result.conflicts, [key('profiles', '5')]);
  assert.equal(Object.values(result.rows).filter(row => row.value).length, 5);
});
test('atomic document retries preserve independent writes', async () => {
  const store = new MemoryDocuments();
  await Promise.all(['one', 'two', 'three'].map(name => updateDocument(store, 'shared', (old: any) => ({ ...old, [name]: true }))));
  assert.deepEqual((await store.get('shared')).value, { one: true, two: true, three: true });
});

test('older clients cannot erase new profile choices or their source references, and upgrading restores skipped revisions', async () => {
  const store = new MemoryDocuments();
  const media = { id: 'm', folder_id: null, title: 'Synthetic', type: 'series', metadata: '{}', added_at: '2026-01-01' };
  const ep = { id: 'e', media_id: 'm', season: 1, number: 1, title: 'Episode', duration: 10, thumb: null };
  const row = (k: string, value: object) => ({ key: k, value, base: 0 });
  const mk = key('media','m'), ek = key('episodes','e'), sk = key('source_episodes','e'), ck = key('subtitle_choices','p','e');
  const choice = { profile_id: 'p', episode_id: 'e', choice: 'off', updated_at: '2026-11-01T01:00:00.000Z' };
  const rows = [row(key('profiles','p'),profile),row(mk, media),row(ek, ep),row(sk, { episode_id:'e', url:'/episodes/1' }),row(ck, choice)];
  const saved = await synchronize(store,'account',{since:0,protocol:2,changes:rows});
  const legacy = await synchronize(store,'account',{since:0,changes:[]});
  assert(!legacy.rows[ck]); assert(legacy.rows[ek]);
  await synchronize(store,'account',{since:legacy.revision,changes:[mk,ek,sk,ck].map(key => ({key,value:null,base:saved.rows[key].version}))});
  const upgrade = await synchronize(store,'account',{since:legacy.revision,protocol:2,restoreCatalog:true,changes:[]});
  assert.deepEqual(upgrade.rows[ck].value,choice);
  const restored = await synchronize(store,'account',{since:0,protocol:2,changes:[]});
  for (const k of [mk,ek,sk]) assert(restored.rows[k].value);
  assert.deepEqual((await synchronize(store,'other',{since:0,protocol:2,changes:[]})).rows,{});
});

test('clocked sync rows keep the newer action across offline writers, retries and stale base revisions', async () => {
  const store = new MemoryDocuments();
  const pk = key('profiles','p'), mk = key('media','m'), vk = key('continue_visibility','p','m');
  const patch = (value: object, base=0) => ({key:vk, value, base});
  const base = { profile_id:'p',media_id:'m',hidden:1,token:'00000000-0000-4000-a000-000000000001',updated_at:'2026-10-02T00:00:00.000Z' };
  await synchronize(store,'one',{protocol:2,since:0,changes:[
    {key:pk,base:0,value:profile}, {key:mk,base:0,value:{id:'m',folder_id:null,title:'Series',type:'series',metadata:'{}',added_at:'2026-10-01'}},patch(base)]});
  const newer = {...base,hidden:0,updated_at:'2026-10-03T00:00:00.000Z'};
  const changed = await synchronize(store,'one',{protocol:2,since:0,changes:[patch(newer)]});
  assert.deepEqual(changed.rows[vk].value,newer);
  const stale = await synchronize(store,'one',{protocol:2,since:changed.revision,changes:[patch(base,changed.rows[vk].version)]});
  assert.deepEqual(stale.rows[vk].value,newer); assert.equal(stale.revision,changed.revision);
  assert.throws(()=>validateChanges({protocol:2,since:0,changes:[patch({...base,hidden:5})]}),/invalid-sync/);
  assert.throws(()=>validateChanges({protocol:2,since:0,changes:[patch({...base,updated_at:'tomorrow'})]}),/invalid-sync/);
  assert.throws(()=>validateChanges({protocol:2,since:0,changes:[{key:key('subtitle_choices','p','e'),base:0,value:{profile_id:'p',episode_id:'e',choice:'https://synthetic.invalid/session',updated_at:base.updated_at}}]}),/invalid-sync/);
});

for (const hideArrivesFirst of [true, false]) {
  test(`a legacy pause cannot reopen Continue when the hide arrives ${hideArrivesFirst ? 'before' : 'after'} it`, async () => {
    const store = new MemoryDocuments();
    const viewer = 'viewer', progressKey = key('progress','p','ep'), hiddenKey = key('continue_visibility','p','m');
    const at = (minute: number) => `2026-10-07T14:${String(minute).padStart(2,'0')}:00.000Z`;
    const progress = { profile_id:'p', episode_id:'ep', position:25, duration:600, completed:0, updated_at:at(0) };
    const visibility = { profile_id:'p', media_id:'m', hidden:1, token:'00000000-0000-4000-a000-000000000003', updated_at:at(1) };
    const baseline = await synchronize(store,viewer,{since:0,changes:[
      {key:key('profiles','p'),base:0,value:profile},
      {key:key('media','m'),base:0,value:{id:'m',folder_id:null,title:'Fixture',type:'series',metadata:'{}',added_at:at(0)}},
      {key:key('episodes','ep'),base:0,value:{id:'ep',media_id:'m',season:1,number:1,title:'First',duration:600,thumb:null}},
      {key:progressKey,base:0,value:progress}
    ]});
    const hide = () => synchronize(store,viewer,{protocol:2,since:baseline.revision,changes:[{key:hiddenKey,base:0,value:visibility}]});
    const legacySave = (base: number, fields: Partial<typeof progress>) => synchronize(store,viewer,{
      since:baseline.revision,changes:[{key:progressKey,base,value:{...progress,...fields}}]
    });
    if (hideArrivesFirst) await hide();
    const paused = await legacySave(baseline.rows[progressKey].version,{updated_at:at(2)});
    assert.deepEqual(paused.rows[progressKey],baseline.rows[progressKey]);
    assert(!paused.rows[hiddenKey]);
    const currentPause = await synchronize(store,viewer,{protocol:2,since:paused.revision,changes:[
      { key:progressKey,base:baseline.rows[progressKey].version,value:{...progress,updated_at:at(2)} }
    ]});
    assert.deepEqual(currentPause.rows[progressKey],baseline.rows[progressKey]);
    if (!hideArrivesFirst) await hide();
    const corrected = await legacySave(baseline.rows[progressKey].version,{duration:605,updated_at:at(3)});
    assert.equal(corrected.rows[progressKey].value?.duration,605);
    assert.equal(corrected.rows[progressKey].value?.updated_at,at(0));
    const upgraded = await synchronize(store,viewer,{protocol:2,since:0,changes:[]});
    assert.deepEqual(upgraded.rows[hiddenKey].value,visibility);
    assert(String(upgraded.rows[progressKey].value?.updated_at) <= visibility.updated_at);
    const moved = await legacySave(corrected.rows[progressKey].version,{position:40,duration:605,updated_at:at(4)});
    assert.deepEqual(moved.conflicts,[]);
    assert.equal(moved.rows[progressKey].value?.position,40);
    assert(String(moved.rows[progressKey].value?.updated_at) > visibility.updated_at);
    const completed = await legacySave(moved.rows[progressKey].version,{position:40,duration:605,completed:1,updated_at:at(5)});
    assert.deepEqual(completed.conflicts,[]);
    assert.equal(completed.rows[progressKey].value?.completed,1);
    assert.equal(completed.rows[progressKey].value?.updated_at,at(5));
  });
}
