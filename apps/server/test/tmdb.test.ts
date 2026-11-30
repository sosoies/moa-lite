import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreResult, searchTerms } from '../src/tmdb.js';

test('search terms drop tags, seasons and trailing numbers', () => {
  const a = searchTerms('(자막) 극장판 달빛 수호대: 별빛성편 제1장');
  assert.equal(a.movieHint, true);
  assert.equal(a.targets[0].text, '극장판 달빛 수호대: 별빛성편 제1장');
  const b = searchTerms('정원사의 일기 3기');
  assert.deepEqual(b.targets[0], { text: '정원사의 일기', season: 3 });
  const c = searchTerms('신입 대원 3');
  assert.ok(c.targets.some(t => t.text === '신입 대원' && t.season === 3));
  const d = searchTerms('예제 해결사 Example Fix (2026)');
  assert.equal(d.year, 2026);
  assert.ok(d.targets.some(t => t.text === '예제 해결사'));
});

test('scores prefer exact titles of the expected kind', () => {
  const terms = searchTerms('보물 탐험가');
  const anime = scoreResult({ id: 1, media_type: 'tv', name: '보물 탐험가', genre_ids: [16] }, terms.targets, { type: 'anime', movieHint: false });
  const drama = scoreResult({ id: 2, media_type: 'tv', name: '보물 탐험가', genre_ids: [18] }, terms.targets, { type: 'anime', movieHint: false });
  assert.ok(anime.score >= 100);
  assert.ok(drama.score < 80);
  const other = scoreResult({ id: 3, media_type: 'tv', name: '완전히 다른 작품', genre_ids: [16] }, terms.targets, { type: 'anime', movieHint: false });
  assert.ok(other.score < 80);
  const year = scoreResult({ id: 4, media_type: 'movie', title: '보물 탐험가', release_date: '1990-01-01' }, terms.targets, { type: 'movie', movieHint: false, year: 2024 });
  assert.ok(year.score < 80);
});

test('season poster fallback is deduplicated, cached and shared by card/detail without changing the logo', async () => {
  const { Store } = await import('../src/db.js');
  const { Catalog } = await import('../src/catalog.js');
  const { Sources } = await import('../src/sources.js');
  const { Tmdb } = await import('../src/tmdb.js');
  const { mkdtemp,rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'moa-season-poster-')), db=new Store(dir),catalog=new Catalog(db);
  new Sources(db,catalog);
  db.run("INSERT INTO profiles(id,name,color,kids,created_at) VALUES('p','p','blue',0,'2026')");
  db.run("INSERT INTO source_entries(id,repository,entry,enabled) VALUES('source','fixture',?,1)",JSON.stringify({lang:'en'}));
  for(const id of ['a','b']) {
    db.run('INSERT INTO media VALUES(?,NULL,?,?,?,?)',id,'Show Season 2','anime',JSON.stringify({provider:{id:'source',name:'Source',kind:'mangayomi-js'}}),'2026');
    db.run('INSERT INTO source_media(media_id,source_id,url) VALUES(?,?,?)',id,'source','https://fixture.invalid');
    db.run("INSERT INTO tmdb_links VALUES(?,'tv',100,2,'manual',100,?)",id,Date.now());
  }
  db.run("INSERT INTO tmdb_titles VALUES('tv',100,?,?,?)",JSON.stringify({title:'작품',poster:'series.jpg',logo:'logo.png',seasons:{1:{},2:{}}}),JSON.stringify({people:[],similar:[]}),Date.now());
  const calls: string[]=[];
  const tmdb=new Tmdb(db,()=>{},{token:'fixture',fetch:async input=>{
    const url=new URL(String(input));calls.push(url.pathname);
    await new Promise(resolve=>setTimeout(resolve,10));
    return Response.json({poster_path:'/season2.jpg',episodes:[]});
  }});
  try {
    await tmdb.ensure(['a','b'],1000);await tmdb.ensure(['a','b'],1000);
    assert.deepEqual(calls,['/3/tv/100/season/2']);
    const card=catalog.card(db.get("SELECT * FROM media WHERE id='a'")!,'p');
    assert.equal(card.poster,'https://image.tmdb.org/t/p/w500/season2.jpg');
    assert.equal(card.logo,'logo.png');assert.equal(card.provider.lang,'en');assert.equal(card.baseTitle,'작품');
    assert.deepEqual(card.seasonInfo,{kind:'season',season:2,label:'시즌 2'});
    const detail=catalog.detail('a','p');assert.equal(detail.provider.lang,'en');assert.equal(detail.poster,card.poster);
    db.run("UPDATE tmdb_links SET season=NULL WHERE media_id='b'");
    db.run("UPDATE media SET title='Show' WHERE id='b'");
    assert.equal(catalog.card(db.get("SELECT * FROM media WHERE id='b'")!,'p').seasonInfo?.label,'시즌 1');
  } finally {tmdb.close();db.close();await rm(dir,{recursive:true,force:true});}
});

