import { createHash } from 'node:crypto';
import { Store } from './db.js';
const DAY = 86400_000;
export const ACTIVE_DETAIL_POLICY = { freshMs: 15 * 60_000, staleMs: DAY };
export const COMPLETED_DETAIL_POLICY = { freshMs: 3 * DAY, staleMs: 7 * DAY };
type EpisodeIdentity = { id: string; number: number };
function sortEpisodes(episodes: EpisodeIdentity[]) {
  return [...episodes].sort((a,b) => a.number-b.number || a.id.localeCompare(b.id));
}
function fingerprintOf(sorted: EpisodeIdentity[]) {
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

export class DetailPolicy {
  constructor(private db: Store, private clock = Date.now) {
    // Older Lite clients write this eight-column table with positional INSERTs.
    db.db.exec(`CREATE TABLE IF NOT EXISTS source_detail_observations(
      media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL, episode_count INTEGER NOT NULL, last_episode_id TEXT,
      changed_at INTEGER NOT NULL, observed_at INTEGER NOT NULL,
      completed INTEGER NOT NULL, reset_until INTEGER NOT NULL DEFAULT 0)`);
    db.db.exec(`CREATE TABLE IF NOT EXISTS lite_catalog_marks(
      media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
      changed_at INTEGER NOT NULL, episodes_updated_at INTEGER)`);
    if (!db.get("SELECT 1 FROM sqlite_master WHERE name='source_episode_snapshots'")) db.transaction(() => {
      if (db.get("SELECT 1 FROM sqlite_master WHERE name='source_episode_snapshots'")) return;
      db.db.exec(`CREATE TABLE source_episode_snapshots(
        media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE, episode_ids TEXT NOT NULL,
        episodes_updated_at INTEGER, observed_at INTEGER NOT NULL, changed_at INTEGER NOT NULL);
        CREATE TABLE withdrawn_episodes(episode_id TEXT PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE);
        CREATE VIEW available_episodes AS SELECT e.* FROM episodes e
        WHERE NOT EXISTS(SELECT 1 FROM withdrawn_episodes w WHERE w.episode_id=e.id)`);
      // A legacy observation can represent the previous complete result only
      // when every stored episode and number agrees with its exact fingerprint.
      for (const row of db.all('SELECT media_id,fingerprint,observed_at,changed_at FROM source_detail_observations')) {
        const episodes = sortEpisodes(db.all('SELECT id,number FROM episodes WHERE media_id=?', row.media_id).map(e=>({id:e.id,number:e.number})));
        if (fingerprintOf(episodes) === row.fingerprint) db.run(
          'INSERT INTO source_episode_snapshots VALUES(?,?,NULL,?,?)', row.media_id,
          JSON.stringify(episodes.map(e => e.id)), row.observed_at, row.changed_at);
      }
    });
  }
  private recordWithdrawals(mediaId: string, currentIds: string) {
    this.db.run('DELETE FROM withdrawn_episodes WHERE episode_id IN (SELECT value FROM json_each(?))', currentIds);
    this.db.run(`INSERT OR IGNORE INTO withdrawn_episodes
      SELECT id FROM episodes WHERE media_id=? AND id NOT IN (SELECT value FROM json_each(?))`, mediaId, currentIds);
  }
  observe(id: string, episodes: EpisodeIdentity[], completed: boolean) {
    const sorted = sortEpisodes(episodes);
    const fingerprint = fingerprintOf(sorted);
    const old = this.db.get('SELECT * FROM source_detail_observations WHERE media_id=?', id);
    const snapshot = this.db.get('SELECT * FROM source_episode_snapshots WHERE media_id=?', id);
    const now = this.clock();
    const ids = JSON.stringify(sorted.map(episode => episode.id));
    const changed = old && old.fingerprint !== fingerprint;
    const previous = snapshot ? new Set<string>(JSON.parse(snapshot.episode_ids)) : undefined;
    const added = previous && sorted.some(episode => !previous.has(episode.id));
    const listingChanged = snapshot && (snapshot.episode_ids !== ids || changed);
    const changedAt = !snapshot || listingChanged ? now : snapshot.changed_at;
    this.db.db.exec('SAVEPOINT observe_episodes');
    try {
      this.recordWithdrawals(id, ids);
      this.db.run('INSERT OR REPLACE INTO source_episode_snapshots VALUES(?,?,?,?,?)', id, ids,
        added ? now : snapshot?.episodes_updated_at ?? null, now, changedAt);
      if (listingChanged) this.db.run(`INSERT INTO lite_catalog_marks(media_id,changed_at,episodes_updated_at) VALUES(?,?,?)
        ON CONFLICT(media_id) DO UPDATE SET changed_at=MAX(changed_at,excluded.changed_at),
        episodes_updated_at=CASE WHEN excluded.episodes_updated_at IS NULL THEN episodes_updated_at
          WHEN episodes_updated_at IS NULL THEN excluded.episodes_updated_at
          ELSE MAX(episodes_updated_at,excluded.episodes_updated_at) END`, id, now, added ? now : null);
      this.db.run('INSERT OR REPLACE INTO source_detail_observations VALUES(?,?,?,?,?,?,?,?)', id, fingerprint,
        sorted.length, sorted.at(-1)?.id ?? null, !old || changed ? now : old.changed_at, now, Number(completed),
        changed ? now + 21*DAY : old?.reset_until ?? 0);
      this.db.db.exec('RELEASE observe_episodes');
    } catch (error) {
      this.db.db.exec('ROLLBACK TO observe_episodes; RELEASE observe_episodes');
      throw error;
    }
  }
  invalidateSource(source: string) {
    // Restart completion evidence on the next successful read. The last complete
    // listing and its addition timestamp belong to the catalog across cache resets.
    this.db.run(`UPDATE source_detail_observations SET completed=0,reset_until=0
      WHERE media_id IN (SELECT media_id FROM source_media WHERE source_id=?)`, source);
  }
  policy(id: string) {
    const now = this.clock(), observation = this.db.get('SELECT * FROM source_detail_observations WHERE media_id=?', id);
    if (observation?.reset_until > now) return ACTIVE_DETAIL_POLICY;
    const media = this.db.get('SELECT type,metadata FROM media WHERE id=?', id);
    if (!media || JSON.parse(media.metadata).live) return ACTIVE_DETAIL_POLICY;
    if (media.type === 'movie') return COMPLETED_DETAIL_POLICY;
    const link = this.db.get("SELECT t.card FROM tmdb_links l LEFT JOIN tmdb_titles t ON t.kind=l.kind AND t.tmdb_id=l.tmdb_id WHERE l.media_id=? AND l.status IN ('auto','manual')", id);
    if (link) {
      const card = JSON.parse(link.card || '{}'), date = card.lastAirDate;
      const ended = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date + 'T00:00:00Z') : NaN;
      const validDate = Number.isFinite(ended) && new Date(ended).toISOString().slice(0,10) === date;
      return ['Ended','Canceled'].includes(card.status) && validDate && now-ended >= 30*DAY ? COMPLETED_DETAIL_POLICY : ACTIVE_DETAIL_POLICY;
    }
    return observation?.completed && observation.episode_count > 0 && now-observation.changed_at >= 21*DAY
      ? COMPLETED_DETAIL_POLICY : ACTIVE_DETAIL_POLICY;
  }
}
