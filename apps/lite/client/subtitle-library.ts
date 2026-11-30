import type { Store } from '../../server/src/db.js';
import { ApiFailure } from '../domain.js';
import { removeOwnedSubtitle } from './local-online-subtitles.js';

const visibleOnline = `(EXISTS(SELECT 1 FROM lite_online_owners o WHERE o.profile_id=? AND o.subtitle_id=s.id)
 OR (EXISTS(SELECT 1 FROM lite_online_legacy l WHERE l.subtitle_id=s.id)
 AND NOT EXISTS(SELECT 1 FROM lite_online_hidden h WHERE h.profile_id=? AND h.subtitle_id=s.id)))`;
const chapter = 'JOIN episodes e ON e.id=s.episode_id JOIN media m ON m.id=e.media_id';

export function subtitleLibrary(db: Store, profile: string, assertVisible: (id: string) => void, path: string[], method: string, jobView: (record: any) => any) {
  if (path.length === 1 && method === 'GET') {
    const online = db.all(`SELECT s.id,'online' AS source,s.creator_name AS label,s.format,e.id AS episodeId,
      m.id AS mediaId,m.title AS title,e.title AS episodeTitle FROM online_subtitles s ${chapter} WHERE ${visibleOnline}`,profile,profile);
    const translations = db.all(`SELECT j.id,'translation' AS source,'한국어 · AI 번역' AS label,e.id AS episodeId,m.id AS mediaId,m.title AS title,
      e.title AS episodeTitle FROM lite_jobs j JOIN episodes e ON j.episode=e.id JOIN media m ON m.id=e.media_id WHERE j.profile=?
      AND EXISTS(SELECT 1 FROM json_each(json_extract(j.payload,'$.output')))`,profile);
    return [...online,...translations].filter(row => {
      try { assertVisible(row.mediaId); return true; } catch { return false; }
    }).sort((a,b) => a.title.localeCompare(b.title) || a.episodeTitle.localeCompare(b.episodeTitle) || a.id.localeCompare(b.id));
  }
  const [,source,id] = path;
  if (path.length !== 3 || !['GET','DELETE'].includes(method)) throw new ApiFailure(404,'subtitle-not-found');
  if (source === 'online') {
    const row = db.get(`SELECT s.*,m.id AS media_id FROM online_subtitles s ${chapter} WHERE s.id=? AND ${visibleOnline}`,id,profile,profile);
    if (!row) throw new ApiFailure(404,'subtitle-not-found');
    assertVisible(row.media_id);
    if (method === 'DELETE') { removeOwnedSubtitle(db,profile,row.episode_id,id); return; }
    return {content:row.content,format:row.format};
  }
  if (source === 'translation') {
    const row = db.get('SELECT j.payload,e.media_id FROM lite_jobs j JOIN episodes e ON j.episode=e.id WHERE j.id=? AND j.profile=?',id,profile);
    if (!row) throw new ApiFailure(404,'subtitle-not-found');
    assertVisible(row.media_id);
    const record = JSON.parse(row.payload);
    if (method === 'DELETE') {
      if (['queued','running'].includes(record.state)) throw new ApiFailure(409,'translation-running');
      db.run('DELETE FROM lite_jobs WHERE id=? AND profile=?',id,profile);
      return;
    }
    const track = jobView(record).track;
    if (track) return {content:track.__content,format:track.format};
  }
  throw new ApiFailure(404,'subtitle-not-found');
}
