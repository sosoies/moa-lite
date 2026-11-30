import assert from 'node:assert/strict';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { SqliteDatabase } from '../sqlite.js';
import { Store } from '../../server/src/db.js';
import { Catalog } from '../../server/src/catalog.js';
import { Sources } from '../../server/src/sources.js';
import { TitleGroups } from '../../server/src/title-groups.js';
import { refreshWatchlistEdition, watchlistUpdates } from '../../server/src/watchlist-updates.js';

test('saved cards follow the latest watched edition, count complete observations, and remove only saved members for the viewer', async () => {
  const database = new SqliteDatabase(await initSqlJs()), db = new Store('.', database as any);
  try {
    const catalog = new Catalog(db);
    new Sources(db, catalog);
    const groups = new TitleGroups(catalog);
    for (const id of ['one', 'two']) db.run('INSERT INTO profiles(id,name,color,kids,created_at) VALUES(?,?,?,0,?)', id, id, 'blue', '2026');
    for (const id of ['a', 'b', 'c', 'd']) {
      const metadata = { provider: { id, name: id, kind: 'extension', lang: id === 'a' ? 'ko' : 'en' } };
      db.run('INSERT INTO source_entries(id,repository,entry,enabled) VALUES(?,?,?,1)', id, 'fixture', '{}');
      db.run('INSERT INTO media VALUES(?,NULL,?,?,?,?)', id, id === 'd' ? 'Other' : 'Grouped episodes', 'series', JSON.stringify(metadata), '2026');
      for (let n = 1; n <= 5; n++) db.run('INSERT INTO episodes VALUES(?,?,1,?,?,100,NULL)', id + n, id, n, 'E' + n);
    }
    // A manual group keeps different cuts together even if one edition later withdraws a chapter.
    groups.change('a', 'one', 'merge', 'c');
    groups.change('a', 'one', 'merge', 'b');
    for (const [profile, id, time] of [['one', 'a', '01'], ['one', 'c', '02'], ['one', 'd', '03'], ['two', 'c', '04']]) {
      db.run('INSERT INTO watchlist VALUES(?,?,?)', profile, id, time);
    }
    for (const [profile, id, time] of [['one', 'b3', '02'], ['one', 'a1', '01'], ['one', 'b1', '03'], ['two', 'a4', '04']]) {
      db.run('INSERT INTO progress VALUES(?,?,30,100,0,?)', profile, id, time);
    }
    db.run('INSERT INTO withdrawn_episodes VALUES(?)', 'b4');
    db.run('INSERT INTO source_episode_snapshots VALUES(?,?,?,?,?)', 'b', JSON.stringify(['b1', 'b2', 'b3', 'b5']), 2000, 3000, 2000);
    const read = (sort = 'saved') => watchlistUpdates(db, groups.saved('one'), 'one', sort);
    assert.deepEqual(read().map(card => card.id), ['d', 'a']);
    const [grouped] = read('updated');
    assert.equal(grouped.watchlistMediaId, 'a');
    assert.equal(grouped.resumeMediaId, 'b');
    assert.equal(grouped.unseenEpisodeCount, 1, 'a rewatch and a withdrawn chapter cannot inflate the badge');
    assert.equal(grouped.episodesUpdatedAt, 2000);
    db.run('INSERT INTO lite_catalog_marks VALUES(?,?,?)', 'b', 4000, 4000);
    assert.equal(read('updated')[0].unseenEpisodeCount, undefined, 'a newer remote snapshot suppresses the stale local count');
    assert.equal(read('updated')[0].episodesUpdatedAt, 4000);
    db.run('UPDATE source_episode_snapshots SET observed_at=4100,episode_ids=? WHERE media_id=?', '["b1","b2","b3","b5","missing"]', 'b');
    assert.equal(read('updated')[0].unseenEpisodeCount, undefined, 'a partial device copy cannot promise an exact count');
    assert.deepEqual(groups.savedMembers('one', 'b', 'a')?.sort(), ['a', 'c']);
    groups.changeSaved('one', 'b', 'a', false);
    groups.changeSaved('one', 'b', 'a', false);
    assert.deepEqual(groups.saved('one').map(card => card.id), ['d']);
    assert.deepEqual(groups.saved('two').map(card => card.id), ['c']);
    groups.changeSaved('one', 'b', 'a', true);
    groups.changeSaved('one', 'b', 'a', true);
    assert.deepEqual(groups.savedMembers('one', 'b', 'a'), ['a']);
    groups.change('b', 'one', 'separate');
    assert.throws(() => groups.changeSaved('one', 'b', 'a', false), /watchlist-group-changed/);
    assert.deepEqual(db.all("SELECT media_id FROM watchlist WHERE profile_id='one' ORDER BY media_id").map(r => r.media_id), ['a', 'd']);
  } finally { database.close(); }
});