test('shared title requests cannot overwrite catalog data after credential rotation or shutdown', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { Store } = await import('../src/db.js');
  const { Tmdb } = await import('../src/tmdb.js');
  const db = new Store('.', new DatabaseSync(':memory:'));
  const pending: { token: string | null; signal: AbortSignal; reply: (title: string) => void }[] = [];
  const tmdb = new Tmdb(db, () => {}, { fetch: (url, init) => {
    assert.equal(new URL(String(url)).pathname, '/3/movie/42');
    return new Promise(resolve => pending.push({
      token: new Headers(init?.headers).get('authorization'),
      signal: init!.signal!,
      reply: title => resolve(Response.json({ id: 42, title })),
    }));
  } });
  t.after(() => { tmdb.close(); db.close(); });
  for (const id of ['first', 'second']) {
    db.run("INSERT INTO media VALUES(?,NULL,?,'movie','{}','2026')", id, id);
    db.run("INSERT INTO tmdb_links VALUES(?,'movie',42,NULL,'manual',100,?)", id, Date.now());
  }

  const ensure = () => tmdb.ensure(['first', 'second'], 500);
  const title = () => JSON.parse(db.get("SELECT card FROM tmdb_titles WHERE kind='movie' AND tmdb_id=42")?.card ?? '{}').title;
  tmdb.configure({ token: 'fixture-old' });
  const old = ensure();
  assert.equal(pending.length, 1);
  tmdb.configure({ token: 'fixture-new' });
  assert.equal(pending[0].signal.aborted, true);

  const fresh = ensure();
  assert.deepEqual(pending.map(request => request.token), ['Bearer fixture-old', 'Bearer fixture-new']);
  pending[1].reply('Current');
  await fresh;
  assert.equal(title(), 'Current');
  pending[0].reply('Obsolete');
  await old;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(title(), 'Current');

  db.run('DELETE FROM tmdb_titles');
  const closing = ensure();
  assert.equal(pending.length, 3);
  tmdb.close();
  assert.equal(pending[2].signal.aborted, true);
  pending[2].reply('After shutdown');
  await closing;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(title(), undefined);
  await assert.rejects(tmdb.search('Closed'), /tmdb-closed/);
});

test('an interrupted automatic relink cannot start a new match with replacement credentials', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { Store } = await import('../src/db.js');
  const { Tmdb } = await import('../src/tmdb.js');
  const db = new Store('.', new DatabaseSync(':memory:'));
  const tokens: string[] = [];
  const tmdb = new Tmdb(db, () => {}, { fetch: async (_url, init) => {
    tokens.push(new Headers(init?.headers).get('authorization')!);
    if (tokens.length === 1) await new Promise<void>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    return Response.json({ results: [] });
  } });
  t.after(() => { tmdb.close(); db.close(); });
  db.run("INSERT INTO media VALUES('fixture',NULL,'작품','movie','{}','2026')");
  tmdb.configure({ token: 'fixture-before' });
  const pending = tmdb.change('fixture', { action: 'auto' });
  tmdb.configure({ token: 'fixture-after' });
  await assert.rejects(pending, /tmdb-closed/);
  assert.deepEqual(tokens, ['Bearer fixture-before']);
  assert.equal(db.get("SELECT status FROM tmdb_links WHERE media_id='fixture'"), undefined);
});

test('later searches run after all six transports miss their deadlines', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { Store } = await import('../src/db.js');
  const { Tmdb } = await import('../src/tmdb.js');
  const db = new Store('.', new DatabaseSync(':memory:'));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) });
  const calls: string[] = [];
  const tmdb = new Tmdb(db, () => {}, { token: 'fixture', fetch: async url => {
    const query = new URL(String(url)).searchParams.get('query')!;
    calls.push(query);
    return query === 'fresh' ? Response.json({ results: [] }) : new Promise<Response>(() => {});
  } });
  t.after(() => { tmdb.close(); db.close(); });
  const timeouts = Array.from({ length: 6 }, (_, index) => assert.rejects(tmdb.search(String(index)), /tmdb-timeout/));
  t.mock.timers.tick(8000);
  await Promise.all(timeouts);
  const fresh = tmdb.search('fresh');
  const result = Promise.allSettled([fresh]);
  assert.equal(calls.at(-1), 'fresh');
  assert.deepEqual(await result, [{ status: 'fulfilled', value: [] }]);
});
