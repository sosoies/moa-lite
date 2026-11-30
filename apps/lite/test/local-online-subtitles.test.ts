import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import initSqlJs from 'sql.js';
import { SqliteDatabase } from '../sqlite.js';
import { Store } from '../../server/src/db.js';
import { Catalog } from '../../server/src/catalog.js';
import { Sources } from '../../server/src/sources.js';
import { TitleGroups } from '../../server/src/title-groups.js';
import { claimLegacyOnlineChoice, claimOnlineSubtitle, onlineSubtitleOwners, removeOwnedSubtitle, savedOnlineSubtitles, subtitleChoiceId } from '../client/local-online-subtitles.js';
import { syncSchema } from '../sync-schema.js';

const content='WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nFixture\n';
const choice=subtitleChoiceId('online','vtt',content);

async function setup() {
  const sqlite=new SqliteDatabase(await initSqlJs()), db=new Store(tmpdir(),sqlite as any);
  const catalog=new Catalog(db), sources=new Sources(db,catalog), groups=new TitleGroups(catalog);
  for (const id of ['p','other']) db.run("INSERT INTO profiles(id,name,color,kids,created_at) VALUES(?,?,'blue',0,'2026')",id,id);
  for (const [id,season,number] of [['origin',1,3],['edition',1,3],['other-season',2,3],['other-episode',1,4],['ambiguous',1,3]] as const) {
    const entry=JSON.stringify({id,name:id,format:'mangayomi-js',lang:'ko'});
    db.run("INSERT INTO source_entries(id,repository,entry,installed_entry,enabled) VALUES(?,'repo',?,?,1)",id,entry,entry);
    db.run("INSERT INTO media VALUES(?,NULL,?,'series',?,'2026')",id,'Fixture Season '+season,JSON.stringify({provider:{id,kind:'mangayomi-js',name:id}}));
    db.run("INSERT INTO episodes VALUES(?,?,?,?,'Episode',1200,NULL)",id+'-ep',id,season,number);
    db.run("INSERT INTO source_media VALUES(?,?,?,0)",id,id,'/work');
    db.run("INSERT INTO title_group_overrides VALUES('p',?,'manual:fixture')",id);
  }
  db.run("INSERT INTO episodes VALUES('duplicate','ambiguous',1,3,'Another cut',1200,NULL)");
  return {db,groups,async close(){await sources.close();sqlite.close();}};
}

test('only a chosen local body follows a verified season and episode; stale/foreign choices never recreate it',async()=>{
  const first=await setup(),second=await setup();
  try {
    const {db,groups}=first;
    onlineSubtitleOwners(db);onlineSubtitleOwners(second.db);
    db.run("INSERT INTO online_subtitles VALUES('track','origin-ep','Creator','https://fixture.test/credit', 'vtt',?,'hash','ignored',0)",content);
    const saved=(ep:string,profile='p')=>savedOnlineSubtitles(db,groups,profile,ep).map(row=>row.id);
    claimOnlineSubtitle(db,'p','track',choice);
    assert.deepEqual(saved('origin-ep'),['track']); assert.deepEqual(saved('edition-ep'),[]);
    for (const device of [first,second]) device.db.run("INSERT INTO subtitle_choices VALUES('p','origin-ep',?,'2026')",choice);
    assert.deepEqual(saved('edition-ep'),['track']);
    removeOwnedSubtitle(db,'p','edition-ep','track');
    assert.deepEqual(saved('origin-ep'),['track'],'an edition cannot delete a different episode’s saved body');
    for (const id of ['other-season-ep','other-episode-ep','ambiguous-ep']) assert.deepEqual(saved(id),[]);
    assert.deepEqual(saved('edition-ep','other'),[]); assert.deepEqual(saved('origin-ep','other'),[]);
    assert.deepEqual(savedOnlineSubtitles(second.db,second.groups,'p','edition-ep'),[]);
    assert(!Object.hasOwn(syncSchema,'lite_online_owners') && !Object.hasOwn(syncSchema,'online_subtitles'));
    db.run("INSERT INTO withdrawn_episodes VALUES('origin-ep')"); assert.deepEqual(saved('edition-ep'),[]);
    db.run('DELETE FROM withdrawn_episodes');
    db.run("DELETE FROM title_group_overrides"); assert.deepEqual(saved('edition-ep'),[],'matching title alone cannot confirm the edition');
    for (const id of ['origin','edition']) db.run("INSERT INTO tmdb_links VALUES(?,'tv',10,1,'manual',100,0)",id);
    assert.deepEqual(saved('edition-ep'),['track']);
    db.run("UPDATE tmdb_links SET tmdb_id=11 WHERE media_id='edition'"); assert.deepEqual(saved('edition-ep'),[]);
    removeOwnedSubtitle(db,'other','origin-ep','track');assert.deepEqual(saved('origin-ep'),['track']);
    db.run("INSERT OR REPLACE INTO subtitle_choices VALUES('p','origin-ep','off','2027')");
    removeOwnedSubtitle(db,'p','origin-ep','track'); assert.deepEqual(saved('origin-ep'),[]);
  } finally {await first.close();await second.close();}
});

test('legacy bodies acquire an owner only from the matching content choice',async()=>{
  const {db,groups,close}=await setup();
  try {
    db.run("INSERT INTO online_subtitles VALUES('selected','origin-ep','Creator','https://fixture.test/credit','vtt',?,'hash-a','t',0)",content);
    db.run("INSERT INTO online_subtitles VALUES('unclaimed','origin-ep','Creator','https://fixture.test/credit','vtt','other','hash-b','u',0)");
    db.run("INSERT INTO subtitle_choices VALUES('p','origin-ep',?,'2026')",choice);
    onlineSubtitleOwners(db);onlineSubtitleOwners(db);
    assert.deepEqual(db.all('SELECT subtitle_id,profile_id FROM lite_online_owners'),[{subtitle_id:'selected',profile_id:'p'}]);
    assert.deepEqual(savedOnlineSubtitles(db,groups,'p','edition-ep').map(row=>row.content),[content]);
    assert(savedOnlineSubtitles(db,groups,'p','origin-ep').some(row=>row.id==='unclaimed'));
    const localChoice=subtitleChoiceId('online','vtt','other');
    claimLegacyOnlineChoice(db,'other','origin-ep',localChoice);
    assert.equal(db.get("SELECT * FROM lite_online_owners WHERE profile_id='other'"),undefined);
    db.run("INSERT INTO subtitle_choices VALUES('other','origin-ep',?,'2026')",localChoice);
    claimLegacyOnlineChoice(db,'other','origin-ep',localChoice);
    assert.equal(db.get("SELECT subtitle_id FROM lite_online_owners WHERE profile_id='other'")!.subtitle_id,'unclaimed');
    removeOwnedSubtitle(db,'p','origin-ep','unclaimed');
    assert(!savedOnlineSubtitles(db,groups,'p','origin-ep').some(row=>row.id==='unclaimed'));
    assert(savedOnlineSubtitles(db,groups,'other','origin-ep').some(row=>row.id==='unclaimed'));
  } finally {await close();}
});
