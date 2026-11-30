import { SqliteDatabase } from '../sqlite.js';
import type { SqlJsStatic } from 'sql.js';

// Only provider/TMDB cache facts may be produced outside an API transaction.
// User rows (settings, progress, watchlist, jobs) always belong to the newer snapshot.
const tables = ['source_entries', 'media', 'episodes', 'source_media', 'source_episodes', 'source_images', 'source_image_owners', 'source_read_cache', 'source_detail_observations', 'source_episode_snapshots', 'lite_catalog_marks', 'source_health', 'enrichment_cache', 'media_titles', 'tmdb_links', 'tmdb_match_versions', 'tmdb_titles', 'tmdb_seasons'];
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Merge completed background writes only when their base row is still current. */
export function mergeBackground(sql: SqlJsStatic, baseBytes: Uint8Array, previous: SqliteDatabase, incoming: SqliteDatabase) {
  const base = new SqliteDatabase(sql, baseBytes);
  try {
    const entries = (db: SqliteDatabase) => db.prepare('SELECT * FROM source_entries ORDER BY id').all();
    // Installing/removing/updating/configuring a source invalidates its pending work.
    if (!equal(entries(base), entries(incoming))) return;
    // A detail refresh writes its cache, membership and episode rows together.
    // Never merge half of a refresh across a newer observation or remote invalidation.
    const refreshed: Array<{media_id: string; episode_ids: string; observed_at: number}> = [];
    const snapshotTable = "SELECT 1 FROM sqlite_master WHERE name='source_episode_snapshots'";
    if (base.prepare(snapshotTable).get()) {
      // An open pre-upgrade tab may still publish a database without these tables.
      // Its new foreground state is migrated by initialize() immediately after this merge.
      if (!incoming.prepare(snapshotTable).get()) return;
      const old = new Map(base.prepare('SELECT * FROM source_episode_snapshots').all().map((row: Record<string, unknown>) => [row.media_id, row]));
      for (const row of previous.prepare('SELECT * FROM source_episode_snapshots').all()) {
        if (equal(row, old.get(row.media_id))) continue;
        const latest = incoming.prepare('SELECT * FROM source_episode_snapshots WHERE media_id=?').get(row.media_id);
        if (!equal(latest, old.get(row.media_id))) return;
        const mark = incoming.prepare('SELECT changed_at FROM lite_catalog_marks WHERE media_id=?').get(row.media_id);
        if (mark && mark.changed_at > row.observed_at) return;
        refreshed.push(row);
      }
    }
    incoming.exec('BEGIN; PRAGMA defer_foreign_keys=ON');
    try {
      for (const table of tables) {
        const columns: Array<{name:string;pk:number}> = base.prepare(`PRAGMA table_info(${table})`).all();
        const keys = columns.filter(c => c.pk).sort((a,b) => a.pk-b.pk).map(c => c.name);
        if (!keys.length) continue;
        const identity = (row: any) => JSON.stringify(keys.map(k => row[k]));
        const rows = (db: SqliteDatabase) => new Map<string, Record<string, any>>(db.prepare(`SELECT * FROM ${table}`).all().map((row: Record<string, any>) => [identity(row),row]));
        const before = rows(base), after = rows(previous), current = rows(incoming);
        for (const [key, row] of after) {
          if (equal(row, before.get(key)) || !equal(current.get(key), before.get(key))) continue;
          const names = Object.keys(row), update = names.filter(name => !keys.includes(name));
          incoming.prepare(`INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map(()=>'?').join(',')}) ON CONFLICT(${keys.join(',')}) DO ${update.length ? 'UPDATE SET '+update.map(name=>`${name}=excluded.${name}`).join(',') : 'NOTHING'}`).run(...names.map(name=>row[name]));
        }
        // Background eviction must never cascade into another tab's history.
        // Expired rows can be evicted by that tab's next ordinary cache operation.
      }
      for (const row of refreshed) {
        incoming.prepare('DELETE FROM withdrawn_episodes WHERE episode_id IN (SELECT value FROM json_each(?))').run(row.episode_ids);
        incoming.prepare(`INSERT OR IGNORE INTO withdrawn_episodes SELECT id FROM episodes
          WHERE media_id=? AND id NOT IN (SELECT value FROM json_each(?))`).run(row.media_id, row.episode_ids);
        // A later user-referenced episode mark can arrive between detail reads.
        if (incoming.prepare("SELECT 1 FROM sqlite_master WHERE name='lite_episode_availability'").get()) {
          const newer = incoming.prepare(`SELECT a.* FROM lite_episode_availability a JOIN episodes e ON e.id=a.episode_id
            WHERE e.media_id=? AND a.observed_at>=?`).all(row.media_id,row.observed_at);
          for (const mark of newer) incoming.prepare(mark.withdrawn
            ? 'INSERT OR IGNORE INTO withdrawn_episodes VALUES(?)' : 'DELETE FROM withdrawn_episodes WHERE episode_id=?').run(mark.episode_id);
        }
      }
      incoming.exec('COMMIT');
    } catch (error) { incoming.exec('ROLLBACK'); return; }
  } finally { base.close(); }
}
