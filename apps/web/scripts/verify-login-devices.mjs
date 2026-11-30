// Exercise settings, one redirect for concurrent failures, and the generation check on late responses.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH ?? chromium.executablePath()});
  const page = await browser.newPage(), delayed = [], logins = [], writes = [];
  await page.addInitScript(() => { if (!location.pathname.startsWith('/__moa/')) localStorage.setItem('moa.profile','p'); });
  let days = 365, fail = true;
  const device = (name, current = false) => ({id:randomUUID(),name,current,lastSeen:Date.now()});
  const devices = [device('Fixture PC', true), device('Fixture TV'), device('Fixture phone')];
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin !== base) return route.abort();
    if (path === '/__moa/login') { logins.push(url.searchParams.get('next')); return route.fulfill({contentType:'text/html',body:'<p>Fixture login</p>'}); }
    if (path === '/fixture-gate') return route.fulfill({contentType:'text/html',body:'<p>Fixture</p>'});
    if (path === '/api/expire') return route.fulfill({status:401,json:{error:'login-required'}});
    if (path === '/api/delayed') { delayed.push(route); return; }
    const send = json => route.fulfill({json});
    if (path === '/__moa/api/session-settings') {
      if (req.method() === 'PATCH') { days = req.postDataJSON().days; writes.push(days); }
      return send({days});
    }
    if (path.startsWith('/__moa/api/sessions')) {
      if (req.method() === 'GET') return send(devices);
      writes.push(path);
      if (fail) { fail = false; return route.fulfill({status:503,json:{error:'storage-unavailable'}}); }
      if (path.endsWith('/sessions')) devices.splice(1);
      else devices.splice(devices.findIndex(d=>path.endsWith('/'+d.id)),1);
      return route.fulfill({status:204});
    }
    if (path === '/api/me') return send({id:'account',username:'Fixture',role:'member'});
    if (path === '/api/profiles') return send([{id:'p',name:'Fixture'}]);
    if (path === '/api/settings') return send({});
    if (path.startsWith('/api/')) return send([]);
    return route.continue();
  });
  await page.goto(base + '/settings#account');
  await page.getByText('Fixture PC · 현재 기기').waitFor();
  await page.getByRole('combobox',{name:'로그인 유지 기간'}).click();
  await page.getByRole('option',{name:'7일',exact:true}).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="로그인 유지 기간"]')?.textContent.includes('7일'));
  const other = devices[1].id;
  await page.getByText('Fixture TV',{exact:true}).locator('../..').getByRole('button').click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button',{name:'로그아웃',exact:true}).click();
  await dialog.getByRole('alert').waitFor();
  await dialog.getByRole('button',{name:'로그아웃',exact:true}).click();
  await page.getByText('Fixture TV',{exact:true}).waitFor({state:'detached'});
  await page.getByRole('button',{name:'다른 기기 모두 로그아웃'}).click();
  await dialog.getByRole('button',{name:'로그아웃',exact:true}).click();
  await page.getByText('Fixture phone',{exact:true}).waitFor({state:'detached'});
  assert.deepEqual(writes,[7,'/__moa/api/sessions/'+other,'/__moa/api/sessions/'+other,'/__moa/api/sessions']);
  const issue = () => page.evaluate(async () => { const {api}=await import('/src/lib/api.ts'); try {await api('/delayed');} catch(e){return e.name;} });
  const waitRequests = async count => {
    const deadline=Date.now()+3000;
    while (delayed.length < count && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(delayed.length,count);
  };
  const stale = issue();
  await waitRequests(1);
  await page.context().addCookies([{name:'moa_login_generation',value:randomUUID(),url:base}]);
  const expired = {status:401,json:{error:'login-required'}};
  await delayed.shift().fulfill(expired);
  assert.equal(await stale,'AbortError'); assert.deepEqual(logins,[]);
  const responses=Promise.allSettled([issue(),issue(),issue()]);
  await waitRequests(3);
  await Promise.all(delayed.splice(0).map(route=>route.fulfill(expired)));
  await responses;
  await page.getByText('Fixture login').waitFor();
  assert.deepEqual(logins,['/settings#account']);
  await page.goto(base + '/fixture-gate');
  const obsoleteSuccess = issue();
  await waitRequests(1);
  await page.evaluate(async () => {
    const {finishLoginSession} = await import('/src/lib/login-session.ts');
    void finishLoginSession(undefined, () => new Promise(resolve => { window.finishFixtureCleanup = resolve; }));
  });
  await delayed.shift().fulfill({json:{id:'previous-account'}});
  assert.equal(await obsoleteSuccess,'AbortError', 'a response during logout cannot repopulate cleared state');
  await page.evaluate(()=>window.finishFixtureCleanup());
  await page.getByText('Fixture login').waitFor();
  await page.goto(base + '/fixture-gate');
  const runtime = '/@fs/' + fileURLToPath(new URL('../../lite/client/index.ts', import.meta.url));
  await page.evaluate(async runtime => {
    const {cloud} = await import(runtime);
    const {cacheSelectedUpload, importedTrack} = await import('/src/player/subtitle-file-cache.ts');
    await import('/src/player/resume-scene.ts');
    for (const account of ['other', 'current']) {
      localStorage.setItem('moa-lite.account',account);
      localStorage.setItem('moa-lite.image-tickets.'+account,'[]');
      localStorage.setItem('moa.resumeScene:'+JSON.stringify(['p',account,'m','e']),'{}');
      await cacheSelectedUpload(importedTrack('test','vtt','file',new Blob(['WEBVTT'])));
    }
    window.addEventListener('moa:session-ended', event=>sessionStorage.setItem('ended',event.detail.accountId));
    void cloud('/expire').catch(()=>{});
  },runtime);
  await page.getByText('Fixture login').waitFor();
  assert.deepEqual(await page.evaluate(async () => ({
    ended:sessionStorage.getItem('ended'), profile:localStorage.getItem('moa.profile'),
    stills:Object.keys(localStorage).filter(k=>k.startsWith('moa.resumeScene:')).map(k=>JSON.parse(k.slice('moa.resumeScene:'.length))[1]),
    tickets:Object.keys(localStorage).filter(k=>k.startsWith('moa-lite.image-tickets.')).map(k=>k.split('.').at(-1)),
    files:(await indexedDB.databases()).map(db=>db.name).filter(n=>n?.startsWith('moa-lite.subtitle-files.'))
  })),{ended:'current',profile:null,stills:['other'],tickets:['other'],files:['moa-lite.subtitle-files.other']});
  console.log('Login settings, retention, device removal retry, stale and concurrent 401, account-scoped Lite cache cleanup passed.');
} finally { await browser?.close(); await server.close(); }
