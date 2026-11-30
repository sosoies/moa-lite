import assert from 'node:assert/strict';
import test from 'node:test';
import { exchangeSyncBatch, hasSendableChanges } from '../client/sync-batch.js';

const legacy = { key: JSON.stringify(['settings','p']), base: 0, value: null };
const extended = { key: JSON.stringify(['subtitle_choices','p','e']), base: 0, value: null };
const state = (protocol: number) => ({ sync: { revision: 11, protocol }, shared: { revision: 2 } });

test('a warm client survives rolling the server back, preserves unsupported edits, then upgrades again', async () => {
  const failure = Object.assign(new Error('invalid-sync'), {code:'invalid-sync'});
  const calls: string[][] = [];
  const previousServer = async (body: {changes: {key:string}[]}) => {
    const keys = body.changes.map(row => row.key);
    calls.push(keys);
    if (keys.includes(extended.key)) throw failure;
    return {revision:11,rows:{}};
  };
  const edits = [legacy,extended];
  const probe = await exchangeSyncBatch(state(2),'a',edits,previousServer);
  assert.deepEqual(calls, [[legacy.key,extended.key], []]);
  assert.deepEqual(probe.submitted, []);
  assert(hasSendableChanges(edits,probe.response.protocol));
  const retried = await exchangeSyncBatch(state(1),'a',edits,previousServer);
  assert.deepEqual(retried.submitted,[legacy]);
  assert(!hasSendableChanges([extended],retried.response.protocol));
  const upgrade = await exchangeSyncBatch(state(1),'a',[extended], async body => {
    assert(body.restoreCatalog); assert.deepEqual(body.changes, []);
    return {protocol:2};
  });
  assert(hasSendableChanges([extended],upgrade.response.protocol));
  assert.deepEqual((await exchangeSyncBatch(state(2),'a',[extended], async () => ({protocol:2}))).submitted,[extended]);
  await assert.rejects(exchangeSyncBatch(state(2),'a',edits, async body => {
    if (body.changes.length) throw failure;
    return {protocol:2};
  }), failure);
});
