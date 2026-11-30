import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createLiteApplication } from '../server/app.js';
import { authDatabase } from '../server/auth.js';
import { MemoryDocuments } from '../server/documents.js';

test('two Lite instances preserve old tokens, isolate device IDs and limit activity writes and revocation lag', async t => {
  class Store extends MemoryDocuments {
    writes = 0;
    override async compareSet(key: string, revision: number, value: any, ttl?: number) {
      if (key === 'auth') this.writes++;
      return super.compareSet(key, revision, value, ttl);
    }
  }
  const day = 86400000, start = Date.now(), store = new Store();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const db = await authDatabase();
  // Previous releases have these five positional session columns and no device table or duration policy.
  db.exec('DROP TABLE session_devices; ALTER TABLE accounts DROP COLUMN session_days;');
  const tokens = ['a', 'a', 'b'].map(id => {
    db.prepare('INSERT OR IGNORE INTO accounts(id,username,salt,hash,role,created_at) VALUES(?,?,?,?,?,?)').run(id, id, 'test', 'test', 'member', start);
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), id, start + 7 * day, start, 1);
    return token;
  });
  await store.compareSet('auth', 0, Buffer.from(db.export()).toString('base64'));
  db.close();
  const instance = async () => {
    let app: ReturnType<typeof createLiteApplication>;
    const server = createServer((req, res) => app.handle(req, res));
    await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
    const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    app = createLiteApplication({ origin, store, secret: 'synthetic-session-test-secret-0123456789', setupCode: 'LITE-AUTH-SESS-IONS' });
    t.after(async () => { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); });
    return (idx: number, path: string, method = 'GET', body = {}) => fetch(origin + path, { method,
      headers: { Origin: origin, Cookie: 'moa_session=' + tokens[idx], 'User-Agent': 'Firefox/131', 'Content-Type': 'application/json', 'X-Moa-Request': '1' },
      body: method === 'GET' ? undefined : JSON.stringify(body) });
  };
  const a = await instance(), b = await instance(), me = '/api/me', devices = '/__moa/api/sessions', policy = '/__moa/api/session-settings';
  assert.equal((await a(0, me)).status, 200);
  assert.equal((await b(1, me)).status, 200);
  const list = await (await a(0, devices)).json(), foreign = await (await b(2, devices)).json();
  assert.equal(list.length, 2); assert.equal(foreign.length, 1);
  assert.equal((await a(0, devices + '/' + foreign[0].id, 'DELETE')).status, 404);
  const other = list.find((d: {current:boolean}) => !d.current);
  const seeded = store.writes;
  for (let i = 0; i < 3; i++) {
    assert.equal((await a(0, devices)).status, 200);
    assert.equal((await a(0, policy)).status, 200);
    assert.equal((await b(1, me)).status, 200);
  }
  assert.equal(store.writes, seeded, 'fresh observations and list reads do not rewrite Redis');
  t.mock.timers.tick(3600000);
  assert.equal((await a(0, me)).status, 200);
  assert.equal(store.writes, seeded + 1);
  assert.equal((await b(1, me)).status, 200);
  assert.equal((await b(1, me)).status, 200);
  assert.equal((await a(0, devices + '/' + other.id, 'DELETE')).status, 204);
  assert.equal((await a(1, me)).status, 401);
  t.mock.timers.tick(29999); assert.equal((await b(1, me)).status, 200);
  t.mock.timers.tick(1); assert.equal((await b(1, me)).status, 401);
  const result = await a(0, policy, 'PATCH', {days:1});
  assert.equal(result.status, 200); assert.match(result.headers.get('set-cookie')!, /Max-Age=86400/);
  t.mock.timers.tick(day / 2);
  const renew = await b(0, me);
  assert.equal(renew.status, 200); assert.match(renew.headers.get('set-cookie')!, /Max-Age=86400/);
  assert.equal((await (await b(2, policy)).json()).days, 365);
  const current = (await (await a(0, devices)).json())[0];
  const logout = await a(0, devices + '/' + current.id, 'DELETE');
  assert.equal(logout.headers.get('x-moa-session-ended'), '1'); assert.equal((await a(0, me)).status, 401);
});
