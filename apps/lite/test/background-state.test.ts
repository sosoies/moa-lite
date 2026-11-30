import assert from 'node:assert/strict';
import test from 'node:test';
import initSqlJs from 'sql.js';
import { SqliteDatabase } from '../sqlite.js';
import { mergeBackground } from '../client/background-state.js';

test('completed cache writes merge with another tab without overwriting user edits or newer cache rows', async()=>{
  const sql=await initSqlJs(), before=new SqliteDatabase(sql);
  before.exec("CREATE TABLE source_entries(id TEXT PRIMARY KEY,code TEXT); INSERT INTO source_entries VALUES('s','old'); CREATE TABLE media(id TEXT PRIMARY KEY,title TEXT); INSERT INTO media VALUES('m','old'); CREATE TABLE settings(id TEXT PRIMARY KEY,value TEXT); INSERT INTO settings VALUES('p','old');");
  const bytes=before.export(), background=new SqliteDatabase(sql,bytes), newer=new SqliteDatabase(sql,bytes);
  try {
    background.prepare('UPDATE media SET title=?').run('background');newer.prepare('UPDATE settings SET value=?').run('new-user-settings');
    mergeBackground(sql,bytes,background,newer);
    assert.equal(newer.prepare('SELECT title FROM media').get().title,'background');assert.equal(newer.prepare('SELECT value FROM settings').get().value,'new-user-settings');
    newer.prepare('UPDATE media SET title=?').run('newer-tab-title');mergeBackground(sql,bytes,background,newer);assert.equal(newer.prepare('SELECT title FROM media').get().title,'newer-tab-title');
    newer.prepare('DELETE FROM media').run();mergeBackground(sql,bytes,background,newer);assert.equal(newer.prepare('SELECT * FROM media').get(),undefined);
    newer.prepare("INSERT INTO media VALUES('m','old')").run();newer.prepare('UPDATE source_entries SET code=?').run('updated-extension');mergeBackground(sql,bytes,background,newer);assert.equal(newer.prepare('SELECT title FROM media').get().title,'old');
  } finally { before.close();background.close();newer.close(); }
});

test('background episode membership and restoration merge atomically with user history and newer observations', async () => {
  const sql = await initSqlJs(), base = new SqliteDatabase(sql);
  base.exec(`CREATE TABLE source_entries(id TEXT PRIMARY KEY);
    CREATE TABLE episodes(id TEXT PRIMARY KEY,media_id TEXT);
    CREATE TABLE source_episode_snapshots(media_id TEXT PRIMARY KEY,episode_ids TEXT,episodes_updated_at INTEGER,observed_at INTEGER,changed_at INTEGER);
    CREATE TABLE lite_catalog_marks(media_id TEXT PRIMARY KEY,changed_at INTEGER,episodes_updated_at INTEGER);
    CREATE TABLE withdrawn_episodes(episode_id TEXT PRIMARY KEY);
    CREATE TABLE progress(episode_id TEXT PRIMARY KEY,position INTEGER);
    INSERT INTO episodes VALUES('a','m'),('b','m'); INSERT INTO withdrawn_episodes VALUES('b');
    INSERT INTO source_episode_snapshots VALUES('m','["a"]',NULL,1,1);`);
  const bytes = base.export(), finished = new SqliteDatabase(sql,bytes), other = new SqliteDatabase(sql,bytes);
  try {
    finished.exec(`UPDATE source_episode_snapshots SET episode_ids='["b"]',episodes_updated_at=2,observed_at=2,changed_at=2;
      INSERT INTO lite_catalog_marks VALUES('m',2,2)`);
    other.exec("INSERT INTO progress VALUES('a',75)");
    mergeBackground(sql,bytes,finished,other);
    assert.deepEqual(other.prepare('SELECT * FROM withdrawn_episodes').all(), [{episode_id:'a'}]);
    assert.equal(other.prepare('SELECT * FROM progress').get().position,75);
    assert.equal(other.prepare('SELECT * FROM lite_catalog_marks').get().changed_at,2);
    other.exec("UPDATE source_episode_snapshots SET episode_ids='[]',observed_at=3; INSERT INTO withdrawn_episodes VALUES('b')");
    mergeBackground(sql,bytes,finished,other);
    assert.equal(other.prepare('SELECT count(*) AS n FROM withdrawn_episodes').get().n,2);
    assert.equal(other.prepare('SELECT episode_ids FROM source_episode_snapshots').get().episode_ids,'[]');
    other.exec('DROP TABLE source_episode_snapshots');
    assert.doesNotThrow(() => mergeBackground(sql,bytes,finished,other));
    assert.equal(other.prepare('SELECT * FROM progress').get().position,75);
  } finally { base.close(); finished.close(); other.close(); }
});
