export * from '../client/index.js';
import initSqlJs from 'sql.js';
import { SqliteDatabase } from '../sqlite.js';
import {readState,writeState,accountLock} from '../client/storage.js';
export async function ageCache(account: string){await accountLock(account,async()=>{const state=await readState(account);const SQL=await initSqlJs({locateFile:()=>'/runtime/sql-wasm.wasm'});const db=new SQL.Database(new Uint8Array(state.bytes));db.run('UPDATE source_read_cache SET fetched=fetched-360000');state.bytes=db.export();state.stamp=crypto.randomUUID();await writeState(account,state);db.close();});}

export async function storedMediaTitle(account: string, mediaId: string) {
  const state = await readState(account);
  const SQL = await initSqlJs({ locateFile: () => '/runtime/sql-wasm.wasm' });
  const db = new SqliteDatabase(SQL, new Uint8Array(state.bytes));
  try { return db.prepare('SELECT title FROM media WHERE id=?').get(mediaId)?.title; }
  finally { db.close(); }
}

export async function detailSnapshot(account: string, mediaId: string, expire = false) {
  return accountLock(account, async () => {
    const state = await readState(account);
    const SQL = await initSqlJs({ locateFile: () => '/runtime/sql-wasm.wasm' });
    const db = new SqliteDatabase(SQL, new Uint8Array(state.bytes));
    try {
      if (expire) {
        db.prepare('UPDATE source_read_cache SET fetched=1 WHERE cache_key=?').run('detail:' + mediaId);
        state.bytes = db.export();
        state.stamp = crypto.randomUUID();
        await writeState(account, state);
      }
      return db.prepare(`SELECT s.detail_at, c.fetched, o.observed_at, o.episode_count, o.fingerprint
        FROM source_media s JOIN source_detail_observations o ON o.media_id=s.media_id
        JOIN source_read_cache c ON c.source_id=s.source_id AND c.cache_key='detail:'||s.media_id
        WHERE s.media_id=?`).get(mediaId);
    } finally { db.close(); }
  });
}
