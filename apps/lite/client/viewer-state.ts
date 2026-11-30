import type { PlaybackSession } from '@moa/shared';
import type { Store } from '../../server/src/db.js';
import type { TitleGroups } from '../../server/src/title-groups.js';
import { ApiFailure, now } from '../domain.js';
import { randomUUID } from './crypto.js';

export function hideContinue(db: Store, groups: TitleGroups, profile: string, mediaId: string, query: Record<string,string>) {
  let mediaIds = [mediaId];
  if (query.groupId) {
    const members = groups.mapping(profile);
    if (members.get(mediaId) !== query.groupId || members.get(query.resumeMediaId) !== query.groupId)
      throw new ApiFailure(409, 'continue-group-changed');
    mediaIds = [...members].filter(([, group]) => group === query.groupId).map(([id]) => id);
  }
  const observed = query.asOf;
  if (!observed || !Number.isFinite(Date.parse(observed)) || new Date(observed).toISOString() !== observed)
    throw new ApiFailure(400, 'invalid-continue-version');
  const current = now();
  const timestamp = observed < current ? observed : current;
  const token = randomUUID();
  db.transaction(() => {
    for (const id of mediaIds) {
      // Anchor an offline/delayed hide to the Home snapshot on which the viewer acted.
      // A newer progress row remains visible even when it arrives on the next sync.
      db.run(`INSERT INTO continue_visibility VALUES(?,?,1,?,?) ON CONFLICT(profile_id,media_id)
        DO UPDATE SET hidden=1,updated_at=excluded.updated_at,token=excluded.token
        WHERE excluded.updated_at>continue_visibility.updated_at`, profile, id, timestamp, token);
    }
  });
  return { mediaIds };
}

export function writeViewingProgress(db: Store, profile: string, mediaId: string, episodeId: string, position: number,
  duration: number, completed: boolean, visibility?: PlaybackSession['continueVisibility']) {
  if (visibility !== undefined && (!visibility || !Number.isFinite(visibility.startPosition) || visibility.startPosition < 0
    || (visibility.token !== null && typeof visibility.token !== 'string'))) throw new ApiFailure(400, 'invalid-continue-version');
  db.transaction(() => {
    const prior = db.get('SELECT * FROM progress WHERE profile_id=? AND episode_id=?', profile, episodeId);
    const mark = db.get('SELECT * FROM continue_visibility WHERE profile_id=? AND media_id=?', profile, mediaId);
    let timestamp = now();
    if (mark?.hidden) {
      const moved = position >= 1 && (visibility
        ? visibility.token === mark.token && Math.abs(position - visibility.startPosition) >= 1
        : Math.abs(position - (prior?.position ?? 0)) >= 1);
      if (moved) {
        timestamp = new Date(Math.max(Date.parse(timestamp), Date.parse(mark.updated_at) + 1, prior ? Date.parse(prior.updated_at) + 1 : 0)).toISOString();
        db.run('UPDATE continue_visibility SET hidden=0,updated_at=? WHERE profile_id=? AND media_id=?', timestamp, profile, mediaId);
      } else {
        // A pause/unmount save, or a player opened before the hide, cannot publish a new viewing version.
        if (prior && (prior.updated_at > mark.updated_at || prior.position === position && prior.duration === duration)) return;
        timestamp = mark.updated_at;
      }
    }
    db.run('INSERT OR REPLACE INTO progress VALUES(?,?,?,?,?,?)', profile, episodeId, position, duration, +completed, timestamp);
  });
}

export function saveSubtitleChoice(db: Store, profile: string, episodeId: string, choice: unknown, migrate: boolean) {
  if (typeof choice !== 'string' || !/^(?:off|(?:extension|upload|online|translation):[a-f0-9]{64})$/.test(choice))
    throw new ApiFailure(400, 'invalid-subtitle-choice');
  const previous = db.get('SELECT choice,updated_at FROM subtitle_choices WHERE profile_id=? AND episode_id=?', profile, episodeId);
  const reset = Number(db.settings(profile).subtitleMemoryClearedAt);
  const cleared = Number.isSafeInteger(reset) && reset > 0 ? Math.min(Date.now(),reset) : 0;
  if (migrate && (previous || cleared)) return;
  // Legacy preferences have no timestamp. A preference deliberately selected on another device wins.
  const timestamp = migrate ? new Date(0).toISOString() : new Date(Math.max(Date.now(), cleared+1, previous ? Date.parse(previous.updated_at) + 1 : 0)).toISOString();
  db.run('INSERT OR REPLACE INTO subtitle_choices VALUES(?,?,?,?)', profile, episodeId, choice, timestamp);
}
