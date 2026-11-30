import assert from 'node:assert/strict';
import test from 'node:test';
import {SubtitleUrls, subtitleScope} from '../../web/src/player/subtitle-urls';

const episode = subtitleScope('account','profile','episode');
const track = (id: string, content = id) => ({id, format:'vtt', __content:content});
const read = async (url: string) => (await fetch(url)).text();

test('active playback tracks survive large subtitle collections and incremental translations', async () => {
  const urls = new SubtitleUrls();
  urls.open('playing',episode);
  const files = Array.from({length:80},(_,i) => urls.get(episode,track(String(i)),'playing'));
  const original = urls.get(episode,track('job','first'));
  const early = urls.get(episode,track('job','second'));
  const release = urls.hold(original)!;
  let latest = '';
  for (let i = 0; i < 128; i++) latest = urls.get(episode,track('job',String(i)));
  assert.equal(await read(files[0]),'0');
  assert.equal(await read(files.at(-1)!),'79');
  assert.equal(await read(original),'first');
  await assert.rejects(read(early));
  release();
  await assert.rejects(read(original));
  assert.equal(await read(latest),'127');
  urls.close('playing');
  await Promise.all([...files,latest].map(url => assert.rejects(read(url))));
});

test('source sessions can reuse track ids, share identical bytes, and carry a displayed subtitle to the next edition', async () => {
  const urls = new SubtitleUrls();
  urls.open('first',episode);
  const first = urls.get(episode,track('extension-0','first-source'),'first');
  const same = urls.get(episode,track('online','saved'),'first');
  urls.open('second',episode);
  const second = urls.get(episode,track('extension-0','second-source'),'second');
  assert.equal(urls.get(episode,track('online','saved'),'second'),same);
  for (let i = 0; i < 100; i++) urls.get(episode,track('job',String(i)));
  assert.equal(await read(first),'first-source');
  const release = urls.hold(first)!;
  urls.close('first');
  assert.equal(await read(first),'first-source');
  assert.equal(await read(same),'saved');
  release(); release();
  await assert.rejects(read(first));
  assert.equal(await read(second),'second-source');
  urls.close('second');
  await assert.rejects(read(same));
  await assert.rejects(read(second));
});

test('unclaimed subtitle revisions remain bounded and logout revokes even displayed and carried URLs', async () => {
  const urls = new SubtitleUrls();
  const first = urls.get(episode,track('unowned'));
  for (let i = 0; i < 64; i++) urls.get(episode,track(String(i)));
  await assert.rejects(read(first));
  urls.open('playing',episode);
  const current = urls.get(episode,track('selected'),'playing');
  const release = urls.hold(current)!;
  urls.close('playing');
  assert.equal(await read(current),'selected');
  urls.clear();
  await assert.rejects(read(current));
  release();
});
