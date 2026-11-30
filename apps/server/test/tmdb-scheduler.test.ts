import test from 'node:test';
import assert from 'node:assert/strict';
import { TmdbScheduler, type TmdbWork } from '../src/tmdb-scheduler.js';
const context = (priority: TmdbWork['priority'] = 'foreground'): TmdbWork => ({ priority, revision: 0 });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

test('TMDB shares identical in-flight work and separates unrelated work', async t => {
  const scheduler = new TmdbScheduler(); t.after(() => scheduler.close());
  const gate = deferred<Response>(); let calls = 0;
  const first = scheduler.request('same', context('background'), async () => { calls++; return gate.promise; });
  const second = scheduler.request('same', context(), async () => { assert.fail('duplicate transport'); });
  const separate = scheduler.request('other', context(), async () => { calls++; return Response.json({ other: true }); });
  gate.resolve(Response.json({ shared: true }));
  assert.deepEqual(await first, { shared: true });
  assert.deepEqual(await second, { shared: true });
  assert.deepEqual(await separate, { other: true });
  assert.equal(calls, 2);
});

for (const format of ['seconds', 'http-date'] as const) test(`TMDB ${format} Retry-After holds unrelated queued work behind a shared cooldown`, async t => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const scheduler = new TmdbScheduler(); t.after(() => scheduler.close());
  let attempts = 0; const events: Array<[string, number]> = [];
  const limited = scheduler.request('limited', context(), async () => {
    events.push(['limited', Date.now()]);
    return ++attempts === 1 ? new Response(null, { status: 429, headers: { 'Retry-After': format === 'seconds' ? '2' : new Date(now + 2000).toUTCString() } }) : Response.json({ ok: true });
  });
  await flush();
  const queued = scheduler.request('queued', context(), async () => { events.push(['queued', Date.now()]); return Response.json({ queued: true }); });
  t.mock.timers.tick(1999); await flush();
  assert.deepEqual(events, [['limited', now]]);
  t.mock.timers.tick(1); await flush();
  assert.deepEqual(await limited, { ok: true }); assert.deepEqual(await queued, { queued: true });
  assert.ok(events.slice(1).every(([, at]) => at >= now + 2000));
});

test('TMDB long cooldown fails within the request budget and remains shared by later callers', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) });
  const scheduler = new TmdbScheduler(); t.after(() => scheduler.close()); let calls = 0;
  await assert.rejects(scheduler.request('first', context(), async () => { calls++; return new Response(null, { status: 429, headers: { 'Retry-After': '60' } }); }), /tmdb-429/);
  await assert.rejects(scheduler.request('second', context(), async () => { calls++; return Response.json({}); }), /tmdb-429/);
  assert.equal(calls, 1);
  t.mock.timers.tick(60000); await flush();
  assert.deepEqual(await scheduler.request('third', context(), async () => { calls++; return Response.json({ recovered: true }); }), { recovered: true });
  assert.equal(calls, 2);
});

test('TMDB closes queued and active requests, aborts the transport and blocks later work', async t => {
  const scheduler = new TmdbScheduler(); t.after(() => scheduler.close());
  const signals: AbortSignal[] = [];
  const requests = Array.from({ length: 7 }, (_, i) => scheduler.request(`request-${i}`, context(), async signal => { signals.push(signal); return new Promise<Response>(() => {}); }));
  const results = Promise.allSettled(requests);
  assert.equal(signals.length, 6);
  scheduler.close();
  assert.ok(signals.every(signal => signal.aborted));
  assert.ok((await results).every(result => result.status === 'rejected' && /tmdb-closed/.test(String(result.reason))));
  await assert.rejects(scheduler.request('after-close', context(), async () => Response.json({})), /tmdb-closed/);
});

test('TMDB promotes shared queued work and gives background requests a finite opportunity', async t => {
  const scheduler = new TmdbScheduler(); t.after(() => scheduler.close());
  const gates = Array.from({ length: 6 }, () => deferred<Response>());
  const active = gates.map((gate, i) => scheduler.request(`active-${i}`, context(), () => gate.promise));
  const events: string[] = [];
  const enqueue = (key: string, priority: TmdbWork['priority']) => scheduler.request(key, context(priority), async () => { events.push(key); return Response.json({ key }); });
  const background = enqueue('background', 'background');
  const foreground = Array.from({ length: 9 }, (_, i) => enqueue(`foreground-${i}`, 'foreground'));
  const promoted = enqueue('promoted', 'background');
  const subscriber = scheduler.request('promoted', context(), async () => { assert.fail('promoted request must stay shared'); });
  for (const gate of gates) gate.resolve(Response.json({}));
  await Promise.all([...active, background, ...foreground, promoted, subscriber]);
  assert.ok(events.indexOf('background') <= 4, JSON.stringify(events));
  assert.equal(events.filter(key => key === 'promoted').length, 1);
});

test('TMDB timeout releases waiters and distinguishes a successful empty result from failures', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) });
  const scheduler = new TmdbScheduler(); t.after(() => scheduler.close());
  const hung = scheduler.request('hung', context(), async () => new Promise<Response>(() => {}));
  const rejection = assert.rejects(hung, /tmdb-timeout/);
  t.mock.timers.tick(8000); await flush(); await rejection;
  assert.deepEqual(await scheduler.request('empty', context(), async () => Response.json({ results: [] })), { results: [] });
  await assert.rejects(scheduler.request('failed', context(), async () => new Response(null, { status: 500 })), /tmdb-500/);
  assert.equal(await scheduler.request('missing', context(), async () => new Response(null, { status: 404 })), null);
});

test('TMDB foreground subscriber promotes existing queued background work', async t => {
  const scheduler = new TmdbScheduler(); t.after(() => scheduler.close());
  const gates = Array.from({ length: 6 }, () => deferred<Response>());
  const active = gates.map((gate, i) => scheduler.request(`active-${i}`, context('background'), () => gate.promise));
  const events: string[] = [];
  const ordinary = scheduler.request('ordinary', context('background'), async () => { events.push('ordinary'); return Response.json({}); });
  const promoted = scheduler.request('promoted', context('background'), async () => { events.push('promoted'); return Response.json({}); });
  const foreground = scheduler.request('promoted', context(), async () => { assert.fail('promotion must not duplicate transport'); });
  for (const gate of gates) gate.resolve(Response.json({}));
  await Promise.all([...active, ordinary, promoted, foreground]);
  assert.deepEqual(events, ['promoted', 'ordinary']);
});