test('list refresh waits for new episodes on the watched edition of a saved group and respects cooldown', async () => {
  const database = new SqliteDatabase(await initSqlJs()), db = new Store('.', database as any);
  const catalog = new Catalog(db), groups = new TitleGroups(catalog);
  let start!: () => void, finish!: () => void, refreshes = 0;
  const started = new Promise<void>(resolve => start = resolve), gate = new Promise<void>(resolve => finish = resolve);
  const sources = new Sources(db, catalog, async input => {
    if (input.action === 'list') return {result:{list:[{name:'Fixture series',link:'/series'}],hasNextPage:false},changes:{}};
    assert.equal(input.action,'detail');
    if (refreshes++ > 0) { start(); await gate; }
    const chapters = Array.from({length:refreshes}, (_,i) => ({name:(i+1)+'화',url:'/e/'+(i+1)}));
    return {result:{name:'Fixture series',chapters},changes:{}};
  });
  try {
    for (const id of ['viewer','other']) db.run('INSERT INTO profiles(id,name,color,kids,created_at) VALUES(?,?,?,0,?)',id,id,'blue','2026');
    const entry=JSON.stringify({id:'edition',name:'Fixture source',format:'mangayomi-js',baseUrl:'https://fixture.test',version:'1'});
    db.run('INSERT INTO source_entries(id,repository,entry,installed_entry,code,enabled) VALUES(?,?,?,?,?,1)','edition','fixture',entry,entry,'fixture');
    const watched=(await sources.browse('edition','viewer')).items[0].id;
    await sources.detail(watched);
    const first=catalog.detail(watched,'viewer').playTarget!.episodeId;
    db.run('INSERT INTO media VALUES(?,NULL,?,?,?,?)','saved','Saved edition','series','{}','2026');
    groups.change('saved','viewer','merge',watched);
    db.run('INSERT INTO watchlist VALUES(?,?,?)','viewer','saved','2026');
    db.run('INSERT INTO progress VALUES(?,?,30,100,0,?)','viewer',first,'2026');
    const stale=Date.now()-7*3600_000;
    db.run('UPDATE source_media SET detail_at=? WHERE media_id=?',stale,watched);
    db.run('UPDATE source_read_cache SET fetched=? WHERE cache_key=?',stale,'detail:'+watched);
    const refresh=(profile:string)=>refreshWatchlistEdition(db,groups.saved(profile),profile,sources);
    assert.deepEqual(await refresh('other'),{checked:false});
    let complete=false;
    const refreshing=refresh('viewer').then(result=>{complete=true;return result;});
    await started;
    await new Promise<void>(done=>setTimeout(done,0));
    assert.equal(complete,false,'the caller must invalidate its list only after detail has settled');
    finish();
    assert.deepEqual(await refreshing,{checked:true});
    assert.equal(watchlistUpdates(db,groups.saved('viewer'),'viewer','updated')[0].unseenEpisodeCount,1);
    db.run('UPDATE source_media SET detail_at=? WHERE media_id=?',stale,watched);
    assert.deepEqual(await refresh('viewer'),{checked:false},'a new list visit must respect the attempt cooldown');
    assert.equal(refreshes,2);
  } finally { finish(); await sources.close(); database.close(); }
});
