import assert from 'node:assert/strict';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { SqliteDatabase } from '../sqlite.js';
import { Store } from '../../server/src/db.js';
import { Catalog } from '../../server/src/catalog.js';
import { Sources } from '../../server/src/sources.js';
import { availabilitySchema, episodeAvailability, applyAvailability, expireOlderDetail } from '../client/catalog-sync.js';

test('two sql.js devices exchange a withdrawal and restoration while keeping full observations local', async () => {
  const sql = await initSqlJs();
  const device = () => {
    const sqlite = new SqliteDatabase(sql), db = new Store('.', sqlite as any);
    const catalog = new Catalog(db), sources = new Sources(db, catalog);
    availabilitySchema(db);
    db.run("INSERT INTO media VALUES('m',NULL,'Show','series','{}','2026')");
    db.run("INSERT INTO episodes VALUES('ep','m',1,1,'Episode',60,NULL)");
    db.run("INSERT INTO source_entries(id,repository,entry) VALUES('s','fixture','{}')");
    db.run("INSERT INTO source_media VALUES('m','s','/show',100)");
    db.run("INSERT INTO source_read_cache(source_id,cache_key,payload,fetched,retry,touched,bytes) VALUES('s','detail:m','true',100,200,100,4)");
    return { db, close: async () => { await sources.close(); sqlite.close(); } };
  };
  const a = device(), b = device(), episodes = [{id:'ep'}];
  try {
    assert.deepEqual(episodeAvailability(b.db, 'm', episodes), []);
    a.db.run("INSERT INTO withdrawn_episodes VALUES('ep')");
    a.db.run("INSERT INTO source_episode_snapshots VALUES('m','[]',NULL,110,110)");
    const [removed] = episodeAvailability(a.db, 'm', episodes);
    assert.deepEqual(removed, {episode_id:'ep',withdrawn:1,observed_at:110});
    applyAvailability(b.db, removed);
    assert(!b.db.get("SELECT 1 FROM available_episodes WHERE id='ep'"));
    assert(b.db.get("SELECT 1 FROM episodes WHERE id='ep'"));
    assert(!b.db.get("SELECT 1 FROM source_episode_snapshots WHERE media_id='m'"));
    expireOlderDetail(b.db, 'm', 110);
    const stale = b.db.get("SELECT fetched,retry,payload FROM source_read_cache WHERE cache_key='detail:m'");
    assert.deepEqual(stale,{fetched:0,retry:0,payload:'true'});

    a.db.run("DELETE FROM withdrawn_episodes WHERE episode_id='ep'");
    a.db.run("UPDATE source_episode_snapshots SET episode_ids=?,observed_at=120", JSON.stringify(['ep']));
    const [restored] = episodeAvailability(a.db,'m',episodes);
    assert.deepEqual(restored,{episode_id:'ep',withdrawn:0,observed_at:120});
    applyAvailability(b.db, restored);
    assert(b.db.get("SELECT 1 FROM available_episodes WHERE id='ep'"));
    applyAvailability(a.db, removed);
    assert(a.db.get("SELECT 1 FROM available_episodes WHERE id='ep'"));
    a.db.run('UPDATE source_episode_snapshots SET observed_at=130');
    assert.deepEqual(episodeAvailability(a.db,'m',episodes),[restored], 'an unchanged read does not bump the cloud watermark');
  } finally { await a.close(); await b.close(); }
});
