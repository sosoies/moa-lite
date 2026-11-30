import test from 'node:test';
import assert from 'node:assert/strict';
import initSqlJs from 'sql.js';
import { Store } from '../../server/src/db.js';
import { Sources } from '../../server/src/sources.js';
import { Catalog } from '../../server/src/catalog.js';
import { TitleGroups } from '../../server/src/title-groups.js';
import { SqliteDatabase } from '../sqlite.js';
import { hideContinue, saveSubtitleChoice, writeViewingProgress } from '../client/viewer-state.js';

test('profile Continue hides the observed editions; only a new viewing restores the watched edition', async () => {
  const database = new SqliteDatabase(await initSqlJs());
  const db = new Store('.', database as any), catalog = new Catalog(db), sources = new Sources(db, catalog), groups = new TitleGroups(catalog);
  try {
    const yesterday = '2026-01-01T00:00:00.000Z';
    for (const profile of ['p','q']) db.run("INSERT INTO profiles(id,name,color,kids,created_at) VALUES(?,?,'blue',0,?)", profile, profile, yesterday);
    for (const [id, lang] of [['ko','ko'],['en','en']]) {
      const source = JSON.stringify({ id, name:id, lang, version:'1' });
      db.run("INSERT INTO source_entries(id,repository,entry,installed_entry,code,enabled) VALUES(?,'fixture',?,?,'fixture',1)", id, source, source);
      db.run("INSERT INTO media VALUES(?,NULL,'Series','anime',?,?)", id, JSON.stringify({provider:{id,lang,name:id,kind:'mangayomi-js'}}), yesterday);
      db.run("INSERT INTO episodes VALUES(?,?,1,1,'first',1200,NULL)", id+'1',id);
    }
    for (const profile of ['p','q']) db.run('INSERT INTO progress VALUES(?,?,?,?,?,?)',profile,'en1',100,1200,0,yesterday);
    db.run('INSERT INTO watchlist VALUES(?,?,?)','p','en',yesterday);
    const cards = (profile: string) => catalog.home(profile,undefined,undefined,'all','all',(recent,candidates)=>groups.continueWatching(recent,candidates,profile)).rows.find(r=>r.kind==='continue')?.items ?? [];
    const [card] = cards('p');
    assert.equal(card.id,'ko'); assert.equal(card.resumeMediaId,'en');
    const query = {groupId:card.groupId!,resumeMediaId:card.resumeMediaId!,asOf:card.continueAsOf!};
    const {mediaIds} = hideContinue(db,groups,'p',card.id,query);
    assert.deepEqual(mediaIds.sort(),['en','ko']);
    assert.deepEqual(cards('p'),[]); assert.equal(cards('q').length,1);
    assert.equal(catalog.watchlist('p').length,1); assert.equal(catalog.history('p',1).items[0].episode.progress?.position,100);
    const token = (id: string) => db.get('SELECT token FROM continue_visibility WHERE profile_id=? AND media_id=?','p',id)!.token;
    const firstToken = token('en');
    hideContinue(db,groups,'p',card.id,query); assert.equal(token('en'),firstToken);
    writeViewingProgress(db,'p','en','en1',103,1200,false,{token:null,startPosition:100});
    writeViewingProgress(db,'p','en','en1',103,1200,false,{token:firstToken,startPosition:103});
    assert.deepEqual(cards('p'),[]);
    writeViewingProgress(db,'p','en','en1',105,1200,false,{token:firstToken,startPosition:103});
    assert.equal(cards('p')[0].resume?.position,105);
    hideContinue(db,groups,'p',card.id,query);
    assert.equal(cards('p')[0].resumeMediaId,'en');
    assert.equal(db.get('SELECT hidden FROM continue_visibility WHERE profile_id=? AND media_id=?','p','ko')!.hidden,1);
    // A disconnected pre-upgrade client exports only its progress row.
    db.run('INSERT INTO progress VALUES(?,?,?,?,?,?)','p','ko1',160,1200,0,new Date(Date.now()+1000).toISOString());
    assert.equal(cards('p')[0].resumeMediaId,'ko');
    writeViewingProgress(db,'p','ko','ko1',85,1200,false,{token:null,startPosition:80});
    assert.equal(cards('p')[0].resume?.position,160,'a pre-hide player cannot rewind newer remote progress');
    groups.change('en','p','separate');
    assert.throws(()=>hideContinue(db,groups,'p',card.id,query),/continue-group-changed/);
  } finally { await sources.close(); database.close(); }
});

test('portable subtitle choices migrate once, accept opaque identifiers only and are scoped to the episode and profile', async () => {
  const database = new SqliteDatabase(await initSqlJs()), db = new Store('.', database as any);
  try {
    for (const profile of ['p','q']) db.run("INSERT INTO profiles(id,name,color,kids,created_at) VALUES(?,?,'blue',0,'2026')",profile,profile);
    db.run("INSERT INTO media VALUES('m',NULL,'Fixture','anime','{}','2026')");
    for (const [number,id] of [[1,'e1'],[2,'e2']] as const) db.run("INSERT INTO episodes VALUES(?,'m',1,?,'Episode',1200,NULL)",id,number);
    const id = 'extension:'+'5'.repeat(64);
    saveSubtitleChoice(db,'p','e1',id,true);
    assert.equal(db.get('SELECT updated_at FROM subtitle_choices')?.updated_at,new Date(0).toISOString());
    saveSubtitleChoice(db,'p','e1',id,false);
    assert.notEqual(db.get('SELECT updated_at FROM subtitle_choices')?.updated_at,new Date(0).toISOString());
    saveSubtitleChoice(db,'p','e1','off',false);
    const explicit = db.get('SELECT * FROM subtitle_choices');
    saveSubtitleChoice(db,'p','e1',id,true);
    assert.deepEqual(db.get('SELECT * FROM subtitle_choices'),explicit);
    for (const invalid of ['https://example.invalid/file.vtt','extension-0','upload:filename.srt',{},null])
      assert.throws(()=>saveSubtitleChoice(db,'p','e1',invalid,false),/invalid-subtitle-choice/);
    saveSubtitleChoice(db,'q','e1',id,false);
    assert.equal(db.get('SELECT choice FROM subtitle_choices WHERE profile_id=? AND episode_id=?','p','e1')?.choice,'off');
    assert.equal(db.get('SELECT choice FROM subtitle_choices WHERE profile_id=? AND episode_id=?','q','e1')?.choice,id);
    assert.equal(db.all('SELECT * FROM subtitle_choices WHERE episode_id=?','e2').length,0);
  } finally { database.close(); }
});
