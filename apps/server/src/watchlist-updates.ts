import type { MediaCard } from '@moa/shared';
import type { Sources } from './sources.js';
import type { Store } from './db.js';

/** An unseen count is only meaningful for the last watched edition and a complete local observation. */
export function watchlistUpdates(db: Store, cards: MediaCard[], profile: string, sort: string | undefined): MediaCard[] {
  const selected = cards.filter(card => card.type !== 'movie' && card.badge !== 'LIVE').map(card => card.resumeMediaId ?? card.id);
  if (!selected.length) return cards;
  const rows = db.all(`WITH selected AS (SELECT value AS id FROM json_each(?)),
    furthest AS (
      SELECT e.media_id,e.season,e.number,ROW_NUMBER() OVER(PARTITION BY e.media_id ORDER BY e.season DESC,e.number DESC) AS rank
      FROM progress p JOIN episodes e ON e.id=p.episode_id JOIN selected s ON s.id=e.media_id
      WHERE p.profile_id=? AND (p.position>0 OR p.completed=1)
    )
    SELECT s.id,o.episodes_updated_at,o.observed_at,m.changed_at,m.episodes_updated_at AS synced_updated_at,
      json_array_length(o.episode_ids) AS expected,COUNT(e.id) AS known,
      SUM(CASE WHEN (e.season,e.number)>(f.season,f.number) THEN 1 ELSE 0 END) AS unseen
    FROM selected s
    LEFT JOIN source_episode_snapshots o ON o.media_id=s.id
    LEFT JOIN lite_catalog_marks m ON m.media_id=s.id
    LEFT JOIN json_each(o.episode_ids) observed ON true
    LEFT JOIN available_episodes e ON e.id=observed.value AND e.media_id=s.id
    LEFT JOIN furthest f ON f.media_id=s.id AND f.rank=1
    GROUP BY s.id`, JSON.stringify(selected), profile);
  const observations = new Map(rows.map(row => [row.id, row]));
  const result = cards.map(card => {
    const row = observations.get(card.resumeMediaId ?? card.id);
    if (!row) return card;
    const current = row.changed_at == null || row.observed_at >= row.changed_at;
    const updated = Math.max(row.episodes_updated_at ?? 0, row.synced_updated_at ?? 0);
    return { ...card,
      ...(updated ? { episodesUpdatedAt: updated } : {}),
      ...(current && row.expected === row.known && row.unseen > 0 ? { unseenEpisodeCount: row.unseen } : {}),
    };
  });
  // saved() supplies the stable saved-time order for ties and for unknown updates.
  return sort === 'updated' ? result.sort((a,b) => (b.episodesUpdatedAt ?? 0) - (a.episodesUpdatedAt ?? 0)) : result;
}


export async function refreshWatchlistEdition(db: Store, cards: MediaCard[], profile: string, sources: Pick<Sources,'detail'>) {
  // saved() supplies the most recently watched, profile-visible edition of each group.
  const editions = cards.flatMap(card => card.resumeMediaId ? [card.resumeMediaId] : []);
  if (!editions.length) return {checked:false};
  db.db.exec('CREATE TABLE IF NOT EXISTS lite_watchlist_refresh(media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE, attempted INTEGER NOT NULL)');
  const now = Date.now();
  const candidate = db.get(`SELECT m.id FROM json_each(?) watched JOIN media m ON m.id=watched.value
    JOIN source_media sm ON sm.media_id=m.id JOIN source_entries s ON s.id=sm.source_id
    JOIN episodes e ON e.media_id=m.id JOIN progress p ON p.episode_id=e.id AND p.profile_id=?
    LEFT JOIN lite_watchlist_refresh r ON r.media_id=m.id
    WHERE m.type!='movie' AND s.live=0 AND s.enabled=1 AND (p.position>0 OR p.completed=1)
      AND sm.detail_at<? AND COALESCE(r.attempted,0)<?
    GROUP BY m.id ORDER BY MAX(p.updated_at) DESC,m.id LIMIT 1`, JSON.stringify(editions),profile,now-6*3600_000,now-30*60_000);
  if (!candidate) return {checked:false};
  db.run('INSERT OR REPLACE INTO lite_watchlist_refresh VALUES(?,?)',candidate.id,now);
  await sources.detail(candidate.id,'wait-for-refresh').catch(()=>{});
  return {checked:true};
}
