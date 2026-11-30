import { createHash } from 'node:crypto';
import type { Store } from '../../server/src/db.js';
import type { TitleGroups } from '../../server/src/title-groups.js';
import { subtitleQuery } from '../../server/src/subtitle-query.js';

export function subtitleChoiceId(source: string, format: string, content: string) {
  return source + ':' + createHash('sha256').update(JSON.stringify([format, content])).digest('hex');
}

export function onlineSubtitleOwners(db: Store) {
  if (db.get("SELECT 1 FROM sqlite_master WHERE name='lite_online_owners'")) return;
  db.transaction(() => {
    db.db.exec(`CREATE TABLE lite_online_owners(
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      subtitle_id TEXT NOT NULL REFERENCES online_subtitles(id) ON DELETE CASCADE,
      choice_id TEXT NOT NULL,
      PRIMARY KEY(profile_id, subtitle_id));
      CREATE TABLE lite_online_legacy(subtitle_id TEXT PRIMARY KEY REFERENCES online_subtitles(id) ON DELETE CASCADE);
      CREATE TABLE lite_online_hidden(profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        subtitle_id TEXT NOT NULL REFERENCES online_subtitles(id) ON DELETE CASCADE,PRIMARY KEY(profile_id,subtitle_id));
      INSERT INTO lite_online_legacy SELECT id FROM online_subtitles`);
    // The previous schema stored shared bodies without their owner. Only a matching
    // per-episode choice is evidence that a particular profile selected that body.
    for (const row of db.all(`SELECT c.profile_id,c.choice,s.id,s.format,s.content FROM subtitle_choices c
      JOIN online_subtitles s ON s.episode_id=c.episode_id WHERE c.choice LIKE 'online:%'`)) {
      const choice = subtitleChoiceId('online',row.format,row.content);
      if (choice === row.choice) claimOnlineSubtitle(db,row.profile_id,row.id,choice);
    }
  });
}

export function claimLegacyOnlineChoice(db: Store, profile: string, episodeId: string, choice: unknown) {
  if (typeof choice !== 'string' || !choice.startsWith('online:')) return;
  const selected = db.get('SELECT choice FROM subtitle_choices WHERE profile_id=? AND episode_id=?',profile,episodeId);
  if (selected?.choice !== choice) return;
  const rows = db.all(`SELECT s.id,s.format,s.content FROM online_subtitles s JOIN lite_online_legacy l ON l.subtitle_id=s.id
    WHERE s.episode_id=? AND NOT EXISTS(SELECT 1 FROM lite_online_owners o WHERE o.profile_id=? AND o.subtitle_id=s.id)`,episodeId,profile);
  for (const row of rows) if (subtitleChoiceId('online',row.format,row.content) === choice) claimOnlineSubtitle(db,profile,row.id,choice);
}

export function claimOnlineSubtitle(db: Store, profile: string, subtitleId: string, choice: string) {
  db.run('INSERT OR IGNORE INTO lite_online_owners VALUES(?,?,?)',profile,subtitleId,choice);
  db.run('DELETE FROM lite_online_hidden WHERE profile_id=? AND subtitle_id=?',profile,subtitleId);
}

const episodeFacts = `SELECT e.*,m.title AS original_title,m.type,t.kind,t.tmdb_id
  FROM available_episodes e JOIN media m ON m.id=e.media_id
  LEFT JOIN tmdb_links t ON t.media_id=e.media_id AND t.status IN ('auto','manual')`;

function coordinate(db: Store, episode: Record<string, any>) {
  if (episode.type === 'movie' || !Number.isInteger(episode.number) || episode.number < 1 || episode.season < 1) return;
  const count = db.get('SELECT COUNT(*) AS n FROM available_episodes WHERE media_id=? AND season=? AND number=?',
    episode.media_id,episode.season,episode.number);
  if (count?.n !== 1) return;
  try {
    const query = subtitleQuery(db,episode);
    if (!query.warnings.length && query.season > 0 && query.episode > 0) return [query.season,query.episode].join(':');
  } catch { /* Uncertain numbering needs a manual search. */ }
}

