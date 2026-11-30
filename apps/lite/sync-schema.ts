export type SyncChange = { key: string; base: number; value: Record<string, unknown> | null };
export const syncSchema: Record<string, { key: string[]; fields: string[]; refs?: Record<string, string> }> = {
  profiles: { key: ['id'], fields: ['id', 'name', 'color', 'kids', 'created_at', 'account_id', 'avatar'] },
  settings: { key: ['id'], fields: ['id', 'value'], refs: { id: 'profiles' } },
  media: { key: ['id'], fields: ['id', 'folder_id', 'title', 'type', 'metadata', 'added_at'] },
  episodes: { key: ['id'], fields: ['id', 'media_id', 'season', 'number', 'title', 'duration', 'thumb'], refs: { media_id: 'media' } },
  source_media: { key: ['media_id'], fields: ['media_id', 'source_id', 'url', 'detail_at'], refs: { media_id: 'media' } },
  source_episodes: { key: ['episode_id'], fields: ['episode_id', 'url'], refs: { episode_id: 'episodes' } },
  source_images: { key: ['id'], fields: ['id', 'url', 'headers'] },
  tmdb_links: { key: ['media_id'], fields: ['media_id', 'kind', 'tmdb_id', 'season', 'status', 'score', 'checked_at'], refs: { media_id: 'media' } },
  progress: { key: ['profile_id', 'episode_id'], fields: ['profile_id', 'episode_id', 'position', 'duration', 'completed', 'updated_at'], refs: { profile_id: 'profiles', episode_id: 'episodes' } },
  watchlist: { key: ['profile_id', 'media_id'], fields: ['profile_id', 'media_id', 'added_at'], refs: { profile_id: 'profiles', media_id: 'media' } },
  lite_work_identity: { key: ['media_id'], fields: ['media_id', 'value'], refs: { media_id: 'media' } },
  lite_episode_identity: { key: ['episode_id'], fields: ['episode_id', 'value'], refs: { episode_id: 'episodes' } },
  title_group_overrides: { key: ['profile_id', 'media_id'], fields: ['profile_id', 'media_id', 'group_id'], refs: { profile_id: 'profiles', media_id: 'media' } },
  lite_catalog_marks: { key: ['media_id'], fields: ['media_id', 'changed_at', 'episodes_updated_at'], refs: { media_id: 'media' } },
  lite_episode_availability: { key: ['episode_id'], fields: ['episode_id', 'withdrawn', 'observed_at'], refs: { episode_id: 'episodes' } },
  continue_visibility: { key: ['profile_id', 'media_id'], fields: ['profile_id', 'media_id', 'hidden', 'updated_at', 'token'], refs: { profile_id: 'profiles', media_id: 'media' } },
  subtitle_choices: { key: ['profile_id', 'episode_id'], fields: ['profile_id', 'episode_id', 'choice', 'updated_at'], refs: { profile_id: 'profiles', episode_id: 'episodes' } }
};
export function syncOrder(key: string) { return Object.keys(syncSchema).indexOf(JSON.parse(key)[0]); }

const versionTwo = new Set(['lite_catalog_marks', 'lite_episode_availability', 'continue_visibility', 'subtitle_choices']);
export const requiresSyncV2 = (table: string) => versionTwo.has(table);

// Ties are deterministic across devices even when their clocks resolve to the same millisecond.
export function compareSyncEvents(table: string, a: Record<string, any>, b: Record<string, any>): number {
  if (table === 'lite_catalog_marks') return a.changed_at - b.changed_at || (a.episodes_updated_at ?? 0) - (b.episodes_updated_at ?? 0);
  if (table === 'lite_episode_availability') return a.observed_at - b.observed_at || a.withdrawn - b.withdrawn;
  const compare = (x: string, y: string) => x === y ? 0 : x > y ? 1 : -1;
  if (table === 'continue_visibility') return compare(a.updated_at, b.updated_at) || compare(a.token, b.token) || a.hidden - b.hidden;
  if (table === 'subtitle_choices') return compare(a.updated_at, b.updated_at) || compare(a.choice, b.choice);
  return 0;
}
