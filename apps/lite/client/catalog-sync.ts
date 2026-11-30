import type { Store } from '../../server/src/db.js';

/** Only exceptions for episodes with a user reference are sent. A complete list stays on the device. */
export function availabilitySchema(db: Store) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS lite_episode_availability(
    episode_id TEXT PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
    withdrawn INTEGER NOT NULL, observed_at INTEGER NOT NULL)`);
}

export function episodeAvailability(db: Store, mediaId: string, episodes: ReadonlyArray<Record<string, any>>) {
  const snapshot = db.get('SELECT episode_ids,observed_at FROM source_episode_snapshots WHERE media_id=?', mediaId);
  const available: Set<string> | undefined = snapshot ? new Set(JSON.parse(snapshot.episode_ids)) : undefined;
  const result = [];
  for (const { id } of episodes) {
    let mark = db.get('SELECT * FROM lite_episode_availability WHERE episode_id=?', id);
    if (snapshot && available && (!mark || snapshot.observed_at > mark.observed_at)) {
      const withdrawn = available.has(id) ? 0 : 1;
      // Imported progress can refer to an episode this source never identified.
      const wasWithdrawn = db.get('SELECT 1 AS present FROM withdrawn_episodes WHERE episode_id=?', id);
      if (withdrawn !== (mark?.withdrawn ?? 0) && (!withdrawn || wasWithdrawn)) {
        mark = { episode_id: id, withdrawn, observed_at: snapshot.observed_at };
        db.run('INSERT OR REPLACE INTO lite_episode_availability(episode_id,withdrawn,observed_at) VALUES(?,?,?)', id, withdrawn, mark.observed_at);
      }
    }
    if (mark) result.push(mark);
  }
  return result;
}

export function applyAvailability(db: Store, mark: Record<string, any>) {
  const snapshot = db.get('SELECT s.observed_at FROM source_episode_snapshots s JOIN episodes e ON e.media_id=s.media_id WHERE e.id=?', mark.episode_id);
  if (snapshot && snapshot.observed_at > mark.observed_at) return;
  if (mark.withdrawn) db.run('INSERT OR IGNORE INTO withdrawn_episodes(episode_id) VALUES(?)', mark.episode_id);
  else db.run('DELETE FROM withdrawn_episodes WHERE episode_id=?', mark.episode_id);
}

export function expireOlderDetail(db: Store, mediaId: string, changedAt: number) {
  const snapshot = db.get('SELECT observed_at FROM source_episode_snapshots WHERE media_id=?', mediaId);
  if (snapshot && snapshot.observed_at >= changedAt) return;
  db.run('UPDATE source_media SET detail_at=0 WHERE media_id=? AND detail_at>0', mediaId);
  db.run(`UPDATE source_read_cache SET fetched=0,retry=0 WHERE cache_key=? AND source_id IN
    (SELECT source_id FROM source_media WHERE media_id=?)`, 'detail:' + mediaId, mediaId);
}