export function savedOnlineSubtitles(db: Store, groups: TitleGroups, profile: string, episodeId: string) {
  const own = db.all(`SELECT s.*,o.choice_id FROM lite_online_owners o JOIN online_subtitles s ON s.id=o.subtitle_id
    WHERE o.profile_id=? AND s.episode_id=? ORDER BY s.created_at DESC,s.id`,profile,episodeId);
  // Before ownership existed, these rows were visible on the original episode.
  // Keep their track IDs so a localStorage-only remembered choice can be restored.
  const legacy = db.all(`SELECT s.* FROM lite_online_legacy l JOIN online_subtitles s ON s.id=l.subtitle_id
    WHERE s.episode_id=? AND NOT EXISTS(SELECT 1 FROM lite_online_owners o WHERE o.profile_id=? AND o.subtitle_id=s.id)
    AND NOT EXISTS(SELECT 1 FROM lite_online_hidden h WHERE h.profile_id=? AND h.subtitle_id=s.id)
    ORDER BY s.created_at DESC,s.id`,episodeId,profile,profile);
  for (const row of legacy) own.push({...row,choice_id:subtitleChoiceId('online',row.format,row.content)});
  const selected = db.all(`SELECT s.id,s.episode_id,e.media_id,o.choice_id FROM lite_online_owners o
    JOIN online_subtitles s ON s.id=o.subtitle_id JOIN available_episodes e ON e.id=s.episode_id
    JOIN subtitle_choices c ON c.episode_id=s.episode_id
    AND c.profile_id=o.profile_id AND c.choice=o.choice_id WHERE o.profile_id=? AND s.episode_id<>?
    ORDER BY c.updated_at DESC,s.created_at DESC,s.id`, profile,episodeId);
  const tracks = new Map(own.map(row => [row.choice_id,row]));
  if (!selected.length) return [...tracks.values()];
  const target = db.get(episodeFacts + ' WHERE e.id=?',episodeId);
  const at = target && coordinate(db,target);
  if (!target || !at) return [...tracks.values()];
  const mapping = groups.mapping(profile), group = mapping.get(target.media_id);
  if (!group) return [...tracks.values()];
  for (const row of selected) {
    if (tracks.has(row.choice_id) || row.media_id === target.media_id || mapping.get(row.media_id) !== group) continue;
    const source = db.get(episodeFacts + ' WHERE e.id=?',row.episode_id);
    if (!source || source.type !== target.type) continue;
    const linked = source.tmdb_id != null && target.tmdb_id != null;
    if (linked && (source.kind !== target.kind || source.tmdb_id !== target.tmdb_id)) continue;
    if (!group.startsWith('manual:') && !(linked && source.kind === 'tv')) continue;
    if (coordinate(db,source) !== at) continue;
    tracks.set(row.choice_id,{...db.get('SELECT * FROM online_subtitles WHERE id=?',row.id),choice_id:row.choice_id});
  }
  return [...tracks.values()];
}

export function removeOwnedSubtitle(db: Store, profile: string, episodeId: string, subtitleId: string) {
  db.transaction(() => {
    // Pre-upgrade bodies may still be remembered by another profile on this episode.
    db.run(`INSERT OR IGNORE INTO lite_online_hidden(profile_id,subtitle_id)
      SELECT ?,s.id FROM online_subtitles s JOIN lite_online_legacy l ON l.subtitle_id=s.id WHERE s.id=? AND s.episode_id=?`,profile,subtitleId,episodeId);
    const owned = db.run(`DELETE FROM lite_online_owners WHERE profile_id=? AND subtitle_id=?
      AND EXISTS(SELECT 1 FROM online_subtitles s WHERE s.id=? AND s.episode_id=?)`,profile,subtitleId,subtitleId,episodeId);
    if (owned.changes) db.run(`DELETE FROM online_subtitles WHERE id=?
      AND NOT EXISTS(SELECT 1 FROM lite_online_owners WHERE subtitle_id=?)
      AND NOT EXISTS(SELECT 1 FROM lite_online_legacy WHERE subtitle_id=?)`,subtitleId,subtitleId,subtitleId);
  });
}
