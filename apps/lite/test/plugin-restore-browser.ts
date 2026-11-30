import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { zipSync, strToU8 } from 'fflate';
import { createLiteApplication } from '../server/app.js';
import { MemoryDocuments, type DocumentChange } from '../server/documents.js';

class Trace extends MemoryDocuments {
  writes = 0;
  reads = 0;
  override async get(key: string) {
    this.reads++;
    return super.get(key);
  }
  override async transact(changes: DocumentChange[]) {
    const ok = await super.transact(changes);
    if (ok) this.writes += changes.filter((c) => c.write).length;
    return ok;
  }
  override async compareSet(key: string, rev: number, value: any, ttl = 0) {
    const ok = await super.compareSet(key, rev, value, ttl);
    if (ok) this.writes++;
    return ok;
  }
}
const store = new Trace(),
  calls: { path: string; bytes: number }[] = [];
const dist = resolve(import.meta.dirname, '../../web/dist');
let app: ReturnType<typeof createLiteApplication>;
const mime: Record<string, string> = {
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.css': 'text/css',
  '.json': 'application/json',
  '.html': 'text/html',
  '.svg': 'image/svg+xml'
};
const server = createServer(async (req, res) => {
  const path = new URL(req.url!, 'http://localhost').pathname;
  if (path.startsWith('/api/') || path.startsWith('/__moa/')) {
    const end = res.end.bind(res);
    res.end = ((chunk: any, ...args: any[]) => {
      calls.push({ path, bytes: chunk ? Buffer.byteLength(chunk) : 0 });
      return (end as Function)(chunk, ...args);
    }) as any;
    return app.handle(req, res);
  }
  const file = resolve(dist, '.' + path);
  if (!file.startsWith(dist + '/') && file !== dist) {
    res.writeHead(404);
    res.end();
    return;
  }
  try {
    const bytes = await readFile(file);
    res.setHeader('Content-Type', mime[extname(file)] ?? 'application/octet-stream');
    res.end(bytes);
  } catch {
    res.setHeader('Content-Type', 'text/html');
    res.end(await readFile(resolve(dist, 'index.html')));
  }
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
app = createLiteApplication({
  store,
  origin,
  secret: 'local-plugin-fixture-secret-0123456789012345',
  setupCode: 'LITE-TEST-SETU-P001'
});
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? chromium.executablePath(),
  args: ['--no-sandbox']
});
async function login(page: Page, setup = false) {
  await page.goto(origin + '/__moa/' + (setup ? 'setup' : 'login'));
  await page.locator('[name=username]').fill('admin');
  await page.locator('[name=password]').fill('local-test-password');
  if (setup) {
    await page.locator('[name=code]').fill('LITE-TEST-SETU-P001');
    await page.locator('[name=confirm]').fill('local-test-password');
  }
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith('/__moa/')),
    page.locator('button.submit').click()
  ]);
}
function archive(version: string) {
  const manifest = {
    id: 'restore-fixture',
    apiVersion: 2,
    name: '복원 검증',
    description: '로컬 검증',
    version,
    placements: ['home'],
    permissions: version === '1.0.0' ? ['storage'] : ['storage', 'notifications'],
    connect: []
  };
  return {
    name: 'fixture.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(
      zipSync({
        'manifest.json': strToU8(JSON.stringify(manifest)),
        'plugin.js': strToU8(
          "document.body.textContent='실행 버전 " +
            version +
            "';window.moa.on('ready',async()=>{const v=await moa.storage.get();document.body.dataset.saved=v.name||'';const b=document.createElement('button');b.textContent='기억하기';b.onclick=async()=>{const name=document.body.dataset.saved==='프로필 데이터'?'오프라인 변경':'프로필 데이터';await moa.storage.set({name});document.body.dataset.saved=name;};document.body.append(b);});"
        )
      })
    )
  };
}
async function settings(p: Page) {
  await p.goto(origin + '/settings#plugins');
  await p.getByRole('heading', { name: '웹사이트 플러그인' }).waitFor();
}
const frame = (p: Page) => p.frameLocator('iframe[title="복원 검증"]');
async function home(p: Page, version: string) {
  await p.goto(origin);
  await frame(p)
    .getByText('실행 버전 ' + version, { exact: false })
    .waitFor();
}
async function choose(p: Page, version: string) {
  await p.getByLabel('플러그인 파일', { exact: true }).setInputFiles(archive(version));
  await p.locator('.plugin-preview').waitFor();
}
try {
  const first = await browser.newContext(),
    a = await first.newPage();
  a.setDefaultTimeout(15000);
  await login(a, true);
  await a.getByLabel('프로필 이름').fill('복원 프로필');
  await a.getByRole('button', { name: '만들기' }).click();
  await a.waitForFunction(() => Boolean(localStorage.getItem('moa.profile')));
  await settings(a);
  const installUrl = 'https://plugins.fixture.example.org/demo.moa-plugin.json';
  await first.route(installUrl, (route) =>
    route.fulfill({
      json: {
        id: 'url-fixture',
        apiVersion: 2,
        name: '주소로 가져온 도구',
        description: '',
        version: '1.0.0',
        placements: ['home'],
        permissions: [],
        connect: [],
        script: 'void 0'
      },
      headers: { 'Access-Control-Allow-Origin': '*' }
    })
  );
  await a.getByRole('textbox', { name: '플러그인 업데이트 링크' }).fill(installUrl);
  await a.getByRole('button', { name: '링크 불러오기' }).click();
  await a.locator('.plugin-preview').getByText('주소로 가져온 도구 · 1.0.0').waitFor();
  await a.locator('.plugin-preview').getByRole('button', { name: '취소' }).click();
  await first.unroute(installUrl);
  const before = calls.length;
  await choose(a, '1.0.0');
  assert(!calls.slice(before).some((v) => v.path.includes('/plugins/')));
  await a.locator('.plugin-preview').getByRole('button', { name: '설치', exact: true }).click();
  await a.getByRole('switch', { name: '복원 검증 사용' }).waitFor();
  await home(a, '1.0.0');
  await frame(a).getByRole('button', { name: '기억하기' }).click();
  await frame(a).locator('body[data-saved="프로필 데이터"]').waitFor();
  const second = await browser.newContext(),
    b = await second.newPage();
  b.setDefaultTimeout(15000);
  await login(b);
  await b.getByRole('button', { name: '복원 프로필' }).click();
  await home(b, '1.0.0');
  await frame(b).locator('body[data-saved="프로필 데이터"]').waitFor();
  const count = () => calls.filter((v) => v.path.includes('/plugins/content/')).length;
  const downloads = count(),
    writes = store.writes,
    reads = store.reads,
    start = calls.length;
  await home(b, '1.0.0');
  await frame(b).locator('body[data-saved="프로필 데이터"]').waitFor();
  assert.equal(count(), downloads);
  assert.equal(store.writes, writes);
  console.log(
    'PASS two isolated browser contexts restore an uploaded ZIP with no install URL; repeat visit package downloads=0 storage writes=0, reads=' +
      (store.reads - reads) +
      ' API responses=' +
      calls.slice(start).filter((v) => v.path.startsWith('/api/')).length +
      ' response bytes=' +
      calls
        .slice(start)
        .filter((v) => v.path.startsWith('/api/'))
        .reduce((n, v) => n + v.bytes, 0)
  );
  // Each isolated device edits the same snapshot from the sandbox SDK. Top-level keys added,
  // changed or removed concurrently must survive edits to disjoint keys.
  const storage = (p: Page) => ({
    get: () => frame(p).locator('body').evaluate(() => (window as any).moa.storage.get()) as Promise<Record<string, unknown>>,
    set: (value: Record<string, unknown>) => frame(p).locator('body').evaluate((_, data) => (window as any).moa.storage.set(data), value),
  });
  const left = storage(a), right = storage(b);
  const [leftBefore,rightBefore] = await Promise.all([left.get(),right.get()]);
  assert.deepEqual(leftBefore, {name:'프로필 데이터'});
  assert.deepEqual(rightBefore, leftBefore);
  await left.set({...leftBefore, language:'ko', removeMe:'old'});
  assert.deepEqual(await right.set({...rightBefore, layout:'compact'}), {
    name:'프로필 데이터', language:'ko', removeMe:'old', layout:'compact',
  });
  const [leftAfter,rightAfter] = await Promise.all([left.get(),right.get()]);
  await right.set({...rightAfter, layout:'wide'});
  delete leftAfter.removeMe;
  assert.deepEqual(await left.set(leftAfter), {name:'프로필 데이터', language:'ko', layout:'wide'});
  assert.deepEqual(await right.get(), {name:'프로필 데이터', language:'ko', layout:'wide'});
  console.log('PASS two online devices merge independent SDK storage edits and deletion');
  await second.setOffline(true);
  await frame(b).getByRole('button', { name: '기억하기' }).click();
  await frame(b).locator('body[data-saved="오프라인 변경"]').waitFor();
  await second.setOffline(false);
  await b.waitForFunction(
    () => !Object.keys(localStorage).some((s) => s.startsWith('moa-lite.pending-plugin-data.'))
  );
  await home(a, '1.0.0');
  await frame(a).locator('body[data-saved="오프라인 변경"]').waitFor();
  console.log('PASS browser offline plugin changes upload after reconnect and refresh on the other device');
  const oldRevision = await a.evaluate(
    async () => (await (await fetch('/api/lite/shared')).json()).revision as number
  );
  await settings(b);
  await choose(b, '2.0.0');
  await b.getByText(/업데이트로 추가할 권한/).waitFor();
  await b.locator('.plugin-preview').getByRole('button', { name: '취소' }).click();
  await home(b, '1.0.0');
  await settings(b);
  await choose(b, '2.0.0');
  await b.locator('.plugin-preview').getByRole('button', { name: '업데이트', exact: true }).click();
  await b.getByRole('button', { name: '승인한 1.0.0 복원' }).waitFor();
  await home(b, '2.0.0');
  await settings(b);
  await b.getByRole('button', { name: '승인한 1.0.0 복원' }).click();
  await b.getByRole('button', { name: '승인한 2.0.0 복원' }).waitFor();
  await home(b, '1.0.0');
  const compatibility = await a.evaluate(async (revision) => {
    const { value } = await (await fetch('/api/lite/shared')).json();
    const legacy = {
      sources: value.sources,
      repositories: value.repositories,
      backups: value.backups,
      navigation: value.navigation
    };
    const init = { method: 'PUT', headers: { 'Content-Type': 'application/json' } };
    const stale = await fetch('/api/lite/shared', {
      ...init,
      body: JSON.stringify({ revision, value: legacy })
    });
    const latest = await (await fetch('/api/lite/shared')).json();
    const fresh = await fetch('/api/lite/shared', {
      ...init,
      body: JSON.stringify({ revision: latest.revision, value: legacy })
    });
    const restored = await (await fetch('/api/lite/shared')).json();
    return [stale.status, fresh.status, restored.value.plugins.length];
  }, oldRevision);
  assert.deepEqual(compatibility, [409, 200, 1]);
  await b.goto(origin + '/profiles');
  await b.getByRole('button', { name: '프로필 추가' }).click();
  await b.getByLabel('프로필 이름').fill('별도 프로필');
  await b.getByRole('button', { name: '만들기' }).click();
  await b.waitForURL((url) => url.pathname !== '/profiles');
  await home(b, '1.0.0');
  await frame(b).getByRole('button', { name: '기억하기' }).waitFor();
  assert.equal(await frame(b).locator('body').getAttribute('data-saved'), '');
  console.log(
    'PASS concurrent legacy-device writes preserve installed packages, and plugin data is isolated across profiles'
  );
  console.log('PASS permission changes, cancelled updates, approved rollback and retained profile data');
} catch (e) {
  for (const c of browser.contexts())
    for (const p of c.pages())
      console.error(new URL(p.url()).pathname, (await p.locator('body').innerText()).slice(-1000));
  throw e;
} finally {
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
}
