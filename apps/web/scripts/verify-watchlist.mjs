// Actual routes and React Query, isolated API with deterministic alternative editions.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
const { chromium } = createRequire(new URL('../../lite/package.json', import.meta.url))('playwright-core');
process.env.VITE_MOCK = '0';
const server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  const base = new URL(server.resolvedUrls.local[0]).origin;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? chromium.executablePath() });
  const page = await browser.newPage({ viewport: { width: 390, height: 600 } });
  await page.addInitScript(() => localStorage.setItem('moa.profile', 'p'));
  const errors = [], writes = [], sorts = [];
  const card = (id, title) => ({ id, title, provider: { id: 'fixture', name: 'Fixture', kind: 'extension' }, type: 'series' });
  const savedCard = { ...card('saved', 'Saved editions'), resumeMediaId: 'watched', watchlistMediaId: 'saved', unseenEpisodeCount: 2 };
  const others = Array.from({ length: 24 }, (_, i) => card('m' + i, 'Other ' + i));
  let saved = true, readFailures = Infinity, writeFailures = 3, grouped = true;
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== base) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const send = (json, status = 200) => route.fulfill({ status, json });
    if (url.pathname === '/api/watchlist') {
      const sort = url.searchParams.get('sort');
      sorts.push(sort);
      return send(!saved ? others : sort === 'updated' ? [...others.slice(0, 12), savedCard, ...others.slice(12)] : [savedCard, ...others]);
    }
    if (url.pathname.startsWith('/api/watchlist/')) {
      assert.equal(url.pathname, '/api/watchlist/watched/group');
      assert.equal(url.searchParams.get('savedEdition'), 'saved');
      if (req.method() === 'GET') {
        if (readFailures-- > 0) return send({ error: 'try-again' }, 503);
        return send({ grouped, inWatchlist: grouped && saved });
      }
      writes.push(req.method());
      if (writeFailures-- > 0) return send({ error: 'try-again' }, 503);
      if (!grouped) return send({ error: 'watchlist-group-changed' }, 409);
      saved = req.method() === 'PUT';
      return route.fulfill({ status: 204 });
    }
    if (url.pathname === '/api/media/watched') return send({ ...card('watched', 'Watched edition'), seasons: [], inWatchlist: false, playTarget: null });
    if (url.pathname.endsWith('/group')) return send({ members: [card('watched', 'Watched edition')] });
    if (url.pathname.endsWith('/franchise')) return send({ seasons: [], complete: true });
    if (url.pathname === '/api/profiles') return send([{ id: 'p', name: 'Fixture' }]);
    if (url.pathname === '/api/me') return send({ role: 'admin' });
    if (url.pathname === '/api/sources') return send([]);
    if (url.pathname === '/api/settings') return send({ groupHistory: true });
    return send({});
  });
  await page.goto(base + '/my-list');
  const link = page.getByRole('link', { name: 'Saved editions' });
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), '/title/watched?savedEdition=saved');
  await page.getByRole('combobox', { name: '내 목록 정렬' }).click();
  await page.getByRole('option', { name: '회차 업데이트순' }).click();
  await page.waitForURL('**/my-list?sort=updated');
  await page.locator('.grid > a:nth-child(13)').filter({ hasText: '안 본 회차 2개' }).waitFor();
  await link.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => window.scrollY);
  assert(before > 0);
  await link.click();
  const button = page.getByRole('button', { name: /^내 목록/ });
  await page.getByText('내 목록 상태를 확인하지 못했어요.').waitFor({ timeout: 10000 }).catch(async error => { console.error(await page.locator('body').innerText(), page.url()); throw error; });
  assert.deepEqual(writes, []);
  readFailures = 0;
  await button.click();
  await page.getByRole('button', { name: '내 목록에 있음' }).waitFor();
  await button.click();
  await page.getByText('내 목록에서 빼지 못했어요.').waitFor();
  assert.deepEqual(writes, ['DELETE', 'DELETE', 'DELETE']);
  assert.equal(await button.getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: '이전 화면' }).click();
  await page.waitForURL('**/my-list?sort=updated');
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-remote-id') === 'saved');
  assert(Math.abs(await page.evaluate(() => window.scrollY) - before) < 6);
  assert.deepEqual([...new Set(sorts)], ['saved', 'updated']);
  await link.click();
  await page.getByRole('button', { name: '내 목록에 있음' }).waitFor();
  await button.click();
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(el => el.textContent === '내 목록' && el.getAttribute('aria-pressed') === 'false' && el.getAttribute('aria-disabled') !== 'true'));
  await page.getByRole('button', { name: '이전 화면' }).click();
  await link.waitFor({ state: 'detached' });
  assert.equal(saved, false);
  assert.deepEqual(writes, ['DELETE', 'DELETE', 'DELETE', 'DELETE']);
  saved = true;
  await page.goto(base + '/title/watched?savedEdition=saved');
  await page.getByRole('button', { name: '내 목록에 있음' }).waitFor();
  grouped = false;
  await button.click();
  await page.getByText('작품 묶음이 바뀌어 내 목록을 바꾸지 못했어요.').waitFor();
  assert.equal(saved, true);
  assert.equal(writes.length, 5, 'a split group must not retry as a single-title deletion');
  const settings = { autoplayNext: true, autoplayDelay: 5, preferredQuality: 'auto', groupHistory: true };
  const patches = [];
  let rejectQuality = true;
  await page.route('**/api/settings', async route => {
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON();
      patches.push(patch);
      if (patch.preferredQuality && rejectQuality) {
        rejectQuality = false;
        return route.fulfill({ status: 503, json: { error: 'try-again' } });
      }
      Object.assign(settings, patch);
    }
    return route.fulfill({ json: settings });
  });
  await page.goto(base + '/settings#playback');
  await page.getByRole('combobox', { name: 'preferredQuality' }).click();
  await page.getByRole('option', { name: '720p' }).click();
  const retry = page.getByRole('alert').getByRole('button', { name: '다시 시도' });
  await retry.waitFor();
  await page.getByRole('switch', { name: '다음 화 자동 재생' }).click();
  await retry.click();
  await retry.waitFor({ state: 'detached' });
  assert.deepEqual(patches, [{preferredQuality:'720'},{autoplayNext:false},{preferredQuality:'720'}]);
  await page.goto(base + '/settings#tabs');
  const movie = page.getByRole('button', { name: '영화 순서 변경' });
  await movie.focus();
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/settings') && response.request().method() === 'PATCH'),
    movie.press('ArrowDown'),
  ]);
  await page.waitForFunction(() => document.querySelectorAll('.tab-item')[2]?.getAttribute('data-id') === 'movies');
  await page.waitForFunction(() => !document.querySelector('.tab-drag:disabled'));
  await page.locator('.tab-list').evaluate(async list => { await Promise.allSettled(list.getAnimations({subtree:true}).map(animation => animation.finished)); });
  // Playwright waits for the handle to stop moving and receive pointer events.
  await movie.hover();
  await page.mouse.down();
  await page.locator('[data-id="movies"].is-dragging').waitFor();
  const target = await page.getByRole('button', {name:'애니 순서 변경'}).boundingBox();
  await page.mouse.move(target.x + target.width / 2, target.y + 4, { steps: 5 });
  await page.waitForFunction(() => document.querySelectorAll('.tab-item')[1]?.getAttribute('data-id') === 'movies');
  await page.mouse.up();
  await movie.waitFor();
  await page.waitForFunction(() => !document.querySelector('.tab-drag:disabled'));
  assert.equal(settings.navigation[0].id, 'home');
  assert.equal(settings.navigation[1].id, 'movies');
  console.log('PASS field-specific settings retry and fixed home tab with keyboard and held-pointer reordering');
  assert.deepEqual(errors, []);
  console.log('PASS watchlist sort, return focus and scroll, confirmed saves, transient retry and stale groups');
} finally {
  await browser?.close();
  await server.close();
}
