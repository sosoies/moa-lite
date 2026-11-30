import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { chromium, type Page, type BrowserContext } from 'playwright-core';
import { build } from 'esbuild';
import { createLiteApplication } from '../server/app.js';
import { MemoryDocuments } from '../server/documents.js';
import { synchronize } from '../server/sync.js';
import { fixtureTransport, registry, repository, source } from './fixtures.js';
import { verifyPlayerControls } from './player-controls.js';
import { compareOriginalUi } from './ui-reference.js';
const root = resolve(import.meta.dirname, '../../..'), artifacts = resolve(root, '.state/verification');
await mkdir(artifacts, { recursive: true });
await build({ entryPoints: [resolve(root, 'apps/lite/client/index.ts')], outfile: resolve(artifacts, 'api.js'), bundle: true, platform: 'browser', format: 'esm', target: 'es2022' });
const store = new MemoryDocuments(), origin = 'http://127.0.0.1:5190';
const batches: number[][] = [];
let translationGate: Promise<void> | undefined;
let releaseTranslation: (() => void) | undefined;
const translationFetch: typeof fetch = async (_url, init) => {
  const prompt = JSON.parse(JSON.parse(String(init!.body)).contents[0].parts[0].text);
  batches.push(prompt.lines.map((line: any) => line.id));
  await translationGate;
  return new Response(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ lines: prompt.lines.map((line: any) => ({ id: line.id, text: '번역 ' + line.text })) }) }] } }] }), { headers: { 'Content-Type': 'application/json' } });
};
let alternate = false;
const transport = async (input: any, signal: AbortSignal) => {
  if (alternate && input.url === repository) {
    const bytes = Buffer.from(JSON.stringify([...registry, { ...registry[0], id: 124, name: 'Fixture Alternate' }]));
    return { ...await fixtureTransport(input, signal), contentType: 'application/json', bytes: bytes.toString('base64'), size: bytes.length };
  }
  return fixtureTransport(input, signal);
};
const firstTmdbToken = 'fixture-metadata-key-first', secondTmdbToken = 'fixture-metadata-key-second';
const tmdbCalls: string[] = [];
const tmdbFetch: typeof fetch = async (url, init) => {
  const target = new URL(String(url));
  assert.equal(target.pathname, '/3/search/multi');
  assert.equal(target.searchParams.has('api_key'), false);
  const authorization = new Headers(init?.headers).get('Authorization');
  tmdbCalls.push(authorization ?? '');
  if (authorization === 'Bearer ' + firstTmdbToken) return new Response('<html>Busy</html>', { status: 429, headers: { 'Retry-After': '60' } });
  assert.equal(authorization, 'Bearer ' + secondTmdbToken);
  return Response.json({ results: [{ id: 47, media_type: 'movie', title: 'Fixture movie' }] });
};
const app = createLiteApplication({ store, origin, secret: 'moa-lite-test-secret-123456789012345', setupCode: 'LITE-TEST-SETU-P001', transport, translationFetch, tmdbFetch });
const mime: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const requests: string[] = [];
const server = createServer(async (req, res) => {
  requests.push(req.url!);
  if (req.url?.startsWith('/api/') || req.url?.startsWith('/__moa/')) { await app.handle(req, res); return; }
  const path = new URL(req.url!, origin).pathname;
  let file = path === '/testing/api.js' ? resolve(artifacts, 'api.js') : resolve(root, 'apps/web/dist', '.' + path);
  if (!file.startsWith(resolve(root, 'apps/web/dist')) && path !== '/testing/api.js') { res.writeHead(404); res.end(); return; }
  try { const bytes = await readFile(file); res.setHeader('Content-Type', mime[extname(file)] ?? 'application/octet-stream'); res.end(bytes); }
  catch { file = resolve(root, 'apps/web/dist/index.html'); res.setHeader('Content-Type', 'text/html'); res.end(await readFile(file)); }
});
await new Promise<void>(resolve => server.listen(5190, '127.0.0.1', resolve));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? chromium.executablePath(), headless: true, args: ['--no-sandbox'] });
const errors: string[] = [];
async function pageFor(context: BrowserContext) { const page = await context.newPage(); page.setDefaultTimeout(30000); page.on('pageerror', error => errors.push(error.message)); return page; }
async function api(page: Page, path: string, body?: any, method = body === undefined ? 'GET' : 'POST') {
  return page.evaluate(async ({ path, body, method }) => {
    const { liteFetch } = await import('/testing/api.js' as string);
    const response = await liteFetch('/api' + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: body === undefined ? {} : { 'Content-Type': 'application/json' } });
    const value = response.status === 204 ? undefined : await response.json();
    if (!response.ok) throw new Error(JSON.stringify({ path, status: response.status, value }));
    return value;
  }, { path, body, method });
}
async function sync(page: Page) { await page.evaluate(async () => { await (await import('/testing/api.js' as string)).synchronize(); }); }
async function waitJob(page: Page, id: string, predicate: (job: any) => boolean) {
  const until = Date.now() + 30000;
  while (Date.now() < until) { const job = await api(page, '/translations/' + id); if (predicate(job)) return job; await new Promise(resolve => setTimeout(resolve, 150)); }
  throw new Error('translation-verification-timeout');
}
async function select(page: Page, id: string) { await page.evaluate(id => localStorage.setItem('moa.profile', id), id); }
async function login(page: Page, name: string) {
  await page.goto(origin + '/__moa/login'); await page.locator('[name=username]').fill(name); await page.locator('[name=password]').fill('test-password-123');
  await Promise.all([page.waitForURL(url => !url.pathname.startsWith('/__moa/')), page.locator('button.submit').click()]);
}
try {
  const one = await browser.newContext(), a = await pageFor(one);
  const mediaRequests: string[] = [];
  await one.route('https://media.fixture.example.org/**', async route => {
    const url = new URL(route.request().url()); mediaRequests.push(url.pathname);
    const file = resolve(root, 'apps/lite/test/assets', url.pathname.slice(1));
    const bytes = await readFile(file);
    const type = url.pathname.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : url.pathname.endsWith('.ts') ? 'video/mp2t' : 'video/mp4';
    const headers: Record<string, string> = { 'Access-Control-Allow-Origin': origin, 'Accept-Ranges': 'bytes', 'Content-Type': type };
    const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? '');
    if (range) { const from = Number(range[1]), to = Math.min(range[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1); headers['Content-Range'] = `bytes ${from}-${to}/${bytes.length}`; await route.fulfill({ status: 206, headers, body: bytes.subarray(from, to + 1) }); }
    else await route.fulfill({ status: 200, headers, body: bytes });
  });
  await a.goto(origin + '/__moa/setup');
  await a.locator('[name=code]').fill('LITE-TEST-SETU-P001'); await a.locator('[name=username]').fill('admin'); await a.locator('[name=password]').fill('test-password-123'); await a.locator('[name=confirm]').fill('test-password-123');
  await Promise.all([a.waitForURL(url => !url.pathname.startsWith('/__moa/')), a.locator('button[type=submit]').click()]);
  console.log('PASS original setup HTML and authenticated SPA');
  const me = await api(a, '/me'); assert.equal(me.role, 'admin');
  const profile = await api(a, '/profiles', { name: '첫 기기', color: 'blue' }); await select(a, profile.id);
  await api(a, '/admin/tmdb/config', { token: firstTmdbToken }, 'PATCH');
  assert.deepEqual(await api(a, '/metadata/status'), { tmdb: true });
  const candidatesPath = '/media/fixture/metadata/search?q=fixture';
  await assert.rejects(api(a, candidatesPath), /tmdb-429/);
  await assert.rejects(api(a, candidatesPath), /tmdb-429/);
  assert.deepEqual(tmdbCalls, ['Bearer ' + firstTmdbToken]);
  await api(a, '/admin/tmdb/config', { token: secondTmdbToken }, 'PATCH');
  assert.equal((await api(a, candidatesPath))[0]?.id, 47);
  assert.deepEqual(tmdbCalls, ['Bearer ' + firstTmdbToken, 'Bearer ' + secondTmdbToken]);
  await api(a, '/admin/tmdb/config', { clear: true }, 'PATCH');
  assert.deepEqual(await api(a, '/metadata/status'), { tmdb: false });
  console.log('PASS TMDB worker and HTTP broker rate limit, cooldown and credential rotation');
  const list = await api(a, '/sources/refresh', { url: repository }); assert.equal(list.length, 1);
  const sourceId = list[0].id;
  await api(a, `/sources/${sourceId}/install`, {});
  const filters = await api(a, `/sources/${sourceId}/filters`); assert.equal(filters.filters[0].kind, 'select');
  const preferences = await api(a, `/sources/${sourceId}/preferences`, { label: '브라우저 설정' }, 'PATCH'); assert.equal(preferences[0].value, '브라우저 설정');
  const page = await api(a, `/sources/${sourceId}/browse`, { mode: 'popular', page: 1 }); assert.equal(page.items[0].title, 'Fixture Series');
  const search = await api(a, `/sources/${sourceId}/browse`, { mode: 'search', page: 1, q: 'Fixture' }); assert.equal(search.items.length, 2);
  const filtered = await api(a, `/sources/${sourceId}/browse`, { mode: 'search', page: 1, q: 'Fixture', selection: { revision: filters.revision, filters: [{ position: filters.filters[0].position, value: 1 }] } }); assert.equal(filtered.items.length, 2);
  const cancelled = await a.evaluate(async sourceId => {
    const { liteFetch } = await import('/testing/api.js' as string), abort = new AbortController();
    const promise = liteFetch(`/api/sources/${sourceId}/browse`, { method: 'POST', body: JSON.stringify({ mode: 'search', page: 1, q: 'slow' }), signal: abort.signal });
    setTimeout(() => abort.abort(), 700);
    return (await promise).status;
  }, sourceId);
  assert.equal(cancelled, 499); assert.equal((await api(a, '/profiles'))[0].id, profile.id);
  const media = page.items[0], detail = await api(a, '/media/' + media.id); assert.equal(detail.seasons[0].episodes.length, 2);
  await api(a, '/media/' + page.items[1].id);
  const franchise = await api(a, `/media/${media.id}/franchise`); assert(franchise.seasons.some((season: any) => season.season === 2));
  const episodeId = detail.seasons[0].episodes[0].id;
  let subtitleRequests = 0;
  await a.route('**/api/lite/subtitles', route => {
    subtitleRequests++;
    return route.fulfill({json:{candidates:[{id:'fixture-sub',creatorName:'테스트',sourceUrl:'https://example.com/sub',content:'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n테스트\n',format:'vtt',confidence:1,matchedEpisode:1}],partial:true,issues:[{kind:'access-denied'}]}});
  });
  const searchPath = `/episodes/${episodeId}/subtitles/online`;
  const found = await api(a, searchPath);
  const repeated = await api(a, searchPath);
  assert.equal(found.searchId, repeated.searchId); assert.equal(subtitleRequests, 1);
  const refreshed = await api(a, searchPath + '?refresh=1');
  assert.deepEqual(refreshed.query, found.query); assert.equal(subtitleRequests, 2);
  const applied = await api(a, searchPath, {searchId:refreshed.searchId,candidateId:'fixture-sub'});
  assert.equal((await api(a, searchPath, {searchId:refreshed.searchId,candidateId:'fixture-sub'})).id, applied.id);
  await api(a, `/episodes/${episodeId}/subtitles/${applied.id}`, undefined, 'DELETE');
  await a.unroute('**/api/lite/subtitles');
  console.log('PASS local search cache, explicit retry identity and duplicate subtitle application');
  const playback = await api(a, '/playback', { episodeId }); assert.equal(playback.url, 'https://media.fixture.example.org/video.mp4'); assert.equal(playback.subtitles.length, 2);
  const hls = await api(a, '/playback', { episodeId, streamId: '1' }); assert.equal(hls.mime, 'application/vnd.apple.mpegurl');
  await api(a, '/settings', { autoFetchSubtitles: false, autoplayNext: false }, 'PATCH');
  await api(a, '/watchlist/' + media.id, undefined, 'PUT'); await api(a, '/progress', { episodeId, position: 40, duration: 100 }); await sync(a);
  assert.equal((await api(a, '/media/' + media.id)).overview, '원본 MOA 화면 검증');
  console.log('PASS QuickJS/WASM list → search → filters → detail → episodes → videos, direct playback session and subtitle Blob');
  const two = await browser.newContext(), b = await pageFor(two); await login(b, 'admin');
  const restored = await api(b, '/profiles'); assert.equal(restored[0].id, profile.id); await select(b, profile.id);
  const watchlist = await api(b, '/watchlist'); assert.equal(watchlist[0].id, media.id);
  const history = await api(b, '/history'); assert.equal(history.items.length, 1);
  const continued = (await api(b, '/home?continueScope=all')).rows.find((row: any) => row.kind === 'continue')?.items.find((card: any) => card.id === media.id);
  assert.equal(continued?.resume?.episodeId, detail.seasons[0].episodes[1].id);
  assert.equal(continued?.resume?.kind, 'next');
  assert.equal(continued?.resume?.position, 0);
  assert.equal((await api(b, '/history')).items.length, 1, 'next target is not viewing history');
  console.log('PASS completed episode continues to next episode on a freshly synced device without phantom history');
  const continueCards = async (page: Page) => (await api(page, '/home?continueScope=all')).rows.find((row: any) => row.kind === 'continue')?.items ?? [];
  await b.goto(origin + '/');
  await b.locator('.row-landscape').getByRole('button', { name: media.title + ' 더 보기' }).click();
  await b.getByRole('dialog').getByRole('button', { name: '홈 이어보기에서 숨기기' }).click();
  await b.getByRole('dialog').waitFor({ state: 'detached' });
  assert(!(await continueCards(b)).some((item: any) => item.id === media.id));
  await sync(b); await sync(a);
  assert(!(await continueCards(a)).some((item: any) => item.id === media.id));
  assert.equal((await api(a, '/history')).items.length,1);
  assert.equal((await api(a, '/watchlist'))[0].id,media.id);
  const reopened = await api(a,'/playback',{episodeId,startPosition:40});
  const savePosition = (position: number) => api(a,'/progress',{episodeId,position,duration:100,continueVisibility:reopened.continueVisibility});
  await savePosition(40);
  assert(!(await continueCards(a)).some((item: any) => item.id === media.id));
  await savePosition(42); await sync(a); await sync(b);
  assert((await continueCards(b)).some((item: any) => item.id === media.id));
  // Replay the old card action after both devices have seen the new viewing.
  const staleHide = new URLSearchParams({asOf:continued.continueAsOf,groupId:continued.groupId,resumeMediaId:continued.resumeMediaId});
  await api(b,'/home/continue/'+encodeURIComponent(media.id)+'/hidden?'+staleHide,{},'PUT');
  assert((await continueCards(b)).some((item: any) => item.id === media.id));
  console.log('PASS Home hides Continue across devices, preserves history/list, and newer viewing wins a delayed hide');
  assert.equal((await api(b, '/sources'))[0].installed, true);
  const savedAlternate = page.items[1].id;
  await api(a, '/media/' + media.id + '/group', { action: 'merge', otherId: savedAlternate }, 'PATCH');
  await api(a, '/watchlist/' + savedAlternate, undefined, 'PUT');
  await sync(a); await sync(b);
  const [groupedSave] = await api(b, '/watchlist?sort=updated');
  assert.equal(groupedSave.resumeMediaId, media.id);
  const groupPath = '/watchlist/' + media.id + '/group?savedEdition=' + groupedSave.watchlistMediaId;
  assert.deepEqual(await api(b, groupPath), { grouped: true, inWatchlist: true });
  await two.setOffline(true);
  await api(b, groupPath, undefined, 'DELETE'); await api(b, groupPath, undefined, 'DELETE');
  assert.equal((await api(b, '/watchlist')).length, 0);
  await two.setOffline(false); await sync(b); await sync(a);
  assert.equal((await api(a, '/watchlist')).length, 0);
  console.log('PASS second device restores shared sources, profile, watchlist/history; deletion propagates');
  await one.setOffline(true);
  await a.evaluate(() => { (globalThis as any).testNow = Date.now; Date.now = () => (globalThis as any).testNow() + 61000; });
  await api(a, '/settings', { autoplayDelay: 8, nextEpisodeLeadSeconds: 90 }, 'PATCH');
  const sourcePath = '/sources/' + sourceId;
  const initialType = (await api(b, '/sources')).find((row: any) => row.id === sourceId).type;
  const [draftType, committedType] = ['movie', 'series', 'anime'].filter(type => type !== initialType);
  await api(a, sourcePath, { type:draftType }, 'PATCH');
  await api(b, sourcePath, { type:committedType }, 'PATCH');
  await sync(b);
  const committedRevision = (await store.get('shared')).revision;
  await a.evaluate(() => { Date.now = (globalThis as any).testNow; delete (globalThis as any).testNow; });
  await one.setOffline(false); await sync(a); await sync(b); assert.equal((await api(b, '/settings')).autoplayDelay, 8);
  assert.equal((await api(b, '/settings')).nextEpisodeLeadSeconds, 90);
  assert.equal((await api(a, '/sources')).find((row: any) => row.id === sourceId).type, committedType);
  assert.equal(await a.evaluate(() => sessionStorage.getItem('moa-lite.shared-conflict')), me.id);
  assert.equal((await store.get('shared')).revision, committedRevision, 'conflict-only convergence should not upload another revision');
  await a.goto(origin + '/title/' + media.id);
  const conflictNotice = a.getByRole('status').filter({hasText:'먼저 저장된 값'});
  await conflictNotice.getByRole('button', {name:'확인'}).click();
  assert.equal(await a.evaluate(() => sessionStorage.getItem('moa-lite.shared-conflict')), null);
  await api(a, sourcePath, { type:initialType }, 'PATCH'); await sync(a); await sync(b);
  for (const invalid of [-1, 601, 0.5, '60']) {
    await assert.rejects(api(b, '/settings', { nextEpisodeLeadSeconds: invalid }, 'PATCH'), /invalid-next-episode-lead/);
  }
  console.log('PASS offline changes persist and retry');
  const inviteResponse = await one.request.post(origin + '/__moa/api/invites', { headers: { Origin: origin, 'X-Moa-Request': '1' }, data: { label: '검증', maxUses: 1, expiresInDays: null } });
  assert.equal(inviteResponse.status(), 201); const invite = await inviteResponse.json();
  const third = await browser.newContext(), c = await pageFor(third); await c.goto(invite.url);
  await c.locator('[name=username]').fill('member'); await c.locator('[name=password]').fill('test-password-123'); await c.locator('[name=confirm]').fill('test-password-123');
  await Promise.all([c.waitForURL(url => !url.pathname.startsWith('/__moa/')), c.locator('button[type=submit]').click()]);
  assert.deepEqual(await api(c, '/profiles'), []); assert.equal((await api(c, '/sources'))[0].installed, true);
  const denied = await third.request.patch(origin + '/api/admin/tmdb/config', { headers: { Origin: origin }, data: { clear: true } }); assert.equal(denied.status(), 403);
  console.log('PASS second account data isolation, invitations and administrator permissions');
  const fallback = await browser.newContext();
  await fallback.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
  const d = await pageFor(fallback); await login(d, 'admin'); await api(d, '/profiles'); await select(d, profile.id);
  const e = await pageFor(fallback); await e.goto(origin + '/profiles'); await api(e, '/profiles'); await select(e, profile.id);
  const extraProfiles = await Promise.all([api(d, '/profiles', { name: '탭 하나' }), api(e, '/profiles', { name: '탭 둘' })]);
  const together = await api(d, '/profiles'); assert(extraProfiles.every(row => together.some((profile: any) => profile.id === row.id))); await sync(d);
  await d.evaluate(async () => { await (await import('/testing/api.js' as string)).beforeLogout(); });
  await fallback.request.post(origin + '/__moa/api/logout', { headers: { Origin: origin, 'X-Moa-Request': '1' }, data: {} });
  await d.evaluate(async () => { await (await import('/testing/api.js' as string)).afterLogout(); });
  await e.waitForURL(url => url.pathname === '/__moa/login'); await e.waitForLoadState('networkidle');
  await login(d, 'member'); assert.deepEqual(await api(d, '/profiles'), []);
  await e.goto(origin + '/profiles'); assert.deepEqual(await api(e, '/profiles'), []);
  await fallback.close();
  console.log('PASS concurrent tabs with IndexedDB lock fallback and same-device account switch isolation');
  await api(a, '/admin/translation/config', { apiKey: 'test-gemini-api-key-only', enabled: true, batchSize: 10, requestIntervalMs: 3000, retryCount: 0 }, 'PATCH');
  const content = 'WEBVTT\n\n' + Array.from({ length: 25 }, (_, i) => `00:00:${String(i).padStart(2, '0')}.000 --> 00:00:${String(i + 1).padStart(2, '0')}.000\nLine ${i}\n`).join('\n');
  const job = await api(a, `/episodes/${episodeId}/subtitles/translate`, { content, format: 'vtt', sourceLabel: '테스트', sourceLanguage: 'en' });
  assert.equal(job.total, 25);
  await waitJob(a, job.id, job => job.done === 10);
  await a.goto('about:blank');
  const pausedBatches = batches.length; await new Promise(resolve => setTimeout(resolve, 3300)); assert.equal(batches.length, pausedBatches);
  await a.goto(origin + '/title/' + media.id); await api(a, '/profiles');
  const completed = await waitJob(a, job.id, job => job.state === 'completed'); assert.equal(completed.done, 25);
  assert.deepEqual(batches.map(batch => batch.length), [10, 10, 5]); assert.equal(new Set(batches.flat()).size, 25);
  const cached = await api(a, `/episodes/${episodeId}/subtitles/translate`, { content, format: 'vtt', sourceLabel: '테스트', sourceLanguage: 'en' }); assert.equal(cached.cached, true);
  const beforeCancel = batches.length;
  const cancelledJob = await api(a, `/episodes/${episodeId}/subtitles/translate`, { content: content.replaceAll('Line', 'Cancel'), format: 'vtt', sourceLabel: '테스트', sourceLanguage: 'en' });
  await api(a, '/translations/' + cancelledJob.id, undefined, 'DELETE');
  await new Promise(resolve => setTimeout(resolve, 3100)); assert.equal((await api(a, '/translations/' + cancelledJob.id)).state, 'cancelled'); assert(batches.length <= beforeCancel + 1);
  console.log('PASS browser translation batches, tab-close pause, checkpoint resume, device cache and cancellation');
  const entry = { ...registry[0], id: '123', format: 'mangayomi-js' };
  const invoke = async (code: string, timeoutMs = 100) => a.evaluate(async ({ source, entry, timeoutMs }) => {
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source)))].map(x => x.toString(16).padStart(2, '0')).join('');
    return new Promise<any>((resolve, reject) => { const worker = new Worker('/runtime/source-worker.js', { type: 'module' }); const timer = setTimeout(() => { worker.terminate(); reject(new Error('worker-test-timeout')); }, 5000); worker.onerror = event => { clearTimeout(timer); worker.terminate(); resolve({type:'failure',code:'execution_failed',message:event.message}); }; worker.onmessage = ({ data }) => { if (['result', 'failure'].includes(data.type)) { clearTimeout(timer); worker.terminate(); resolve(data); } }; worker.postMessage({ type: 'invoke', bundle: { source, entry, codeDigest: digest, action: 'list', preferences: {}, timeoutMs } }); });
  }, { source: code, entry, timeoutMs });
  const loop = await invoke('class DefaultExtension extends MProvider { async getPopular(){while(true){}} }'); assert.equal(loop.code, 'execution_timeout');
  const allocate = (bytes: number) => invoke(`class DefaultExtension extends MProvider {
    async getPopular(){const buffer = new ArrayBuffer(${bytes}); return { list: [], hasNextPage: buffer.byteLength === ${bytes} };}
  }`, 3000);
  const memory = await allocate(65 * 1024 * 1024);
  assert.deepEqual(memory, { type: 'failure', code: 'execution_failed' });
  const healthy = await allocate(1024);
  assert.equal(healthy.type, 'result');
  assert.equal(healthy.value.result.hasNextPage, true);
  console.log('PASS actual Worker CPU timeout and 64 MiB memory limit');
  // Hold the native video before its metadata, when changing currentTime alone cannot clear #t=.
  let releaseMedia!: () => void;
  const mediaGate = new Promise<void>(resolve => { releaseMedia = resolve; });
  const fixtureVideo = await readFile(resolve(root, 'apps/lite/test/assets/video.mp4'));
  await a.route('**/video.mp4', async route => {
    await mediaGate;
    // A navigation or session replacement can retire a request before this gate opens.
    await route.fulfill({ contentType: 'video/mp4', headers: { 'Access-Control-Allow-Origin': origin }, body: fixtureVideo }).catch(() => {});
  });
  const restart = a.getByRole('button', { name: '처음부터', exact: true });
  try {
    await a.goto(origin + '/watch/' + episodeId + '?t=61', { waitUntil: 'domcontentloaded' });
    await restart.waitFor();
    await a.waitForFunction(() => document.querySelector('video')?.src.endsWith('#t=61'));
    await a.waitForTimeout(2500);
    await a.evaluate(() => { const video = document.querySelector('video')!; video.pause(); video.dispatchEvent(new Event('waiting')); });
    await restart.waitFor({ state: 'hidden', timeout: 4100 });
    await a.reload({ waitUntil: 'domcontentloaded' });
    await restart.waitFor();
    await a.waitForFunction(() => document.querySelector('video')?.src.endsWith('#t=61'));
    await restart.click();
    await a.waitForFunction(() => document.querySelector('video')?.src.endsWith('/video.mp4'));
  } finally {
    releaseMedia();
    await a.unroute('**/video.mp4');
  }
  await a.waitForFunction(() => { const video = document.querySelector('video'); return video && video.readyState >= 2 && video.currentTime < 5; });
  console.log('PASS explicit resume hint expires while waiting and restart before metadata opens a session at zero');
  await api(a, '/settings', { preferredQuality: '1080' }, 'PATCH');
  const preferred = await api(a, '/playback', { episodeId });
  assert.equal(preferred.streamId, '1');
  assert.deepEqual(preferred.streams.map((stream: {height: number}) => stream.height), [720, 1080]);
  let failedMasterRequests = 0;
  await a.route('**/master.m3u8', route => {
    failedMasterRequests++;
    return route.fulfill({ contentType: 'application/vnd.apple.mpegurl', headers: { 'Access-Control-Allow-Origin': origin }, body: 'invalid manifest' });
  });
  await a.goto(origin + '/watch/' + episodeId + '?t=0');
  await a.locator('video').waitFor();
  await a.waitForFunction(() => { const v = document.querySelector('video'); return v && v.readyState >= 2; });
  await a.evaluate(async () => { const video = document.querySelector('video')!; video.muted = true; video.currentTime = 1; await video.play(); });
  await a.waitForFunction(() => document.querySelector('video')!.currentTime > 1.2);
  await a.evaluate(() => { document.querySelector('video')!.currentTime = 4; });
  await a.waitForFunction(() => document.querySelector('video')!.currentTime >= 4);
  assert(mediaRequests.includes('/video.mp4'));
  assert.equal(failedMasterRequests, 1, 'failed preferred stream falls back to the earlier MP4');
  await a.unroute('**/master.m3u8');
  await api(a, '/settings', { preferredQuality: '720' }, 'PATCH');
  console.log('PASS preferred stream wraps to an earlier playable source');
  console.log('PASS original MOA player directly plays MP4, seeks and loads Korean VTT');
  await a.waitForFunction(() => document.querySelector<HTMLTrackElement>('video track')?.readyState === HTMLTrackElement.LOADED);
  await a.getByRole('button', { name: '자막 및 음성', exact: true }).click({ force: true });
  await a.getByRole('button', { name: '끄기', exact: true }).click();
  await a.locator('video track').waitFor({ state: 'detached' });
  await a.evaluate(() => {
    const video = document.querySelector('video')!;
    video.pause();
    // Replace only the first request. Chromium parses the empty WebVTT and emits its own load event.
    const observer = new MutationObserver(() => {
      const track = video.querySelector('track');
      if (!track) return;
      observer.disconnect();
      (window as any).__failedSubtitle = { track, url: track.src, video, position: video.currentTime };
      track.src = 'data:text/vtt,WEBVTT%0A%0A';
    });
    observer.observe(video, { childList: true });
  });
  await a.getByRole('button', { name: '한국어', exact: true }).click();
  await a.locator('.player-notice').getByRole('button', { name: '변경' }).click();
  await a.getByRole('button', { name: '한국어', exact: true }).click();
  await a.waitForFunction(() => {
    const track = document.querySelector<HTMLTrackElement>('video track');
    const failed = (window as any).__failedSubtitle;
    return track && track !== failed.track && track.src === failed.url && !!track.track.cues?.length
      && document.querySelector('video') === failed.video && failed.video.currentTime === failed.position;
  });
  await a.getByRole('button', { name: '자막 및 음성', exact: true }).click({ force: true });
  console.log('PASS same WebVTT selection recovers from an empty first load without replacing or seeking the video');
  await a.evaluate(() => { const video = document.querySelector('video')!; video.pause(); video.currentTime = 1; });
  await a.getByRole('button', { name: '자막 및 음성', exact: true }).click({ force: true });
  await a.getByRole('button', { name: /한국어 ASS/ }).click();
  await a.waitForFunction(() => [...document.querySelectorAll('canvas')].some(canvas => canvas.width > 0 && canvas.height > 0));
  console.log('PASS initial ASS canvas');
  await a.reload();
  await a.waitForFunction(() => [...document.querySelectorAll('canvas')].some(canvas => canvas.width > 0 && canvas.height > 0));
  await sync(a); await sync(b);
  const otherPlayer = await api(b,'/playback',{episodeId});
  assert.equal(otherPlayer.subtitleChoiceId,otherPlayer.subtitles.find((track: any) => track.format === 'ass').choiceId);
  assert.match(otherPlayer.subtitleChoiceId,/^extension:[a-f0-9]{64}$/);
  console.log('PASS an explicit ASS selection restores via its opaque identifier on a second device');
  console.log('PASS restored ASS canvas');
  await a.getByRole('button', { name: '자막 및 음성', exact: true }).click({ force: true });
  await a.evaluate(async () => { await document.querySelector('video')!.play(); });
  await a.waitForFunction(() => document.querySelector('video')!.currentTime > 1.7);
  await a.evaluate(() => document.querySelector('video')!.pause());
  await a.getByRole('button', { name: '자막 및 음성', exact: true }).click({ force: true });
  await a.waitForLoadState('networkidle');
  await a.screenshot({ path: resolve(artifacts, 'player-ass.png') });
  await a.getByRole('button', { name: '자막 및 음성', exact: true }).click({ force: true });
  await a.getByRole('button', { name: '한국어', exact: true }).click();
  await a.getByRole('button', { name: '자막 및 음성', exact: true }).click({ force: true });
  await a.waitForFunction(() => [...(document.querySelector('video')?.textTracks ?? [])].some(track => track.mode === 'showing' && !!track.cues?.length));
  console.log('PASS original JASSUB Korean ASS rendering and VTT track switching');
  // The selected track survives reload; custom VTT styling travels with the same video into PiP.
  await a.evaluate(() => { const key = `moa.deviceSettings:${JSON.stringify([localStorage.getItem('moa-lite.account'),localStorage.getItem('moa.profile')])}`; localStorage.setItem(key,JSON.stringify({...JSON.parse(localStorage.getItem(key)||'{}'),subtitleSize:'large',subtitleBackground:'soft'})); });
  await a.reload();
  await a.waitForFunction(() => document.querySelector('video')?.readyState! >= 2);
  await a.evaluate(() => { const v = document.querySelector('video')!; v.pause(); v.currentTime = 1; (window as any).__pipVideo = v; });
  await a.waitForFunction(() => !!document.querySelector('.subtitle-cue')?.textContent);
  assert.equal(await a.locator('.subtitle-overlay').getAttribute('data-background'), 'soft');
  await a.getByRole('button', { name: 'PIP', exact: true }).click({ force: true });
  await a.waitForFunction(() => !!(window as any).documentPictureInPicture?.window?.document.querySelector('video'));
  assert(await a.evaluate(async () => {
    const w = (window as any).documentPictureInPicture.window;
    const url = w.document.querySelector('video track')?.src;
    return w.document.querySelector('video') === (window as any).__pipVideo && !!w.document.querySelector('.subtitle-cue')?.textContent
      && url?.startsWith('blob:') && (await (await w.fetch(url)).text()).includes('WEBVTT');
  }));
  await a.evaluate(() => (window as any).documentPictureInPicture.window.close());
  await a.waitForFunction(() => document.querySelector('video') === (window as any).__pipVideo);
  assert(await a.locator('.subtitle-cue').count() > 0);
  await a.evaluate(() => { const key = `moa.deviceSettings:${JSON.stringify([localStorage.getItem('moa-lite.account'),localStorage.getItem('moa.profile')])}`; localStorage.setItem(key,JSON.stringify({...JSON.parse(localStorage.getItem(key)||'{}'),subtitleSize:'medium',subtitleBackground:'original'})); });
  await a.reload();
  await a.waitForFunction(() => [...(document.querySelector('video')?.textTracks ?? [])].some(track => track.mode === 'showing' && !!track.cues?.length));
  await a.getByRole('button', { name: '자막 및 음성', exact: true }).click({ force: true });
  console.log('PASS subtitle preference reload, styled VTT overlay, Document PiP subtitle/video continuity and return');
  const beforeImport = requests.length;
  await a.getByLabel('자막 파일 선택', { exact: true }).setInputFiles(resolve(root, 'packages/subtitles-ko/test/fixtures/lite-korean.7z'));
  await a.getByRole('button', { name: '구름 정원 1화.srt', exact: true }).waitFor();
  await a.getByRole('button', { name: '구름 정원 2화.srt', exact: true }).waitFor();
  await a.getByRole('button', { name: '구름 정원 1화.srt', exact: true }).click();
  await a.waitForFunction(() => [...(document.querySelector('video')?.textTracks ?? [])].some(track => track.mode === 'showing' && [...(track.cues ?? [])].some(cue => (cue as VTTCue).text.includes('한글 자막 1화'))));
  assert(!requests.slice(beforeImport).some(path => path.startsWith('/api/lite/subtitles') || path.startsWith('/api/lite/convert') || path.startsWith('/api/subtitles/import')));
  console.log('PASS local Korean 7z upload, episode selection and actual VTT rendering with no server import/conversion');
  await a.reload();
  await a.waitForFunction(() => [...(document.querySelector('video')?.textTracks ?? [])].some(track => [...(track.cues ?? [])].some(cue => (cue as VTTCue).text.includes('한글 자막 1화'))));
  console.log('PASS selected upload restores from the device subtitle cache after reload');

  await a.screenshot({ path: resolve(artifacts, 'player.png') });
  await a.evaluate(() => document.querySelector('video')!.pause());
  await a.getByRole('button', { name: '재생 설정', exact: true }).click({ force: true });
  const qualityOptions = a.getByRole('group', { name: '화질', exact: true });
  assert.equal(await qualityOptions.getByRole('button', { name: '720p', exact: true }).getAttribute('aria-pressed'), 'true');
  await qualityOptions.getByRole('button', { name: '1080p', exact: true }).click();
  await a.waitForFunction(() => { const video = document.querySelector('video'); return video && video.currentSrc.startsWith('blob:') && video.readyState >= 2; });
  await a.evaluate(async () => { const video = document.querySelector('video')!; video.muted = true; video.currentTime = 1; await video.play(); });
  await a.waitForFunction(() => document.querySelector('video')!.currentTime > 1.2);
  await a.getByRole('button', { name: '재생 설정', exact: true }).click({ force: true });
  assert.equal(await qualityOptions.getByRole('button', { name: '144p', exact: true }).getAttribute('aria-pressed'), 'true');
  await a.getByText('화질 · 지금 144p', { exact: true }).waitFor();
  await qualityOptions.getByRole('button', { name: '72p', exact: true }).click();
  await a.getByText('화질 · 지금 72p', { exact: true }).waitFor();
  await qualityOptions.getByRole('button', { name: '자동', exact: true }).click();
  assert.equal(await qualityOptions.getByRole('button', { name: '자동', exact: true }).getAttribute('aria-pressed'), 'true');
  await a.evaluate(() => { document.querySelector('video')!.currentTime = 5; });
  await a.waitForFunction(() => document.querySelector('video')!.currentTime > 5);
  assert(mediaRequests.includes('/master.m3u8')); assert(mediaRequests.some(path => /high-\d+\.ts/.test(path)));
  console.log('PASS original hls.js player directly loads manifests/segments, switches quality and seeks');
  await a.getByRole('button', { name: '재생 설정', exact: true }).click({ force: true });
  await a.getByRole('button', { name: '다음 화 (N)', exact: true }).click({ force: true });
  await a.waitForURL(origin + '/watch/' + detail.seasons[0].episodes[1].id);
  await a.waitForFunction(() => document.querySelector('video')!.readyState >= 2);
  console.log('PASS next episode through the original player controls');
  await verifyPlayerControls(a, origin, episodeId, detail.seasons[0].episodes[1].id);
  console.log('PASS device shortcut editing and reset, temporary holds, episode speed and narrow-screen unmute');
  await a.goto(origin + '/title/' + media.id); await a.locator('.season-trigger[aria-haspopup=menu]').waitFor();
  await a.locator('.season-trigger[aria-haspopup=menu]').click(); await a.getByRole('menuitemradio', { name: /시즌 2/ }).click();
  await a.waitForURL(origin + '/title/' + page.items[1].id); await a.getByRole('heading', { name: 'Fixture Series Season 2', exact: true }).waitFor();
  console.log('PASS season switch through the original MOA season picker');
  await api(a, '/settings', { navigation: ['home', 'movies', 'anime', 'series'].map((id, index) => ({ id, name: ['홈', '영화', '애니', '시리즈'][index], sourceIds: [sourceId], includeLocal: false })) }, 'PATCH');
  await compareOriginalUi(browser, a, path => api(a, path), profile.id, media.id, artifacts);
  await a.setViewportSize({ width: 390, height: 844 });
  await a.goto(origin + '/settings#playback');
  const quality = a.getByRole('combobox', { name: 'preferredQuality', exact: true });
  await quality.click();
  await a.getByRole('option', { name: '720p', exact: true }).click();
  await a.waitForFunction(() => document.querySelector('[aria-label="preferredQuality"]')?.textContent?.includes('720p'));
  await a.goto(origin + '/settings#tabs');
  const reset = a.locator('#tabs').getByRole('button', { name: '기본값', exact: true });
  await reset.click();
  const confirmation = a.getByRole('alertdialog', { name: '탭 초기화' });
  await confirmation.waitFor();
  assert(await confirmation.getByRole('button', { name: '취소' }).evaluate(el => el === document.activeElement));
  await a.keyboard.press('Escape');
  await confirmation.waitFor({ state: 'detached' });
  assert(await reset.evaluate(el => el === document.activeElement));
  console.log('PASS mobile settings dropdown selection and confirmation cancellation/focus restoration');
  await a.evaluate(() => { localStorage.setItem('moa.remoteMode', 'on'); window.dispatchEvent(new Event('moa:remote-mode')); });
  await a.goto(origin + '/settings#playback');
  await quality.focus(); await quality.press('Enter'); await quality.press('Home'); await quality.press('ArrowDown'); await quality.press('Enter');
  await a.waitForFunction(() => document.querySelector('[aria-label="preferredQuality"]')?.textContent?.includes('1080p'));
  await a.evaluate(() => { localStorage.setItem('moa.remoteMode', 'off'); window.dispatchEvent(new Event('moa:remote-mode')); });
  console.log('PASS TV remote does not intercept dropdown navigation or selection');

  await a.setViewportSize({ width: 1280, height: 720 });
  alternate = true;
  const updatedSources = await api(a, '/sources/refresh', { url: repository });
  const secondSource = updatedSources.find((item: any) => item.name === 'Fixture Alternate');
  await api(a, `/sources/${secondSource.id}/install`, {});
  const alternateList = await api(a, `/sources/${secondSource.id}/browse`, { mode: 'popular', page: 1 });
  const alternateMedia = alternateList.items[0];
  const alternateDetail = await api(a, '/media/' + alternateMedia.id);
  await api(a, `/media/${media.id}/group`, { action: 'merge', otherId: alternateMedia.id }, 'PATCH');
  // Hold the first translation response: switching sources must preserve an auto job
  // even before it has produced a subtitle track, and while another track is selected.
  translationGate = new Promise<void>(resolve => { releaseTranslation = resolve; });
  const pendingTranslation = await api(a, `/episodes/${episodeId}/subtitles/translate`, {
    content: 'WEBVTT\n\n00:00:00.000 --> 00:00:07.000\nPending handoff translation\n', format: 'vtt', sourceLabel: 'Handoff', sourceLanguage: 'en',
  });
  await a.evaluate(({ episodeId, profileId, jobId }) => {
    sessionStorage.setItem('moa.translationJob:' + JSON.stringify([profileId, episodeId]), JSON.stringify({ id: jobId, label: 'Handoff', origin: 'auto' }));
  }, { episodeId, profileId: profile.id, jobId: pendingTranslation.id });
  await a.goto(origin + '/watch/' + episodeId + '?t=0');
  await a.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2);
  await a.evaluate(() => { document.querySelector('video')!.pause(); });
  await a.getByLabel('자막 파일 선택', { exact: true }).setInputFiles({ name: 'carry.srt', mimeType: 'text/plain', buffer: Buffer.from('1\n00:00:00,000 --> 00:00:07,000\n옮겨 온 자막\n') });
  await a.getByRole('button', { name: 'carry.srt', exact: true }).waitFor();
  await a.getByRole('button', { name: '번역 진행 중 0%', exact: true }).waitFor();
  await a.getByRole('button', { name: /자막 설정/ }).click();
  await a.getByRole('button', { name: '+0.5', exact: true }).click();
  await a.keyboard.press('Escape');
  await a.getByRole('button', { name: '재생 설정', exact: true }).click({ force: true });
  await a.getByRole('button', { name: '다른 소스 선택', exact: true }).click();
  await a.getByRole('button', { name: 'Fixture Alternate', exact: true }).click();
  await a.getByRole('button', { name: '이 회차로 재생', exact: true }).click();
  await a.waitForURL(url => url.pathname === '/watch/' + alternateDetail.seasons[0].episodes[0].id);
  assert.equal(await a.evaluate(({ profileId, target }) => {
    return JSON.parse(sessionStorage.getItem('moa.translationJob:' + JSON.stringify([profileId, target])) || 'null')?.id;
  }, { profileId: profile.id, target: alternateDetail.seasons[0].episodes[0].id }), pendingTranslation.id);
  assert.notEqual((await api(a, '/translations/' + pendingTranslation.id)).state, 'cancelled');
  await a.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2);
  await a.evaluate(() => document.querySelector('video')!.pause());
  releaseTranslation!(); translationGate = undefined;
  await waitJob(a, pendingTranslation.id, job => job.state === 'completed');
  console.log('PASS source switch before first translated cue preserves the auto job through completion');
  await a.waitForFunction(() => [...(document.querySelector('video')?.textTracks ?? [])].some(track => [...(track.cues ?? [])].some(cue => (cue as VTTCue).text.includes('옮겨 온 자막') && cue.startTime === .5)));
  await a.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2);
  await a.evaluate(() => { const v = document.querySelector('video')!; v.pause(); v.currentTime = 3; });
  await a.waitForFunction(() => { const v = document.querySelector('video'); return v && !v.seeking && v.currentTime >= 3; });
  await a.getByRole('button', { name: '뒤로', exact: true }).evaluate((el: HTMLButtonElement) => el.click());
  await a.waitForURL(url => url.pathname !== '/watch/' + alternateDetail.seasons[0].episodes[0].id);
  await a.waitForFunction(async (mediaId: string) => {
    const { liteFetch } = await import('/testing/api.js' as string);
    const history = await (await liteFetch('/api/history', {})).json();
    return history.items.some((item: any) => item.media.id === mediaId && item.episode.progress.position >= 3);
  }, alternateMedia.id);
  const saved = await api(a, '/history');
  assert(saved.items.some((item: any) => item.media.id === alternateMedia.id && item.episode.progress.position >= 3));
  console.log('PASS source switch retains local subtitle and offset, and leaving playback saves the final position');
  await api(a, '/progress', { episodeId, position: 200, duration: 1400 });
  await api(a, '/progress', { episodeId: detail.seasons[0].episodes[1].id, position: 1400, duration: 1400 });
  assert(!(await api(a, '/home?continueScope=all')).rows.find((r: any) => r.kind === 'continue')?.items.some((c: any) => c.id === media.id), 'old unfinished episode must not override latest completed finale');
  await a.goto(origin + '/history');
  await a.getByRole('button', { name: 'Fixture Series 작품 기록 모두 삭제', exact: true }).first().click();
  const erase = a.getByRole('alertdialog', { name: '작품 기록을 모두 삭제할까요?' });
  await erase.waitFor();
  await erase.getByRole('button', { name: '취소', exact: true }).click();
  assert.equal((await api(a, '/history')).items.find((item: any) => item.media.id === media.id).groupedCount, 2);
  await a.getByRole('switch', { name: '작품별로 보기', exact: true }).click();
  await a.waitForFunction(() => { const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="작품별로 보기"]'); return toggle?.getAttribute('aria-checked') === 'false' && !toggle.disabled; });
  assert.equal((await api(a, '/history')).items.filter((item: any) => item.media.id === media.id).length, 2);
  await api(a, '/history/media/' + media.id, undefined, 'DELETE');
  assert(!(await api(a, '/history')).items.some((item: any) => item.media.id === media.id));
  await sync(a); await sync(b);
  assert(!(await api(b, '/history')).items.some((item: any) => item.media.id === media.id));
  console.log('PASS grouped history cancellation, per-episode view and whole-title deletion synced across devices');
  // A new device can restore more than one page of episodes for a single title.
  const historyMedia = 'history-pages', watchedAt = '2020-01-01';
  const change = (key: string[], value: Record<string, unknown>) => ({ key: JSON.stringify(key), base: 0, value });
  const historyChanges = [change(['media', historyMedia], { id: historyMedia, folder_id: null, title: 'History fixture', type: 'series', metadata: '{}', added_at: watchedAt })];
  for (let n = 1; n <= 41; n++) {
    const id = `history-episode-${String(n).padStart(2,'0')}`;
    historyChanges.push(
      change(['episodes', id], { id, media_id: historyMedia, season: 1, number: n, title: `Episode ${n}`, duration: 600, thumb: null }),
      change(['progress', profile.id, id], { profile_id: profile.id, episode_id: id, position: 60, duration: 600, completed: 0, updated_at: watchedAt })
    );
  }
  historyChanges.push(
    change(['source_media', historyMedia], { media_id: historyMedia, source_id: sourceId, url: '/history-fixture', detail_at: 0 }),
    change(['source_episodes', 'history-episode-01'], { episode_id: 'history-episode-01', url: '/history-fixture/ep1' })
  );
  assert.deepEqual((await synchronize(store, me.id, { since: 0, changes: historyChanges })).conflicts, []);
  await sync(a); await sync(b);
  assert.equal((await api(b, '/history?groupHistory=true')).items.find((item: any) => item.media.id === historyMedia)?.groupedCount, 41);
  await a.goto(origin + '/history');
  const historyRows = a.locator('.history-item');
  await a.waitForFunction(() => document.querySelectorAll('.history-item').length === 40);
  await historyRows.nth(39).scrollIntoViewIfNeeded();
  const lastEpisode = a.locator('.history-thumb[href="/watch/history-episode-01"]');
  await lastEpisode.waitFor();
  assert.equal(await a.locator('.history-body[href="/title/history-pages"]').count(), 41);
  await lastEpisode.click();
  await a.waitForURL('**/watch/history-episode-01');
  await a.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2);
  await a.goBack();
  await a.getByRole('switch', { name: '작품별로 보기' }).click();
  const groupedHistory = a.getByRole('button', { name: 'History fixture 작품 기록 모두 삭제' });
  await groupedHistory.waitFor();
  assert.equal(await a.locator('.history-body[href="/title/history-pages"]').count(), 1);
  await groupedHistory.click();
  await erase.getByRole('button', { name: '모두 삭제', exact: true }).click();
  await groupedHistory.waitFor({ state: 'detached' });
  assert(!(await api(a, '/history?groupHistory=true')).items.some((item: any) => item.media.id === historyMedia));
  await sync(a); await sync(b);
  assert(!(await api(b, '/history?groupHistory=true')).items.some((item: any) => item.media.id === historyMedia));
  console.log('PASS restored 41 episodes, played a page-two entry, regrouped and synced whole-title deletion');
  assert(!requests.some(path => /\/api\/.*(?:\.mp4|\.m3u8|\.ts)/.test(path)));
  assert.deepEqual(errors, []);
  console.log('PASS existing MOA desktop/mobile title UI, SPA direct entry, no video transfer through API, no browser errors');
  await readFile(resolve(root, 'apps/web/dist/runtime/quickjs.wasm'));
  console.log('Browser verification complete. Artifacts: ' + artifacts);
} catch (error) {
  console.error('Browser errors:',errors);
  for (const [i,page] of browser.contexts().flatMap(c=>c.pages()).entries()) {
    await page.screenshot({path:resolve(artifacts,`failure-${i}.png`)}).catch(()=>{});
    await writeFile(resolve(artifacts,`failure-${i}.html`),await page.content()).catch(()=>{});
  }
  throw error;
} finally { releaseTranslation?.(); await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
