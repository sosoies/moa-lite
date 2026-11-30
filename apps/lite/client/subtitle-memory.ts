import type { Store } from '../../server/src/db.js';
import { ApiFailure } from '../domain.js';

const DAY = 86400000;
export function subtitleMemory(db: Store, profile: string, method = 'GET', input?: number, now = Date.now()) {
  let result!: {days: number; cleared: number; cutoff: number; count: number};
  db.transaction(() => {
    const settings = db.settings(profile);
    const validDays = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3650;
    if (method === 'PATCH' && !validDays(input)) throw new ApiFailure(400,'invalid-subtitle-retention');
    const days = method === 'PATCH' ? input! : validDays(settings.subtitleMemoryDays) ? settings.subtitleMemoryDays : 90;
    const stored = Number(settings.subtitleMemoryClearedAt);
    const cleared = method === 'DELETE' ? now : Number.isSafeInteger(stored) && stored > 0 ? Math.min(now,stored) : 0;
    if (method !== 'GET') db.run('INSERT OR REPLACE INTO settings VALUES(?,?)',profile,JSON.stringify({...settings,subtitleMemoryDays:days,subtitleMemoryClearedAt:cleared}));
    const cutoff = Math.max(now-days*DAY,cleared);
    // Epoch choices keep their low sync-conflict priority. Age them from their first local observation.
    const epoch = new Date(0).toISOString();
    db.run('CREATE TABLE IF NOT EXISTS lite_subtitle_memory_age(profile TEXT PRIMARY KEY, first_seen INTEGER NOT NULL)');
    db.run('INSERT OR IGNORE INTO lite_subtitle_memory_age VALUES(?,?)',profile,now);
    const firstSeen = db.get('SELECT first_seen FROM lite_subtitle_memory_age WHERE profile=?',profile)!.first_seen;
    db.run('DELETE FROM subtitle_choices WHERE profile_id=? AND updated_at<=? AND (updated_at<>? OR ?<=? OR ?>0)',profile,new Date(cutoff).toISOString(),epoch,firstSeen,cutoff,cleared);
    result = {days, cleared, cutoff, count: Number(db.get('SELECT COUNT(*) AS n FROM subtitle_choices WHERE profile_id=?',profile)?.n ?? 0)};
  });
  return result;
}
