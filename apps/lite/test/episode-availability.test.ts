import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import initSqlJs from 'sql.js';
import { SqliteDatabase } from '../sqlite.js';
import { Store } from '../../server/src/db.js';
import { DetailPolicy } from '../../server/src/detail-policy.js';
import { Catalog } from '../../server/src/catalog.js';
import { Sources } from '../../server/src/sources.js';

test('verified local observations migrate, preserve old positional writers and publish only changes', async () => {
  const database = new SqliteDatabase(await initSqlJs()), db = new Store(tmpdir(),database as any);
  try {
    let clock = 10;
    for (const id of ['m','mismatch']) {
      db.run("INSERT INTO media VALUES(?,NULL,'Series','series','{}','2026')",id);
      db.run("INSERT INTO episodes VALUES(?,?,1,1,'One',1200,NULL)",id+'1',id);
    }
    db.db.exec(`CREATE TABLE source_detail_observations(media_id TEXT PRIMARY KEY REFERENCES media(id), fingerprint TEXT,
      episode_count INTEGER,last_episode_id TEXT,changed_at INTEGER,observed_at INTEGER,completed INTEGER,reset_until INTEGER)`);
    const hash = createHash('sha256').update(JSON.stringify([{id:'m1',number:1}])).digest('hex');
    const legacy = (id:string,fingerprint:string) => db.run('INSERT OR REPLACE INTO source_detail_observations VALUES(?,?,?,?,?,?,?,?)',id,fingerprint,1,id+'1',1,2,0,0);
    legacy('m',hash);legacy('mismatch','other');
    const policy = new DetailPolicy(db,()=>clock++);
    assert.deepEqual(db.all('SELECT * FROM source_episode_snapshots'),[{media_id:'m',episode_ids:'["m1"]',episodes_updated_at:null,observed_at:2,changed_at:1}]);
    legacy('m',hash);
    policy.observe('mismatch',[{id:'mismatch1',number:1}],false);
    policy.observe('m',[{id:'m1',number:1}],false);
    assert.equal(db.get('SELECT * FROM lite_catalog_marks'),undefined);
    policy.observe('m',[],false);
    assert.deepEqual(db.get('SELECT * FROM lite_catalog_marks'),{media_id:'m',changed_at:12,episodes_updated_at:null});
    db.run("UPDATE lite_catalog_marks SET changed_at=100,episodes_updated_at=99 WHERE media_id='m'");
    policy.observe('m',[{id:'m1',number:1}],false);
    assert.deepEqual(db.get('SELECT * FROM lite_catalog_marks'),{media_id:'m',changed_at:100,episodes_updated_at:99});
    assert.equal(db.get("SELECT episodes_updated_at FROM source_episode_snapshots WHERE media_id='m'")!.episodes_updated_at,13);
  } finally {database.close();}
});

test('invalid and partial detail cannot withdraw or refresh; complete removal and restoration retain progress', async () => {
  const database = new SqliteDatabase(await initSqlJs()), db = new Store(tmpdir(),database as any);
  const catalog = new Catalog(db);
  const chapters = [1,2,3].map(number=>({url:'/episode/'+number,name:number+'화',number}));
  let output: any = {chapters};
  const sources = new Sources(db,catalog,async()=>({result:{name:'Series',...output},changes:{}}));
  const entry = JSON.stringify({name:'Fixture',baseUrl:'https://fixture.test',format:'mangayomi-js'});
  db.run("INSERT INTO source_entries(id,repository,entry,installed_entry,code,enabled) VALUES('s','repo',?,?,'fixture',1)",entry,entry);
  db.run("INSERT INTO media VALUES('m',NULL,'Series','series','{}','2026')");
  db.run("INSERT INTO source_media VALUES('m','s','/work',0)");
  db.run("INSERT INTO profiles(id,name,color,kids,created_at) VALUES('p','P','blue',0,'2026')");
  try {
    await sources.detail('m',true);
    const snapshot = () => db.get("SELECT * FROM source_episode_snapshots WHERE media_id='m'");
    const first = snapshot(), episodes = catalog.episodes('m','p'), viewed = episodes[1].id;
    assert.equal(episodes.length,3);
    db.run("INSERT INTO progress VALUES('p',?,200,1200,0,'2026')",viewed);
    for (output of [{}, {chapters:[chapters[0],{url:' '}]}, {chapters:chapters.slice(0,1),partial:true}, {chapters:[],hasNextPage:true}, {chapters:[],complete:false}, {chapters:Array(10001).fill(chapters[0])}]) {
      await assert.rejects(sources.detail('m',true),/source-invalid-response/);
      assert.deepEqual(snapshot(),first);
      assert.equal(catalog.detail('m','p').playTarget?.episodeId,viewed);
    }
    output = {chapters:[chapters[0],chapters[2]]};
    await sources.detail('m',true);
    assert.equal(catalog.detail('m','p').playTarget?.episodeId,episodes[2].id);
    assert.equal(catalog.history('p',1).items[0].episode.unavailable,true);
    await assert.rejects(sources.videos(viewed),/episode-not-found/);
    output = {chapters:[]};await sources.detail('m',true);
    assert.equal(catalog.detail('m','p').playTarget,null);
    output = {chapters};await sources.detail('m',true);
    assert.equal(catalog.detail('m','p').playTarget?.episodeId,viewed);
    assert.equal(catalog.history('p',1).items[0].episode.progress?.position,200);
    assert.equal(catalog.history('p',1).items[0].episode.unavailable,undefined);
  } finally {await sources.close();database.close();}
});
