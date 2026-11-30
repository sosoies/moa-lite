import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directVideoUrl, selectPlaybackStream } from '../client/playback-streams.js';

const url = 'https://example.org/video.m3u8';
const quote = (value: string) => `%${Buffer.byteLength(value)}%${value}`;
const splitHls = `edl://!delay_open,media_type=video;${quote(url)};!new_stream;!delay_open,media_type=audio;https://example.org/audio.m3u8`;
const separate = splitHls.replace('media_type=video', 'media_type=video,codec=unsupported');
const code = (expected: string) => (error: any) => error.error === expected;

test('default chooses first playable stream and keeps original IDs and metadata', () => {
  const headers = { Referer: 'https://example.org/' };
  const subtitles = [{ file: 'https://example.org/sub.vtt' }];
  const videos = [{ url: separate }, { url: 'http://example.org/old.mp4' }, { url, headers, subtitles, quality: 'HD' }, { url: 'https://example.org/other.mp4' }];
  const selected = selectPlaybackStream(videos);
  assert.equal(selected.streamId, '2');
  assert.equal(selected.item.url, url);
  assert.equal(selected.item.headers, headers);
  assert.equal(selected.item.subtitles, subtitles);
  assert.deepEqual(selected.streams, [{ id: '2', label: 'HD' }, { id: '3', label: '서버 4' }]);
  assert.equal(selectPlaybackStream(videos, selected.streams[1].id).streamId, '3');
  for (const id of ['0', '1', '9', '-1', '2.0', '']) assert.throws(() => selectPlaybackStream(videos, id), code('playback-stream-unavailable'));
  assert.equal(selectPlaybackStream(videos).streamId, '2');
});

test('profile target selects only playable explicit heights, with stable ties and manual overrides', () => {
  const videos = [
    { url: separate, quality: '720p' },
    { url, quality: 'HD-1' },
    { url, quality: '3840×2160 / 4K' },
    { url, quality: '1080p60' },
    { url, quality: '1280 x 720' },
    { url, quality: '720' },
    { url, quality: '360p / 480p' },
  ];
  const preferred = selectPlaybackStream(videos, undefined, '720');
  assert.deepEqual(preferred.streams.map(stream => stream.height), [undefined, 2160, 1080, 720, 720, undefined]);
  assert.equal(preferred.streamId, '4');
  assert.equal(selectPlaybackStream(videos, undefined, '1080').streamId, '3');
  assert.equal(selectPlaybackStream(videos, undefined, '480').streamId, '4', 'lowest known when none fits');
  assert.equal(selectPlaybackStream(videos, undefined, 'auto').streamId, '1');
  assert.equal(selectPlaybackStream(videos, '2', '480').streamId, '2');
  assert.throws(() => selectPlaybackStream(videos, '0', '720'), code('playback-stream-unavailable'));
  assert.equal(selectPlaybackStream([{ url, quality: 'HD-1' }, { url, quality: 'SD-2' }], undefined, '480').streamId, '0');
});

test('unwraps a single whole EDL stream, including UTF-8 length quoting', () => {
  for (const edl of [`edl://${url}`, `edl://${quote(url)},0;`, `edl://file=${quote(url)},start=0\n`]) {
    assert.equal(directVideoUrl(edl), url);
    assert.equal(selectPlaybackStream([{ url: edl }]).item.url, url);
  }
  const unicode = 'https://example.org/영상;a,b.m3u8';
  assert.equal(directVideoUrl(`edl://${quote(unicode)}`), new URL(unicode).href);
  assert.equal(directVideoUrl('edl://https://example.org/a%20b.m3u8'), 'https://example.org/a%20b.m3u8');
});

test('separate video/audio, clipped streams, concatenation and malformed EDL are skipped', () => {
  for (const edl of [separate, `edl://${url},1`, `edl://${url},0,60`, `edl://${url};${url}`, `edl://!unknown;${url}`, `edl://%999%${url}`, 'edl://', `edl://${url},start=0,start=0`, 'edl://http://example.org/video.mp4']) {
    assert.equal(directVideoUrl(edl), undefined, edl);
    assert.equal(selectPlaybackStream([{ url: edl }, { url }]).streamId, '1');
  }
});

test('empty extraction and entirely unplayable results have distinct source errors', () => {
  assert.throws(() => selectPlaybackStream([]), code('source-no-videos'));
  assert.throws(() => selectPlaybackStream([{ url: separate }, { url: 'http://example.org/video.mp4' }]), code('source-no-playable-video'));
  for (const value of ['https://', 'https://user:pass@example.org/video.mp4', 'file:///video.mp4']) assert.equal(directVideoUrl(value), undefined);
});

test('keeps split HLS and timed fragmented MP4 timelines intact', () => {
  const hls = selectPlaybackStream([{url: splitHls}]).item.edl;
  assert.equal(hls?.kind, 'hls');
  assert.deepEqual(hls.streams.map(s => s.type), ['video','audio']);
  const raw = 'edl://https://example.org/a.mp4,1,4;https://example.org/b.mp4,0,3';
  const clips = selectPlaybackStream([{url:raw}]).item.edl;
  assert.deepEqual(clips?.streams[0].segments.map(s => [s.start,s.length]), [[1,4],[0,3]]);
  assert.throws(() => selectPlaybackStream([{url:raw, headers:{Cookie:'synthetic'}}]), code('source-no-playable-video'));
  assert.equal(selectPlaybackStream([{url, audios:[{file:'https://example.org/audio.m3u8',label:'English'}]}]).item.edl?.streams[1].label,'English');
  assert.throws(() => selectPlaybackStream([{url, audios:[{file:'data:audio/synthetic',label:'unsupported'}]}]),code('source-no-playable-video'));
});
