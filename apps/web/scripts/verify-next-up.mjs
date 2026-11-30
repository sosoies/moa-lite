// Actual player, synthetic 24-minute video and isolated API responses.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
const { chromium } = createRequire(new URL('../../lite/package.json', import.meta.url))('playwright-core');
async function syntheticVideo() {
  const directory = await mkdtemp(join(tmpdir(), 'moa-next-up-'));
  const file = join(directory, 'fixture.webm');
  try {
    execFileSync(process.env.MOA_FFMPEG || 'ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=navy:s=96x54:r=2:d=1440',
      '-an', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-g', '4', file
    ]);
    return await readFile(file);
  } finally { await rm(file, { force: true }); await rmdir(directory); }
}
const fixture = process.env.MOA_TEST_VIDEO;
const bytes = fixture ? await readFile(fixture) : await syntheticVideo();
const mime = !fixture || fixture.endsWith('.webm') ? 'video/webm' : 'video/mp4';
const mediaUrl = mime === 'video/webm' ? '/fixture/video.webm' : '/fixture/video.mp4';
process.env.VITE_MOCK = '0';
const web = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', plugins: [{ name: 'isolated-api', configureServer(server) { server.middlewares.use('/api', (_req, res) => { res.statusCode = 503; res.end(); }); } }], server: { host: '127.0.0.1', port: 0, open: false, hmr: false } });
await web.listen();
const base = web.resolvedUrls.local[0].replace(/\/$/, '');
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(), args: ['--autoplay-policy=no-user-gesture-required'] });
  const scenarioFilter = process.env.MOA_NEXT_SCENARIO && new RegExp(process.env.MOA_NEXT_SCENARIO);
  const ending = { source: 'aniskip', creditsStart: 1320, creditsEnd: 1440 };
  for (const scenario of [
    { name: 'compact speed, quality and short landscape sheet controls', compact: true, width: 320 },
    { name: 'open settings pause the offer and closing resumes the timer', panel: true, lead: 90 },
    { name: 'unmarked anime does not skip at 22 minutes', at: 1321 },
    { name: 'intro-only markers do not authorize early transition', at: 1321, markers: { source: 'aniskip', introStart: 0, introEnd: 90 } },
    { name: 'unmarked history resume stays on its episode', resume: 1351 },
    { name: 'known ending from saved history advances once immediately', resume: 1351, markers: ending, immediate: true, delay: 10 },
    { name: 'configured 90-second lead counts down', at: 1351, lead: 90, auto: true },
    { name: 'untouched card automatically advances after the configured five seconds', at: 1351, lead: 90, delay: 5, auto: true },
    { name: 'configured lead resume counts down instead of jumping immediately', resume: 1351, lead: 90, auto: true },
    { name: 'a countdown crossing EOF is not restarted', at: 1439.1, lead: 1, auto: true, crossesEnd: true },
    { name: 'TheIntroDB series ending triggers the existing next episode offer', mediaType:'series', at:1321, remoteMarkers:{...ending,source:'theintrodb'}, auto:true, general:true },
    { name: 'TheIntroDB movie lookup stays disabled by the profile', mediaType:'movie', at:1321, general:false },
    { name: 'AniSkip ending keeps early autoplay', at: 1321, markers: ending, auto: true },
    { name: 'AniSkip timing overrides an unmarked lead setting', at: 1321, lead: 30, markers: ending, auto: true },
    { name: 'PC mouse cancellation hides after three idle seconds and resets on activity', at: 1351, lead: 90, cancel: 'mouse', repeat: true, width: 1280 },
    { name: 'PC mouse cancellation persists through AniSkip reentry', at: 1321, markers: ending, cancel: 'mouse', width: 1280 },
    { name: 'mobile tap cancellation hides after three idle seconds and resets on activity', at: 1351, lead: 90, cancel: 'touch', repeat: true },
    { name: 'mobile card body tap cancels before hiding', at: 1351, lead: 90, cancel: 'card' },
    { name: 'TV direction cancellation hides after three idle seconds and resets on activity', at: 1400, lead: 90, cancel: 'remoteLeft', repeat: true, width: 1280 },
    { name: 'TV card focus preserves cancelled card and leaving starts three idle seconds', at: 1351, lead: 90, cancel: 'remoteFocus', delay: 20, width: 1280 },
    { name: 'TV Left cancels while seeking and hides after inactivity', at: 1370, lead: 90, cancel: 'remoteLeft', width: 1280 },
    { name: 'TV volume range direction cancels autoplay without stealing volume input', at: 1351, lead: 90, cancel: 'remoteVolume', width: 1280 },
    { name: 'PC click cancels before hiding', at: 1351, lead: 90, cancel: 'click', width: 1280 },
    { name: 'PC arrow cancels before hiding', at: 1351, lead: 90, cancel: 'arrow', width: 1280 },
    { name: 'PC Escape immediately dismisses the card', at: 1351, lead: 90, cancel: 'escape', width: 1280 },
    { name: 'PC Escape on the volume range immediately dismisses the card', at: 1351, lead: 90, cancel: 'volumeEscape', width: 1280 },
    { name: 'mobile cancellation at EOF still hides without advancing', at: 1439.6, cancel: 'touch', atEnd: true },
    { name: 'TV Back dismisses the card without leaving playback', at: 1351, lead: 90, cancel: 'remoteBack', width: 1280 },
    { name: 'PC focused next button still activates on Enter', at: 1351, lead: 90, action: 'next', keyboard: true, width: 1280 },
    { name: 'PC mouse can select next after cancelling the countdown', at: 1351, lead: 90, action: 'next', mouseCancel: true, width: 1280 },
    { name: 'cancelled card timer cannot hide the next session card', at: 1351, lead: 90, action: 'next', mouseCancel: true, resetTimer: true, delay: 10, width: 1280 },
    { name: 'mobile next button still activates on tap', at: 1351, lead: 90, action: 'next' },
    { name: 'mobile next button press refreshes the cancelled card timeout', at: 1351, lead: 90, action: 'next', touchHold: true },
    { name: 'mobile next button press takes priority over the autoplay deadline', at: 1351, lead: 90, action: 'next', touchDeadline: true, delay: 5 },
    { name: 'TV focused next button still activates on Enter', at: 1351, lead: 90, action: 'next', remote: true, width: 1280 },
    { name: 'PC focused continue button dismisses the card', at: 1351, lead: 90, action: 'dismiss', keyboard: true, width: 1280 },
    { name: 'keyboard Space press on continue takes priority over the autoplay deadline', at: 1351, lead: 90, action: 'dismiss', keyboardDeadline: true, delay: 5, width: 1280 },
    { name: 'PC mouse can explicitly dismiss the cancelled card', at: 1351, lead: 90, action: 'dismiss', mouseCancel: true, width: 1280 },
    { name: 'mobile continue button dismisses the card', at: 1351, lead: 90, action: 'dismiss' },
    { name: 'mobile continue button press refreshes the cancelled card timeout', at: 1351, lead: 90, action: 'dismiss', touchHold: true },
    { name: 'mobile continue button press takes priority over the autoplay deadline', at: 1351, lead: 90, action: 'dismiss', touchDeadline: true, delay: 5 },
    { name: 'TV focused continue button dismisses the card', at: 1351, lead: 90, action: 'dismiss', remote: true, width: 1280 },
    { name: 'mobile close at EOF stays closed without autoplay', at: 1439.6, action: 'dismiss', atEnd: true },
    { name: 'EOF advances while marker lookup is pending', at: 1439.6, pending: true, auto: true },
    { name: 'autoplay off remains off at EOF', at: 1351, lead: 90, disabled: true },
  ].filter(scenario => !scenarioFilter || scenarioFilter.test(scenario.name))) {
    const context = await browser.newContext({ viewport: { width: scenario.width ?? 390, height: 844 }, hasTouch: !scenario.width });
    await context.addInitScript(remote => { localStorage.setItem('moa.profile', 'test'); localStorage.setItem('moa.remoteMode', remote ? 'on' : 'off'); }, scenario.cancel?.startsWith('remote') || scenario.remote === true);
    const sessions = [], errors = [];
    let generalMarkerCalls = 0;
    let lead = scenario.lead ?? 0;
    const streams = [4320, 2160, 1440, 1080, 720, 540, 480, 360].map(height => ({ id: String(height), label: 'Fixture ' + height, height }));
    let releaseMarkers;
    const pendingMarkers = new Promise(resolve => { releaseMarkers = resolve; });
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== base) return route.abort();
      if (url.pathname === mediaUrl) {
        const range = request.headers().range?.match(/^bytes=(\d+)-(\d*)$/);
        const start = Number(range?.[1] || 0), end = Math.min(bytes.length - 1, range?.[2] ? Number(range[2]) : bytes.length - 1);
        return route.fulfill({ status: range ? 206 : 200, contentType: mime, body: bytes.subarray(start, end + 1), headers: { 'accept-ranges': 'bytes', ...(range ? { 'content-range': `bytes ${start}-${end}/${bytes.length}` } : {}) } });
      }
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const json = value => route.fulfill({ json: value });
      if (url.pathname === '/api/playback' && request.method() === 'POST') {
        const body = request.postDataJSON(); sessions.push(body.episodeId);
        const nextEpisode = body.episodeId === 'ep' ? 'ep2' : scenario.resetTimer && body.episodeId === 'ep2' ? 'ep3' : null;
        return json({ sessionId: `session-${sessions.length}`, episodeId: body.episodeId, episodeLabel: body.episodeId, mediaId: 'm', mediaTitle: 'Next-up fixture', mediaType: scenario.mediaType || 'anime', mode: 'direct', ...(scenario.compact ? { streams, streamId: body.streamId ?? streams[0].id } : {}), mime, url: mediaUrl, duration: 1440, startPosition: body.startPosition ?? (body.episodeId === 'ep' ? scenario.resume ?? 0 : 0), resumeFromHistory: Boolean(scenario.resume), subtitles: [], audioTracks: [], next: nextEpisode ? { episodeId: nextEpisode, label: nextEpisode, title: '다음 회차' } : null, markers: scenario.markers });
      }
      if (url.pathname === '/api/settings') {
        if (request.method() === 'PATCH') lead = request.postDataJSON().nextEpisodeLeadSeconds;
        return json({ generalSkipEnabled:scenario.general, autoFetchSubtitles: false, autoplayNext: !scenario.disabled, autoplayDelay: scenario.delay ?? 2, nextEpisodeLeadSeconds: lead, defaultSubtitleLang: 'ko', subtitleSize: 'medium' });
      }
      if (url.pathname === '/api/profiles') return json([{ id: 'test', name: 'Fixture' }]);
      if (url.pathname === '/api/sources') return json([]);
      if (url.pathname === '/api/admin/default-navigation') return json({ navigation: null });
      if (url.pathname === '/api/me') return json({ role: 'admin' });
      if (url.pathname === '/api/translation/config') return json({ configured: false });
      if (url.pathname === '/api/media/m') return json({ id: 'm', title: 'Next-up fixture', type: 'anime', seasons: [] });
      if (url.pathname === '/api/media') return json({ items: [], total: 0 });
      if (url.pathname.endsWith('/markers')) { if(scenario.general !== undefined) generalMarkerCalls++; if(scenario.remoteMarkers) return json({markers:scenario.remoteMarkers,status:'ready'}); if (scenario.pending) await pendingMarkers; return json({ status: 'unavailable' }).catch(() => {}); }
      return route.fulfill({ status: 204 });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on('pageerror', error => errors.push(String(error)));
    try {
      await page.goto(`${base}/watch/ep${scenario.resume ? '' : '?t=0'}`);
      await page.waitForFunction(() => { const video = document.querySelector('.player-video'); return video?.readyState >= 2 && !video.paused; });
      if (scenario.compact) {
        await page.evaluate(() => document.documentElement.style.fontSize = '22px');
        await page.getByRole('button', { name: '재생 설정', exact: true }).click();
        const speeds = page.getByRole('group', { name: '재생 속도' });
        assert.equal(await speeds.locator('button').count(), 6);
        const fit = await speeds.evaluate(row => {
          const bounds = row.getBoundingClientRect();
          return [...row.querySelectorAll('button')].every(button => {
            const box = button.getBoundingClientRect(), text = document.createRange();
            text.selectNodeContents(button);
            const label = text.getBoundingClientRect();
            return box.left >= bounds.left && box.right <= bounds.right + 1 && label.width <= box.width;
          });
        });
        assert.equal(fit, true, 'all six speed labels must fit without scrolling');
        for (const speed of [0.5, 0.75, 1, 1.25, 1.5, 2]) {
          await speeds.getByRole('button', { name: speed + 'x', exact: true }).click();
          assert.equal(await page.locator('video').evaluate(video => video.playbackRate), speed);
        }
        const quality = page.getByRole('group', { name: '화질', exact: true });
        assert(await quality.evaluate(row => row.scrollWidth > row.clientWidth));
        for (const stream of [...streams].reverse()) {
          const option = quality.getByRole('button', { name: stream.height + 'p', exact: true });
          await option.scrollIntoViewIfNeeded();
          if (stream === streams.at(-1)) assert(await quality.evaluate(row => row.scrollLeft > 0));
          await option.click();
          await page.waitForFunction(() => !document.querySelector('.panel-settings') && document.querySelector('video')?.readyState >= 2);
          // Keep the controls visible while checking the selected quality on the newly loaded stream.
          await page.locator('.player-video').evaluate(video => video.pause());
          await page.locator('.player.is-chrome').waitFor();
          await page.getByRole('button', { name: '재생 설정', exact: true }).click();
          await quality.locator('button[aria-pressed="true"]').filter({ hasText: stream.height + 'p' }).waitFor();
        }
        await page.goto(base + '/settings#playback');
        const seconds = page.getByRole('spinbutton', { name: '다음 화 안내 시점 (초)' });
        const save = seconds.locator('..').getByRole('button', { name: '저장', exact: true });
        assert.equal(await seconds.inputValue(), '0');
        await seconds.fill('601');
        await save.click();
        assert.equal(await seconds.evaluate(input => input.validity.rangeOverflow), true);
        assert.equal(lead, 0);
        await seconds.fill('90');
        await save.click();
        await page.waitForFunction(() => {
          const input = document.querySelector('input[aria-label="다음 화 안내 시점 (초)"]');
          return input && !input.disabled && input.form.querySelector('button').disabled;
        });
        assert.equal(lead, 90);
        await page.reload();
        assert.equal(await seconds.inputValue(), '90');
        await page.setViewportSize({ width: 667, height: 240 });
        await page.goto(base + '/settings/tabs');
        await page.getByRole('button', { name: '탭 추가' }).click();
        const sheet = page.getByRole('dialog', { name: '새 탭' });
        assert.equal(await sheet.evaluate(el => getComputedStyle(el).overflowY), 'auto');
        const name = sheet.getByRole('textbox');
        await name.fill('작은 화면');
        const button = sheet.getByRole('button', { name: '추가', exact: true });
        await button.scrollIntoViewIfNeeded();
        const box = await button.boundingBox();
        assert(box && box.y >= 0 && box.y + box.height <= 240, 'sheet footer must be on screen');
        await button.click();
        await sheet.waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
        console.log('PASS: ' + scenario.name);
        continue;
      }
      if (scenario.panel) {
        await page.getByRole('button', { name: '재생 설정', exact: true }).click();
        await page.locator('video').evaluate(v => { v.currentTime = 1351; });
        await page.locator('.next-card').waitFor();
        assert.equal(await page.locator('.next-countdown').count(), 0);
        await page.locator('.panel-settings').getByRole('button', { name: '닫기', exact: true }).click();
        await page.locator('.next-countdown').waitFor();
        await page.waitForURL('**/watch/ep2');
        assert.deepEqual(errors, []);
        console.log('PASS: ' + scenario.name);
        continue;
      }
      if (scenario.cancel === 'volumeEscape') {
        for (let move = 0; move < 25 && !(await page.locator('.volume input:focus').count()); move++) await page.keyboard.press('Tab');
        assert.equal(await page.locator('.volume input:focus').count(), 1, 'actual Tab navigation must reach volume');
      }
      if (scenario.cancel === 'remoteVolume') {
        await page.locator('.center-play:focus').waitFor({ state: 'attached' });
        for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowDown', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight']) {
          await page.keyboard.press(key);
          await page.waitForTimeout(100);
          if (await page.locator('.volume input:focus').count()) break;
        }
        assert.equal(await page.locator('.volume input:focus').count(), 1, 'real remote navigation must reach volume before the card appears');
      }
      if (scenario.at) await page.locator('.player-video').evaluate((video, at) => { video.currentTime = at; }, scenario.at);
      if (scenario.immediate) {
        await page.waitForURL('**/watch/ep2', { timeout: 4000 });
        await page.waitForFunction(() => document.querySelector('.player-title')?.textContent.includes('ep2'));
        assert.deepEqual(sessions, ['ep', 'ep2']);
      } else if (scenario.auto) {
        if (!scenario.pending) {
          await page.locator('.next-countdown').waitFor();
          if (!scenario.crossesEnd) await page.locator('.next-card').getByRole('button', { name: (scenario.markers || scenario.remoteMarkers)?.creditsStart !== undefined ? '엔딩 보기' : '계속 보기', exact: true }).waitFor();
          assert.deepEqual(sessions, ['ep'], 'countdown must precede transition');
          if (scenario.delay === 5) { await page.waitForTimeout(3500); assert.deepEqual(sessions, ['ep'], 'configured five-second delay must be honored'); }
        }
        await page.waitForURL('**/watch/ep2', scenario.crossesEnd ? { timeout: 2600 } : {});
      } else if (scenario.action) {
        await page.locator('.next-countdown').waitFor();
        if (scenario.mouseCancel || scenario.touchHold) {
          if (scenario.touchHold) await page.touchscreen.tap(180, 220);
          else await page.mouse.move(200, 200);
          await page.locator('.next-countdown').waitFor({ state: 'detached' });
          await page.waitForTimeout(1800);
          assert.equal(await page.locator('.next-card').count(), 1, 'the cancelled card must remain available');
          assert.deepEqual(sessions, ['ep']);
        }
        const button = scenario.action === 'next' ? page.locator('.next-play') : page.locator('.next-card').getByRole('button', { name: scenario.atEnd ? '닫기' : '계속 보기', exact: true });
        if (scenario.keyboardDeadline) {
          for (let move = 0; move < 25 && !(await button.evaluate(element => element === document.activeElement)); move++) await page.keyboard.press('Tab');
          assert.equal(await button.evaluate(element => element.matches(':focus-visible')), true, 'actual Tab navigation must reach continue');
          await page.waitForFunction(() => document.querySelector('.next-play')?.textContent.includes('1초'));
          await page.keyboard.down('Space');
          await page.waitForTimeout(1400);
          assert.deepEqual(sessions, ['ep'], 'a held Space must prevent autoplay before its click on release');
          assert.equal(await page.locator('.next-card').isVisible(), true);
          assert.equal(await page.locator('.next-countdown').count(), 0);
          await page.keyboard.up('Space');
        }
        else if (scenario.touchHold || scenario.touchDeadline) {
          if (scenario.touchDeadline) await page.waitForFunction(() => document.querySelector('.next-play')?.textContent.includes('1초'));
          const bounds = await button.boundingBox();
          assert.ok(bounds);
          const cdp = await context.newCDPSession(page);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2, id: 1 }] });
          await page.waitForTimeout(scenario.touchDeadline ? 1400 : 2000);
          assert.equal(await page.locator('.next-card').isVisible(), true, 'button pointerdown must refresh idle time before its click');
          assert.deepEqual(sessions, ['ep'], 'autoplay must not take priority over an ongoing button press');
          assert.equal(await page.locator('.next-countdown').count(), 0);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await cdp.detach();
        }
        else if (scenario.remote || scenario.keyboard) { await button.focus(); await page.keyboard.press('Enter'); }
        else if (scenario.width) await button.click();
        else await button.tap();
        if (scenario.action === 'next') {
          await page.waitForURL('**/watch/ep2');
          if (scenario.resetTimer) {
            await page.waitForFunction(() => { const video = document.querySelector('.player-video'); return document.querySelector('.player-title')?.textContent.includes('ep2') && video?.readyState >= 2 && !video.paused; });
            await page.locator('.player-video').evaluate(video => { video.currentTime = 1351; });
            await page.locator('.next-countdown').waitFor();
            await page.waitForTimeout(5500);
            assert.deepEqual(sessions, ['ep', 'ep2']);
            assert.equal(await page.locator('.next-countdown').count(), 1, 'old hide timer must not affect the new session');
            await page.waitForURL('**/watch/ep3');
          }
        }
        else {
          await page.waitForTimeout(2400);
          assert.deepEqual(sessions, ['ep']);
          assert.equal(await page.locator('.next-card').count(), 0);
          assert.equal(await page.locator('.player-video').evaluate(video => video.paused), Boolean(scenario.atEnd), 'dismissing must leave an unfinished video running');
        }
      } else if (scenario.cancel) {
        await page.locator('.next-countdown').waitFor();
        const interact = async (repeat = false) => {
          if (scenario.cancel === 'mouse') await page.mouse.move(repeat ? 220 : 200, 200);
          else if (scenario.cancel === 'touch') await page.touchscreen.tap(180, 220);
          else if (scenario.cancel === 'card') await page.locator('.next-card b').tap();
          else if (scenario.cancel === 'click') await page.locator('.next-card b').click();
          else if (scenario.cancel === 'escape' || scenario.cancel === 'volumeEscape') await page.keyboard.press('Escape');
          else if (scenario.cancel === 'remoteBack') await page.keyboard.press('Backspace');
          else if (scenario.cancel === 'remoteLeft') await page.keyboard.press('ArrowLeft');
          else if (scenario.cancel === 'remoteVolume') {
            const before = await page.locator('.player-video').evaluate(video => ({ volume: video.volume, time: video.currentTime }));
            await page.keyboard.press('ArrowLeft');
            const after = await page.locator('.player-video').evaluate(video => ({ volume: video.volume, time: video.currentTime }));
            assert.ok(after.volume < before.volume, 'volume range must retain its native adjustment');
            assert.ok(Math.abs(after.time - before.time) < 1, 'volume input must not also seek the video');
          }
          else if (scenario.cancel === 'remoteFocus') await page.keyboard.press('ArrowDown');
          else await page.keyboard.press('ArrowUp');
        };
        if (scenario.cancel === 'remoteFocus') {
          // Enter the card using the real remote path from hidden controls.
          await page.waitForFunction(() => document.querySelector('.player.is-idle'));
        }
        await interact();
        await page.locator('.next-countdown').waitFor({ state: 'detached', timeout: 750 });
        if (['remoteBack', 'escape', 'volumeEscape'].includes(scenario.cancel)) {
          await page.locator('.next-card').waitFor({ state: 'detached', timeout: 750 });
        } else if (scenario.cancel === 'remoteFocus') {
          for (let move = 0; move < 3 && !(await page.locator('.next-card button:focus').count()); move++) {
            await page.keyboard.press('ArrowDown');
            await page.waitForTimeout(150);
          }
          await page.waitForFunction(() => document.activeElement?.closest('.next-card'));
          await page.waitForTimeout(6500);
          assert.equal(await page.locator('.next-card').isVisible(), true, 'card must survive both three-second idle and six-second chrome timers while choosing a button');
          assert.equal(await page.locator('.next-card button:focus').count(), 1, 'remote focus must not be blurred by idle chrome');
          assert.deepEqual(sessions, ['ep']);
          // Move out using the remote, rather than forcing a DOM blur.
          for (let move = 0; move < 3 && (await page.locator('.next-card button:focus').count()); move++) {
            await page.keyboard.press('ArrowDown');
            await page.waitForTimeout(150);
          }
          await page.waitForFunction(() => !document.activeElement?.closest('.next-card'));
          const leftAt = Date.now();
          await page.waitForTimeout(1800);
          assert.equal(await page.locator('.next-card').isVisible(), true, 'focus leaving grants a fresh idle period');
          await page.locator('.next-card').waitFor({ state: 'detached', timeout: 2500 });
          assert.ok(Date.now() - leftAt >= 2700, 'focus leaving must not shorten the three-second timeout');
        } else {
          let lastInteraction = Date.now();
          await page.waitForTimeout(1800);
          assert.equal(await page.locator('.next-card').isVisible(), true, 'cancelling must leave the card available for three seconds');
          assert.equal(await page.locator('.next-countdown').count(), 0);
          assert.deepEqual(sessions, ['ep']);
          if (scenario.repeat) {
            await interact(true);
            lastInteraction = Date.now();
            await page.waitForTimeout(1800);
            assert.equal(await page.locator('.next-card').isVisible(), true, 'new input restarts the idle timeout without restarting autoplay');
            assert.equal(await page.locator('.next-countdown').count(), 0);
          }
          await page.locator('.next-card').waitFor({ state: 'detached', timeout: 2500 });
          assert.ok(Date.now() - lastInteraction >= 2700, 'three-second idle timeout must not fire early');
        }
        assert.deepEqual(sessions, ['ep']);
        assert.equal(await page.locator('.next-countdown').count(), 0);
        if (!scenario.atEnd) {
          assert.equal(await page.locator('.player-video').evaluate(video => video.paused), false, 'cancelling must leave playback running');
          await page.locator('.player-video').evaluate((video, at) => { video.currentTime = at - 30; }, scenario.at);
          await page.waitForTimeout(300);
          await page.locator('.player-video').evaluate((video, at) => { video.currentTime = at; }, scenario.at);
          await page.waitForTimeout(2400);
          assert.equal(await page.locator('.next-card').count(), 0, 'hidden card must not return on seeking into the same ending');
          assert.deepEqual(sessions, ['ep'], 'seek reentry must not resume cancelled autoplay');
          await page.locator('.player-video').evaluate(video => { video.currentTime = video.duration - .3; });
        }
        await page.locator('.player-end').getByRole('button', { name: '다음 화 재생', exact: true }).waitFor();
        await page.waitForTimeout(2400);
        assert.deepEqual(sessions, ['ep'], 'a cancelled transition must not restart at EOF');
        assert.equal(await page.locator('.next-card').count(), 0);
      } else {
        await page.waitForTimeout(2400);
        assert.deepEqual(sessions, ['ep']);
        assert.equal(await page.locator('.next-countdown').count(), 0);
        if (!scenario.disabled) assert.equal(await page.locator('.next-card').count(), 0);
        await page.locator('.player-video').evaluate(video => { video.currentTime = video.duration - .3; void video.play(); });
        if (scenario.disabled) {
          await page.locator('.player-end').getByRole('button', { name: '다음 화 재생', exact: true }).waitFor();
          await page.waitForTimeout(2400);
          assert.deepEqual(sessions, ['ep']);
        } else await page.waitForURL('**/watch/ep2');
      }
      assert.deepEqual(errors, []);
      if (scenario.general !== undefined) assert.equal(generalMarkerCalls > 0,scenario.general);
      console.log(`PASS: ${scenario.name}`);
    } catch (error) {
      console.error('FAILED:', scenario.name, { url: page.url(), sessions, state: await page.evaluate(() => {
        const video = document.querySelector('.player-video');
        return { title: document.querySelector('.player-title')?.textContent, time: video?.currentTime, paused: video?.paused, ended: video?.ended, card: document.querySelector('.next-card')?.textContent, focus: document.activeElement?.className };
      }).catch(() => null) });
      throw error;
    } finally { releaseMarkers(); await context.close(); }
  }
} finally { await browser?.close(); await web.close(); }
