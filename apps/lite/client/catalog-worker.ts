import {validatePreferenceState,trimPreferenceState} from '../../../packages/extensions/src/preferences.js';
import {rebaseShared} from './shared-rebase.js';
import { catalogProviders } from './catalog-providers.js';
import { subtitleMemory } from './subtitle-memory.js';
import { subtitleLibrary } from './subtitle-library.js';
import { claimLegacyOnlineChoice, claimOnlineSubtitle, onlineSubtitleOwners, removeOwnedSubtitle, savedOnlineSubtitles, subtitleChoiceId } from './local-online-subtitles.js';
import { watchlistUpdates } from '../../server/src/watchlist-updates.js';
import { identitySchema, workIdentity, episodeIdentity, restoreIdentities } from './source-identity-sync.js';
import { SourceIdentities } from '../../server/src/source-identity.js';
import { hideContinue, writeViewingProgress, saveSubtitleChoice } from './viewer-state.js';
import { selectPlaybackStream } from './playback-streams.js';
import { subtitleSearchTtl, reuseSubtitleSearch } from './subtitle-cache.js';
import { mergeBackground } from './background-state.js';
import { inlineSubtitle, remoteMediaType, subtitleVtt } from '../../../apps/server/src/remote-media.js';
import './globals.js';
import initSqlJs from 'sql.js';
import { SqliteDatabase } from '../sqlite.js';
import { Store } from '../../../apps/server/src/db.js';
import { Catalog, episodeProgress } from '../../../apps/server/src/catalog.js';
import { Sources } from '../../../apps/server/src/sources.js';
import { TitleGroups } from '../../../apps/server/src/title-groups.js';
import { Franchises } from '../../../apps/server/src/franchise.js';
import { Tmdb } from '../../../apps/server/src/tmdb.js';
import { completion, continueTarget } from '../../../apps/server/src/progress.js';
import { subtitleQuery } from '../../../apps/server/src/subtitle-query.js';
import { playbackMediaType } from '../../../apps/server/src/tmdb.js';
import { subtitleDocument, nextBatch, translatedRanges } from '../../../apps/server/src/translation/subtitle.js';
import { AniSkipClient } from '../../../packages/skip-markers/src/aniskip.js';
import { createHash, randomUUID } from './crypto.js';
import { hash, now, ApiFailure } from '../domain.js';
import { host, hostReply } from './host.js';
import { compatibilityHttp } from './extensions.js';
import type { Account, PlaybackSession, SubtitleTrack } from '@moa/shared';

import { compareSyncEvents, requiresSyncV2, syncSchema } from '../sync-schema.js';
import { applyAvailability, availabilitySchema, episodeAvailability, expireOlderDetail } from './catalog-sync.js';

const SQL = initSqlJs({ locateFile: () => '/runtime/sql-wasm.wasm' });
const primary = Object.fromEntries(Object.entries(syncSchema).map(([table, schema]) => [table, schema.key]));
const order = Object.keys(primary);
let providers: ReturnType<typeof catalogProviders>;
let database: SqliteDatabase, db: Store, catalog: Catalog, sources: Sources, groups: TitleGroups, franchises: Franchises, tmdb: Tmdb;
let actor: Account, config: any, syncState: any, shared: any;
const sessions = new Map<string, PlaybackSession>();
const resumeHydrated = new Set<string>();

let stamp: string | undefined, published: Uint8Array | undefined, sharedBaseline = '', inRequest = false;
let checkpointTimer: ReturnType<typeof setTimeout> | undefined;
function checkpoint() {
  if (inRequest || checkpointTimer) return;
  checkpointTimer = setTimeout(() => { checkpointTimer = undefined; postMessage({type:'checkpoint'}); }, 30);
}
async function initialize(state: any, account: Account, settings: any) {
  const sameAccount = actor?.id === account.id;
  if (sources && sameAccount && state?.stamp && state.stamp === stamp && JSON.stringify(config) === JSON.stringify(settings)) {
    actor = account; config = settings; syncState = state.sync; shared = state.shared; return;
  }
  const previous = database;
  if (sources) { providers.close(); tmdb.close(); await franchises.close(); await sources.close(); }
  actor = account; config = settings;
  const sql = await SQL;
  database = new SqliteDatabase(sql, state?.bytes ? new Uint8Array(state.bytes) : undefined);
  if (sameAccount && published && state?.bytes) mergeBackground(sql, published, previous, database);
  previous?.close();
  db = new Store('', database as any); catalog = new Catalog(db); sources = new Sources(db, catalog); groups = new TitleGroups(catalog);
  db.db.exec('CREATE TABLE IF NOT EXISTS lite_source_runtime(source TEXT PRIMARY KEY,signature TEXT NOT NULL,state TEXT NOT NULL)');
  const signature = (id:string) => {
    const row=db.get('SELECT sha256,preferences FROM source_entries WHERE id=?',id);
    return row?.sha256+':'+createHash('sha256').update(row?.preferences ?? '{}').digest('hex');
  };
  const devicePreferences = (id:string) => JSON.parse(db.get('SELECT state FROM lite_source_runtime WHERE source=? AND signature=?',id,signature(id))?.state ?? '{}');
  sources.saveDevicePreferences = (id,changes) => {
    const updated=trimPreferenceState({...devicePreferences(id),...changes},Object.keys(changes));
    validatePreferenceState(updated);
    db.run('INSERT OR REPLACE INTO lite_source_runtime VALUES(?,?,?)',id,signature(id),JSON.stringify(updated));
  };
  const preferenceCache = new Map<string,Promise<Record<string,any>>>();
  sources.resolvePreferences = async (id,stored) => {
    const {__moaLitePreferenceRef:ref,...changes} = stored;
    const runtime=devicePreferences(id);
    if (typeof ref !== 'string') return {...changes,...runtime};
    const key = id + ':' + ref;
    let task = preferenceCache.get(key);
    if (!task) {
      if (preferenceCache.size >= 100) preferenceCache.clear();
      task = host('api',{path:'/lite/source-preferences',body:{id,ref}}).catch(error=>{preferenceCache.delete(key);throw error;});
      preferenceCache.set(key,task);
    }
    return {...await task,...changes,...runtime};
  };
  // Credentials remain on the server. The original matcher sends requests through this broker.
  tmdb = new Tmdb(db, () => {}, { token: config.tmdb.configured ? 'broker' : undefined, fetch: async (url: any, init?: RequestInit) => {
    const wire = await host('api', { path: '/lite/tmdb', body: { url: String(url) } }, init?.signal ?? undefined);
    return new Response(JSON.stringify(wire.value), { status: wire.status, headers: { 'Content-Type': 'application/json', ...(wire.retryAfter ? { 'Retry-After': wire.retryAfter } : {}) } });
  } });
  providers = catalogProviders(db, catalog, groups, tmdb, Boolean(config.kobis?.configured));
  catalog.metadata = tmdb.enabled;
  franchises = new Franchises(catalog, groups, sources, tmdb);
  syncState = state?.sync ?? { revision: 0, rows: {}, pending: {} };
  shared = state?.shared ?? { revision: 0, value: null };
  db.db.exec(`CREATE TABLE IF NOT EXISTS lite_jobs(id TEXT PRIMARY KEY,profile TEXT NOT NULL,episode TEXT NOT NULL,payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lite_searches(id TEXT PRIMARY KEY,profile TEXT NOT NULL,episode TEXT NOT NULL,payload TEXT NOT NULL,expires INTEGER NOT NULL)`);
  identitySchema(db);
  availabilitySchema(db);
  onlineSubtitleOwners(db);
  database.onWrite = checkpoint;
  sharedBaseline = JSON.stringify(sharedValue());
}
function snapshotRows() {
  const result: Record<string, any> = {};
  const put = (table: string, rows: any[]) => { for (const row of rows) result[JSON.stringify([table, ...primary[table].map(k => row[k])])] = row; };
  for (const table of ['profiles', 'settings', 'progress', 'watchlist', 'title_group_overrides', 'continue_visibility', 'subtitle_choices']) put(table, db.all(`SELECT * FROM ${table}`));
  const media = new Set<string>([...db.all('SELECT media_id FROM watchlist'), ...db.all('SELECT e.media_id FROM progress p JOIN episodes e ON e.id=p.episode_id'), ...db.all('SELECT media_id FROM title_group_overrides'), ...db.all('SELECT media_id FROM continue_visibility'), ...db.all('SELECT e.media_id FROM episodes e JOIN subtitle_choices s ON s.episode_id=e.id')].map(r => r.media_id));
  for (const id of media) {
    put('media', db.all('SELECT * FROM media WHERE id=?', id).map(row => {
      const metadata = JSON.parse(row.metadata);
      const reference = Object.fromEntries(['provider', 'poster', 'backdrop', 'year', 'live', 'adult'].filter(key => metadata[key] !== undefined).map(key => [key, metadata[key]]));
      return { ...row, metadata: JSON.stringify(reference) };
    }));
    put('source_media', db.all('SELECT * FROM source_media WHERE media_id=?', id).map(row => ({ ...row, detail_at: 0 })));
    put('tmdb_links', db.all("SELECT * FROM tmdb_links WHERE media_id=? AND status IN ('manual','off')", id));
    put('lite_catalog_marks', db.all('SELECT * FROM lite_catalog_marks WHERE media_id=?', id));
    const episodes = db.all('SELECT * FROM episodes WHERE media_id=? AND (id IN (SELECT episode_id FROM progress) OR id IN (SELECT episode_id FROM subtitle_choices))', id);
    // Keep one actionable next episode per profile, without inventing viewing history
    // or synchronizing an entire catalogue just to display Continue Watching.
    for (const { profile_id } of db.all('SELECT DISTINCT p.profile_id FROM progress p JOIN episodes e ON e.id=p.episode_id WHERE e.media_id=?', id)) {
      const target = continueTarget(catalog.episodes(id, profile_id), db.get('SELECT type FROM media WHERE id=?', id)?.type === 'movie');
      if (target && !episodes.some(row => row.id === target.episodeId)) {
        const next = db.get('SELECT * FROM episodes WHERE id=?', target.episodeId);
        if (next) episodes.push(next);
      }
    }
    put('episodes', episodes);
    put('lite_episode_availability', episodeAvailability(db, id, episodes));
    const identity = workIdentity(db, id);
    if (identity) put('lite_work_identity', [identity]);
    for (const episode of episodes) put('lite_episode_identity', [episodeIdentity(db, episode.id)]);
    for (const episode of episodes) put('source_episodes', db.all('SELECT * FROM source_episodes WHERE episode_id=?', episode.id));
    const row = db.get('SELECT metadata FROM media WHERE id=?', id);
    const metadata = row && JSON.parse(row.metadata);
    for (const url of [metadata?.poster, metadata?.backdrop, ...episodes.map(row => row.thumb)]) {
      const image = url?.match(/^\/api\/images\/(source-[a-f0-9]+)$/)?.[1];
      if (image) put('source_images', db.all('SELECT * FROM source_images WHERE id=?', image));
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => order.indexOf(JSON.parse(a)[0]) - order.indexOf(JSON.parse(b)[0])));
}
function collectChanges() {
  const rows = snapshotRows();
  for (const key of new Set([...Object.keys(syncState.rows), ...Object.keys(rows), ...Object.keys(syncState.pending)])) {
    const value = rows[key] ?? null, previous = syncState.rows[key];
    if (JSON.stringify(value) !== JSON.stringify(previous?.value ?? null)) syncState.pending[key] = { key, base: previous?.version ?? 0, value };
    else delete syncState.pending[key];
  }
}
function applyRows(rows: Record<string, any>) {
  db.transaction(() => {
    // Parents are inserted before children; deletions run in the reverse order.
    for (const table of order) for (const [key, row] of Object.entries(rows)) {
      const identity = JSON.parse(key); if (identity[0] !== table || !row.value) continue;
      const allowed = new Set(db.all(`PRAGMA table_info(${table})`).map(r => r.name));
      const value = { ...row.value, ...(table === 'profiles' ? { account_id: actor.id } : {}) };
      if (requiresSyncV2(table)) {
        const local = db.get(`SELECT * FROM ${table} WHERE ${primary[table].map(name => name+'=?').join(' AND ')}`, ...identity.slice(1));
        if (local && compareSyncEvents(table, local, value) > 0) continue;
      }
      if (table === 'media') {
        const cached = db.get('SELECT metadata FROM media WHERE id=?', value.id);
        // Cloud rows hold references only. Keep the device's full source detail cache.
        if (cached) value.metadata = JSON.stringify({ ...JSON.parse(cached.metadata), ...JSON.parse(value.metadata) });
      }
      if (table === 'source_media') {
        const local = db.get('SELECT detail_at FROM source_media WHERE media_id=? AND source_id=? AND url=?', value.media_id, value.source_id, value.url);
        if (local) value.detail_at = local.detail_at;
      }
      if (table === 'source_media' && !db.get('SELECT 1 FROM source_entries WHERE id=?', value.source_id)) {
        const provider = JSON.parse(db.get('SELECT metadata FROM media WHERE id=?', value.media_id)!.metadata).provider;
        db.run('INSERT INTO source_entries(id,repository,entry) VALUES(?,?,?)', value.source_id, 'https://source-unavailable.invalid/', JSON.stringify({ id: value.source_id, name: provider?.name ?? '사용할 수 없는 소스', format: 'mangayomi-js', version: '', itemType: 1 }));
      }
      const columns = Object.keys(value); if (columns.some(k => !allowed.has(k)) || primary[table].some((k, i) => value[k] !== identity[i + 1])) throw new ApiFailure(400, 'invalid-sync');
      const update = columns.filter(k => !primary[table].includes(k));
      db.run(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')}) ON CONFLICT(${primary[table].join(',')}) DO ${update.length ? 'UPDATE SET ' + update.map(k => `${k}=excluded.${k}`).join(',') : 'NOTHING'}`, ...columns.map(k => value[k]));
      if (table === 'lite_episode_availability') applyAvailability(db, value);
      if (table === 'lite_catalog_marks') expireOlderDetail(db, value.media_id, value.changed_at);
    }
    for (const table of [...order].reverse()) for (const [key, row] of Object.entries(rows)) {
      const identity = JSON.parse(key); if (identity[0] !== table || row.value !== null) continue;
      db.run(`DELETE FROM ${table} WHERE ${primary[table].map(k => k + '=?').join(' AND ')}`, ...identity.slice(1));
    }
  });
  restoreIdentities(db);
  for (const [key, row] of Object.entries(rows)) { syncState.rows[key] = row; delete syncState.pending[key]; }
}
function applyShared(value: any) {
  if (!value) return;
  const identities = new SourceIdentities(db);
  db.transaction(() => {
    for (const row of value.sources) { const old = db.get('SELECT * FROM source_entries WHERE id=?', row.id); if (old?.installed_entry) identities.sync(row.id, JSON.parse(old.installed_entry).baseUrl || ''); if (old && ['installed_entry','sha256','preferences','enabled','type','live'].some(key => old[key] !== row[key])) sources.invalidate(row.id); }
    const installed = new Set(value.sources.map((row: any) => row.id));
    for (const row of db.all('SELECT id FROM source_entries WHERE code IS NOT NULL')) if (!installed.has(row.id)) db.run('UPDATE source_entries SET code=NULL,installed_entry=NULL,enabled=0 WHERE id=?', row.id);
    db.run('UPDATE source_repositories SET active=0');
    for (const repo of value.repositories) db.run('INSERT INTO source_repositories(url,active,kind,checked_at,error) VALUES(?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET active=excluded.active,kind=excluded.kind', repo.url, repo.active, repo.kind, repo.checked_at, repo.error);
    for (const row of value.sources) db.run(`INSERT INTO source_entries(id,repository,entry,installed_entry,code,sha256,preferences,enabled,type,live) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET repository=excluded.repository,entry=excluded.entry,installed_entry=excluded.installed_entry,code=excluded.code,sha256=excluded.sha256,preferences=excluded.preferences,enabled=excluded.enabled,type=excluded.type,live=excluded.live`, ...['id', 'repository', 'entry', 'installed_entry', 'code', 'sha256', 'preferences', 'enabled', 'type', 'live'].map(k => row[k]));
    for (const row of value.sources) if (db.get('SELECT 1 FROM source_address_state WHERE source_id=?', row.id)) identities.sync(row.id, JSON.parse(row.installed_entry || row.entry).baseUrl || '');
    db.run('DELETE FROM source_backups');
    for (const row of value.backups ?? []) if (installed.has(row.source_id)) db.run('INSERT INTO source_backups VALUES(?,?,?,?,?)', row.source_id, row.entry, row.code, row.sha256, row.preferences);
    db.run('DELETE FROM lite_source_runtime WHERE source NOT IN (SELECT id FROM source_entries WHERE code IS NOT NULL)');
    db.saveDefaultNavigation(value.navigation ?? null);
  });
}
function sharedValue() { return { repositories: db.all('SELECT * FROM source_repositories WHERE active=1'), sources: db.all('SELECT * FROM source_entries WHERE code IS NOT NULL'), backups: db.all('SELECT * FROM source_backups'), navigation: db.defaultNavigation() }; }
async function withMetadata<T extends { items: { id: string }[] }>(page: T, pid: string): Promise<T> {
  const ids = page.items.map(card => card.id).filter(id => !db.get('SELECT 1 FROM tmdb_links WHERE media_id=?', id));
  if (!tmdb.enabled || !ids.length) return page;
  await tmdb.ensure(ids, 1500);
  return { ...page, items: page.items.map(card => {
    const row = db.get('SELECT * FROM media WHERE id=?', card.id);
    return row ? { ...catalog.card(row, pid), ...('sourceCount' in card ? { sourceCount: card.sourceCount } : {}) } : card;
  }) };
}
const profileView = (r: any) => ({ id: r.id, name: r.name, color: r.color, kids: !!r.kids, createdAt: r.created_at, avatar: r.avatar });
function validateProfile(body: any, required = false) {
  if (!body || Object.keys(body).some(key => !['name', 'color', 'kids', 'avatar'].includes(key)) || required && body.name === undefined || body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200) || body.color !== undefined && !['red', 'blue', 'green', 'amber', 'violet', 'teal'].includes(body.color) || body.kids !== undefined && typeof body.kids !== 'boolean' || body.avatar !== undefined && body.avatar !== null && (typeof body.avatar !== 'string' || body.avatar.length > 64 || !/^[a-z]+-[0-9]{1,2}$/.test(body.avatar))) throw new ApiFailure(400, 'invalid-profile');
}
function profile(id: string | null) { if (!id || !db.get('SELECT 1 FROM profiles WHERE id=? AND account_id=?', id, actor.id)) throw new ApiFailure(401, 'profile-required'); return id; }
function admin() { if (actor.role !== 'admin') throw new ApiFailure(403, 'admin-required'); }
function episode(id: string) { const row = db.get('SELECT e.*,m.title AS original_title,m.type FROM available_episodes e JOIN media m ON m.id=e.media_id WHERE e.id=?', id); if (!row) throw new ApiFailure(404, 'episode-not-found'); return row; }
function normalizedSubtitle(content: string, format: string) { return host('api', { path: '/lite/convert', body: { content, format } }); }
function track(content: string, format: 'ass' | 'vtt', extra: any, identity = content): any {
  return { ...extra, choiceId: subtitleChoiceId(extra.source,format,identity), format, __content: content };
}
function onlineTrack(row: Record<string, any>, selected = false) {
  return track(row.content, row.format, { id: row.id, label: row.creator_name + ' · 한국어', lang:'ko', source:'online',
    provenance:{creatorName:row.creator_name,sourceUrl:row.source_url}, ...(selected && {default:true}) });
}
function jobView(record: any) {
  const doc = subtitleDocument(record.content, record.format);
  return { id: record.id, episodeId: record.episode, state: record.state, revision: record.revision, partial: record.state !== 'completed', done: Object.keys(record.output).length, total: doc.lines.length, model: record.model, cached: !!record.cached, error: record.error, translatedRanges: translatedRanges(doc.lines, record.output),
    ...(Object.keys(record.output).length ? { track: track(doc.render(record.output, record.state !== 'completed'), doc.format, { id: record.id, label: '한국어 · AI 번역', lang: 'ko', source: 'translation', default: true }, record.digest) } : {}) };
}
function getJob(id: string, pid: string) { const row = db.get('SELECT payload FROM lite_jobs WHERE id=? AND profile=?', id, pid); if (!row) throw new ApiFailure(404, 'translation-job-not-found'); return JSON.parse(row.payload); }
function saveJob(job: any) { db.run('INSERT OR REPLACE INTO lite_jobs VALUES(?,?,?,?)', job.id, job.profile, job.episode, JSON.stringify(job)); }
async function startJob(id: string, pid: string, body: any) {
  episode(id);
  if (!config.translation.configured) throw new ApiFailure(400, 'translation-not-configured');
  if (!config.translation.enabled) throw new ApiFailure(409, 'translation-disabled');
  const value = await normalizedSubtitle(body.content, body.format), doc = subtitleDocument(value.content, value.format);
  if (!doc.lines.length) throw new ApiFailure(400, 'translation-invalid-subtitle');
  const endpoint = JSON.stringify([config.translation.provider ?? 'gemini', config.translation.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta']);
  const standard = endpoint === JSON.stringify(['gemini','https://generativelanguage.googleapis.com/v1beta']);
  const digest = hash(value.content + config.translation.model + (standard ? '' : endpoint));
  const old = db.all('SELECT payload FROM lite_jobs WHERE episode=? AND profile=?', id, pid).map(r => JSON.parse(r.payload)).find(r => r.digest === digest);
  if (old?.state === 'completed') { old.cached = true; return jobView(old); }
  const job = { id: old?.id ?? randomUUID(), episode: id, profile: pid, content: value.content, format: value.format, digest, endpoint, model: config.translation.model, state: 'queued', output: old?.output ?? {}, startAt: body.startAt ?? 0, sourceLanguage: body.sourceLanguage ?? '', revision: (old?.revision ?? 0) + 1, attempts: 0 };
  saveJob(job); return jobView(job);
}
async function playback(pid: string, body: any): Promise<PlaybackSession> {
  const ep = episode(body.episodeId); catalog.kids.assert(ep.media_id, pid);
  const visibility = db.get('SELECT token FROM continue_visibility WHERE profile_id=? AND media_id=? AND hidden=1', pid, ep.media_id);
  const videos = await sources.videos(body.episodeId).catch(error => {
    if (error?.message === 'source_browser_unavailable' || error?.statusCode < 500) throw error;
    throw new ApiFailure(502, 'source-video-extraction-failed');
  });
  const { item, streamId, streams } = selectPlaybackStream(videos, body.streamId, db.settings(pid).preferredQuality);
  const detail = catalog.detail(ep.media_id, pid), list = detail.seasons.flatMap(s => s.episodes), next = list[list.findIndex(e => e.id === ep.id) + 1];
  const live = !!sources.row(sources.remoteEpisode(ep.id)!.source_id).live;
  const subtitles: any[] = [];
  for (const [i, sub] of (item.subtitles ?? []).entries()) {
    if (i >= 32 || /\.m3u8(?:\?|$)/i.test(sub.file)) continue;
    try {
      let converted;
      if (!/^https:\/\//i.test(sub.file)) {
        if (new TextEncoder().encode(sub.file).length > 1024 * 1024) continue;
        converted = inlineSubtitle(sub.file);
      } else {
        const content = (await compatibilityHttp({ url: sub.file, headers: item.headers ?? {} }, AbortSignal.timeout(15000), [], 1024 * 1024)).bytes.toString('utf8');
        const format = /\.(ass|ssa)(?:\?|$)/i.test(sub.file) ? 'ass' : /\.smi(?:\?|$)/i.test(sub.file) ? 'smi' : 'vtt';
        converted = format === 'vtt' ? {content:subtitleVtt(content),format:'vtt'} : await normalizedSubtitle(content, format);
      }
      subtitles.push(track(converted.content, converted.format, { id: `extension-${i}`, label: sub.label || `자막 ${i + 1}`, source: 'extension', ...(!Object.keys(item.headers ?? {}).length && /^https:.*\.vtt(?:[?#]|$)/i.test(sub.file) ? {receiverUrl: sub.file} : {}), lang: /한국|korean|\bko\b/i.test(sub.label ?? '') ? 'ko' : undefined }));
    } catch { /* A failing optional subtitle must not prevent playback. */ }
  }
  const memory = subtitleMemory(db,pid);
  for (const row of savedOnlineSubtitles(db,groups,pid,ep.id)) subtitles.push(onlineTrack(row));
  for (const row of db.all('SELECT payload FROM lite_jobs WHERE episode=? AND profile=?', ep.id, pid)) { const view = jobView(JSON.parse(row.payload)); if (view.track) subtitles.push(view.track); }
  const progress = list.find(episode => episode.id === ep.id)?.progress;
  const savedPosition = !progress?.completed ? progress?.position ?? 0 : 0;
  const session: PlaybackSession = { sessionId: randomUUID(), episodeId: ep.id, mediaId: detail.id, mediaTitle: detail.title, mediaType: playbackMediaType(db, detail.id, detail.type), episodeTitle: ep.title, episodeLabel: `S${ep.season}:E${ep.number}`, mode: 'direct', ...(item.url.startsWith('data:') && item.originalUrl ? { originalUrl: item.originalUrl } : {}), url: item.url, mime: remoteMediaType(item.url), headers: item.headers ?? {}, transport: 'direct', live, duration: ep.duration || 0, streams, streamId, startPosition: live ? 0 : body.startPosition ?? savedPosition, resumeFromHistory: !live && body.startPosition == null && savedPosition > 0, subtitles, audioTracks: [], next: !live && next ? { episodeId: next.id, title: detail.title, label: next.title, thumb: next.thumb } : null };
  if (item.edl) {
    const video = item.edl.streams.find(stream => stream.type !== 'audio')!;
    const audio = item.edl.streams.filter(stream => stream.type === 'audio');
    session.audioTracks = audio.map((stream,index) => ({id: String(index), label: stream.label || `음성 ${index+1}`, default: index === 0}));
    const selected = body.audioTrackId === undefined ? 0 : session.audioTracks.findIndex(track => track.id === body.audioTrackId);
    if (selected < 0) throw new ApiFailure(400,'audio-track-not-found');
    session.edl = {kind: item.edl.kind, streams: [video, ...(audio[selected] ? [audio[selected]] : [])]};
  }
  if (!live) session.continueVisibility = { token: visibility?.token ?? null, startPosition: session.startPosition };
  session.subtitleMemory = {cutoff: memory.cutoff, cleared: memory.cleared};
  session.subtitleChoiceId = db.get('SELECT choice FROM subtitle_choices WHERE profile_id=? AND episode_id=?', pid, ep.id)?.choice;
  sessions.set(session.sessionId, session); return session;
}
async function dispatch(path: string, method: string, body: any, pid: string | null): Promise<any> {
  const url = new URL(path, 'https://moa-lite.invalid'), p = url.pathname, q = Object.fromEntries(url.searchParams);
  const parts = p.split('/').filter(Boolean).map(decodeURIComponent), id = parts[1];
  if (p === '/profiles') {
    if (method === 'POST') {
      validateProfile(body, true);
      const count = db.get('SELECT COUNT(*) AS n FROM profiles')!.n; if (count >= 5) throw new ApiFailure(409, 'profile-limit');
      const uuid = randomUUID(); db.run('INSERT INTO profiles VALUES(?,?,?,?,?,?,?)', uuid, body.name.trim(), body.color ?? ['red','blue','green','amber','violet'][count], +!!body.kids, now(), actor.id, body.avatar ?? null);
      const nav = db.defaultNavigation(); if (nav) db.run('INSERT INTO settings VALUES(?,?)', uuid, JSON.stringify({ navigation: db.availableNavigation(nav) }));
      return profileView(db.get('SELECT * FROM profiles WHERE id=?', uuid));
    }
    return db.all('SELECT * FROM profiles WHERE account_id=? ORDER BY created_at,id', actor.id).map(profileView);
  }
  if (parts[0] === 'profiles' && id) {
    const old = db.get('SELECT * FROM profiles WHERE id=? AND account_id=?', id, actor.id); if (!old) throw new ApiFailure(404, 'profile-not-found');
    if (method === 'DELETE') { db.run('DELETE FROM lite_jobs WHERE profile=?', id); db.run('DELETE FROM profiles WHERE id=?', id); return; }
    if (method === 'PATCH') { validateProfile(body); db.run('UPDATE profiles SET name=?,color=?,kids=?,avatar=? WHERE id=?', body.name?.trim() ?? old.name, body.color ?? old.color, body.kids === undefined ? old.kids : +!!body.kids, body.avatar === undefined ? old.avatar : body.avatar, id); return profileView(db.get('SELECT * FROM profiles WHERE id=?', id)); }
  }
  if (p === '/source-repositories') { if (method === 'DELETE') { admin(); return sources.removeRepository(body.url); } return sources.repositories(); }
  if (p === '/sources') return sources.list();
  if (p === '/sources/refresh') { admin(); if (body.kind && body.kind !== 'mangayomi-js') throw new ApiFailure(400, 'compatibility_feature_unsupported'); return sources.refresh(body.url, 'mangayomi-js'); }
  if (p === '/sources/remove' || parts[0] === 'sources' && method === 'DELETE') { admin(); const result=await sources.remove(body.ids ?? [id]); db.run('DELETE FROM lite_source_runtime WHERE source NOT IN (SELECT id FROM source_entries WHERE code IS NOT NULL)'); return result; }
  if (p === '/admin/cache-stats') { admin(); return sources.stats.snapshot(); }
  if (p === '/network') return { defaultProxy: '', revision: 0 };
  if (p === '/admin/default-navigation' && method === 'GET') { admin(); return { navigation: db.defaultNavigation() }; }
  const prof = profile(pid);
  if (p === '/subtitle-memory' && ['GET','PATCH','DELETE'].includes(method)) return subtitleMemory(db,prof,method,body?.days);
  if (parts[0] === 'subtitle-library') return subtitleLibrary(db,prof,mediaId => catalog.kids.assert(mediaId,prof),parts,method,jobView);
  if (p.startsWith('/lite/plugin-data/') && method === 'POST') return providers.plugin(parts.slice(2).join('/'), prof, body);
  if (p === '/recommendations' && method === 'GET') {
    if (db.settings(prof).recommendationsEnabled !== false && tmdb.enabled) await providers.feedback(prof, 'read');
    return providers.recommendations.get(prof);
  }
  if (parts[0] === 'recommendations' && id === 'dismissals') {
    if (!parts[2] && method === 'DELETE') return providers.feedback(prof,'reset');
    if (parts[2] && ['PUT','DELETE'].includes(method)) return providers.feedback(prof,method === 'DELETE' ? 'undo' : 'dismiss',parts[2]);
    throw new ApiFailure(400,'invalid-recommendation');
  }
  if (p === '/discovery/random' && method === 'GET') {
    const rows = db.all(`SELECT m.id FROM media m JOIN source_media sm ON sm.media_id=m.id
      JOIN source_entries se ON se.id=sm.source_id AND se.enabled=1 AND se.live=0 WHERE m.id != ? ORDER BY random() LIMIT 100`, q.exclude ?? '');
    const ids = catalog.kids.filter(rows,prof).map(r=>r.id);
    const resolved = groups.resolve(q.exclude ? [q.exclude,...ids] : ids, prof);
    return resolved.filter(card=>card.id !== q.exclude && !card.groupMemberIds?.includes(q.exclude)).slice(0,12);
  }
  if (parts[0] === 'sources' && id) {
    const action = parts[2];
    if (action === 'prefetch') {
      admin();
      const row = db.get('SELECT enabled,live FROM source_entries WHERE id=?', id);
      if (!row?.enabled || row.live) throw new ApiFailure(400,'source-ineligible');
      await sources.browse(id,prof,'popular',1,'');
      return {checked:true};
    }
    if (action === 'browse') {
      const mode = body.mode ?? q.mode ?? 'popular';
      const page = await sources.browse(id, prof, mode, body.page ?? Number(q.page ?? 1), body.q ?? q.q ?? '', body.selection);
      // Search renders the existing card metadata without probing every unmatched title.
      return mode === 'search' ? page : withMetadata(page, prof);
    }
    if (action === 'filters') return sources.capabilities(id);
    if (action === 'preferences') { if (method === 'PATCH') admin(); return sources.preferences(id, method === 'PATCH' ? body : undefined); }
    admin();
    if (action === 'install') return sources.install(id);
    if (action === 'rollback') return sources.rollback(id);
    if (action === 'check') return sources.diagnose(id, prof);
    if (action === 'removal-impact') return sources.removalImpact([id]);
    if (method === 'PATCH') return sources.configure(id, body);
  }
  if (p === '/admin/default-navigation') { admin(); const nav = body.fromProfile ? db.settings(prof).navigation ?? null : body.navigation; db.saveDefaultNavigation(nav); return { navigation: nav }; }
  if (p === '/settings' && method === 'PATCH' && Object.hasOwn(body, 'nextEpisodeLeadSeconds')) {
    const lead = body.nextEpisodeLeadSeconds;
    if (!Number.isInteger(lead) || lead < 0 || lead > 600) throw new ApiFailure(400, 'invalid-next-episode-lead');
  }
  if (p === '/settings') { if (method === 'PATCH') db.run('INSERT OR REPLACE INTO settings VALUES(?,?)', prof, JSON.stringify({ ...db.settings(prof), ...body, hardwareTranscoding: false })); return { ...db.settings(prof), hardwareTranscoding: false }; }
  if (method === 'PUT' && parts[0] === 'home' && id === 'continue' && parts[3] === 'hidden') {
    const mediaId = parts[2];
    if (!db.get('SELECT id FROM media WHERE id=?', mediaId)) throw new ApiFailure(404, 'media-not-found');
    catalog.kids.assert(mediaId, prof);
    return hideContinue(db, groups, prof, mediaId, q);
  }
  if (p === '/home') {
    // Older devices synced only watched episodes. Repair at most three recent
    // incomplete catalogues once per worker lifetime; failures leave the existing home data available.
    const repair = q.cached === '1' ? [] : db.all(`SELECT e.media_id, MAX(p.updated_at) AS updated FROM progress p
      JOIN episodes e ON e.id=p.episode_id JOIN source_media s ON s.media_id=e.media_id
      WHERE p.profile_id=? AND s.detail_at=0 AND p.completed=1
      GROUP BY e.media_id ORDER BY updated DESC LIMIT 3`, prof)
      .filter(row => !resumeHydrated.has(actor.id + ":" + prof + ":" + row.media_id) && !continueTarget(catalog.episodes(row.media_id, prof)))
      .filter(row => { try { catalog.kids.assert(row.media_id, prof); return db.get('SELECT type FROM media WHERE id=?', row.media_id)?.type !== 'movie'; } catch { return false; } });
    for (const row of repair) resumeHydrated.add(actor.id + ":" + prof + ":" + row.media_id);
    await Promise.allSettled(repair.map(row => sources.detail(row.media_id)));

    const read = () => catalog.home(prof, q.type as any, q.providers?.split(','), q.continueScope as any, q.watchlistScope as any, q.titleGrouping === 'false' ? undefined : (recent, candidates) => groups.continueWatching(recent, candidates, prof));
    let home = read();
    const ids = home.rows.flatMap(row => row.items.map(card => card.id)).filter(id => !db.get('SELECT 1 FROM tmdb_links WHERE media_id=?', id));
    if (!q.cached && tmdb.enabled && ids.length) { await tmdb.ensure([...new Set(ids)], 1500, 'background'); home = read(); }
    return { ...home, rows: home.rows.map(r => r.kind === 'watchlist' && q.titleGrouping !== 'false' ? { ...r, items: groups.saved(prof, r.items.map(c => c.id)) } : r) };
  }
  if (p === '/media') { let cards = catalog.cards(prof, q.type as any); if (q.provider) cards = cards.filter(c => c.provider.id === q.provider); if (q.genre) cards = cards.filter(c => c.genres?.includes(q.genre)); if (q.sort === 'title') cards.sort((a,b) => a.title.localeCompare(b.title,'ko')); if (q.sort === 'year') cards.sort((a,b) => (b.year ?? 0) - (a.year ?? 0)); return catalog.page(cards, Number(q.page ?? 1)); }
  if (p === '/media/popular') return groups.popular(body.lists, prof);
  if (p === '/media/groups/resolve') return groups.resolve(body.ids, prof, body.query);
  if (p === '/media/groups/candidates') return groups.candidates(q.q ?? '', prof);
  if (parts[0] === 'media' && id) {
    if (parts[2] === 'trailers') {
      catalog.kids.assert(id,prof);
      const detail = catalog.detail(id,prof);
      const trailers = detail.trailers ?? (detail.trailer ? [detail.trailer] : []);
      if (!config.youtube?.configured || !trailers.length) return { trailers, checked:false };
      return host('api',{path:'/lite/trailer-check',body:{trailers}});
    }
    if (parts[2] === 'group') return method === 'PATCH' ? groups.change(id, prof, body.action, body.otherId) : groups.group(id, prof);
    if (parts[2] === 'franchise') {
      let result = franchises.get(id, prof);
      const until = Date.now() + 13000;
      while (!result.complete && Date.now() < until) { await new Promise(resolve => setTimeout(resolve, 50)); result = franchises.get(id, prof); }
      return result;
    }
    if (parts[2] === 'metadata') return parts[3] === 'search' ? catalog.kids.candidates(await tmdb.search(q.q), prof) : tmdb.change(id, body);
    catalog.kids.assert(id, prof);
    if (parts[2] === 'refresh' && method === 'POST') {
      const errors: string[] = [];
      try { await sources.detail(id, true); } catch { errors.push('source'); }
      return { detail: catalog.detail(id, prof), errors };
    }
    if (q.cached === '1') return catalog.detail(id, prof);
    const cached = db.get('SELECT 1 FROM source_episode_snapshots WHERE media_id=?', id);
    await sources.detail(id);
    await tmdb.ensureDetail(id, cached ? 0 : 5000, true);
    return { ...catalog.detail(id, prof), refreshing: sources.detailRefreshing(id) };
  }
  if (p === '/metadata/status') return { tmdb: tmdb.enabled };
  if (p === '/genres') return [...new Set(catalog.cards(prof, q.type as any).flatMap(c => c.genres ?? []))].sort();
  if (p === '/search') return catalog.search(prof, q.q ?? '');
  if (p === '/watchlist/refresh-one') {
    db.db.exec('CREATE TABLE IF NOT EXISTS lite_watchlist_refresh(media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE, attempted INTEGER NOT NULL)');
    const now = Date.now();
    const rows = db.all(`SELECT m.id,MAX(p.updated_at) AS watched FROM watchlist w JOIN media m ON m.id=w.media_id
      JOIN source_media sm ON sm.media_id=m.id JOIN source_entries s ON s.id=sm.source_id
      JOIN episodes e ON e.media_id=m.id JOIN progress p ON p.episode_id=e.id AND p.profile_id=w.profile_id
      LEFT JOIN lite_watchlist_refresh r ON r.media_id=m.id
      WHERE w.profile_id=? AND m.type!='movie' AND s.live=0 AND s.enabled=1 AND (p.position>0 OR p.completed=1)
      AND sm.detail_at<? AND COALESCE(r.attempted,0)<? GROUP BY m.id ORDER BY watched DESC,m.id LIMIT 20`,prof,now-6*3600_000,now-30*60_000);
    const candidate = catalog.kids.filter(rows,prof)[0];
    if (!candidate) return {checked:false};
    db.run('INSERT OR REPLACE INTO lite_watchlist_refresh VALUES(?,?)',candidate.id,now);
    await sources.detail(candidate.id).catch(()=>{});
    return {checked:true};
  }
  if (p === '/watchlist') return watchlistUpdates(db, groups.saved(prof), prof, q.sort);
  if (parts[0] === 'watchlist' && parts[2] === 'group') {
    if (!q.savedEdition) throw new ApiFailure(400, 'missing-saved-edition');
    if (method === 'GET') {
      const members = groups.savedMembers(prof, id, q.savedEdition);
      return { grouped: Boolean(members), inWatchlist: members ? members.length > 0 : Boolean(db.get('SELECT 1 FROM watchlist WHERE profile_id=? AND media_id=?', prof, id)) };
    }
    if (method !== 'PUT' && method !== 'DELETE') throw new ApiFailure(405, 'method-not-allowed');
    return groups.changeSaved(prof, id, q.savedEdition, method === 'PUT');
  }
  if (parts[0] === 'watchlist' && parts.length === 2) {
    catalog.kids.assert(id, prof);
    if (method === 'GET') return { grouped: false, inWatchlist: Boolean(db.get('SELECT 1 FROM watchlist WHERE profile_id=? AND media_id=?', prof, id)) };
    if (method === 'PUT') db.run('INSERT OR IGNORE INTO watchlist VALUES(?,?,?)', prof, id, now());
    else if (method === 'DELETE') db.run('DELETE FROM watchlist WHERE profile_id=? AND media_id=?', prof, id);
    else throw new ApiFailure(405, 'method-not-allowed');
    return;
  }
  if (p === '/history') {
    if (q.groupHistory !== undefined && !['true', 'false'].includes(q.groupHistory)) throw new ApiFailure(400, 'invalid-request');
    return catalog.history(prof, Number(q.page ?? 1), q.groupHistory === undefined ? undefined : q.groupHistory === 'true');
  }
  if (parts[0] === 'history' && id === 'media' && parts[2] && method === 'DELETE') { db.run('DELETE FROM progress WHERE profile_id=? AND episode_id IN (SELECT id FROM episodes WHERE media_id=?)', prof, parts[2]); return; }
  if (parts[0] === 'history') { db.run('DELETE FROM progress WHERE profile_id=? AND episode_id=?', prof, id); return; }
  if (p === '/progress') {
    const ep = episode(body.episodeId); catalog.kids.assert(ep.media_id, prof); if (!Number.isFinite(body.position) || body.position < 0 || !Number.isFinite(body.duration) || body.duration <= 0) throw new ApiFailure(400, 'invalid-progress');
    const position = Math.min(body.position, body.duration);
    writeViewingProgress(db, prof, ep.media_id, ep.id, position, body.duration, completion(position, body.duration), body.continueVisibility);
    return episodeProgress(db.get('SELECT * FROM progress WHERE profile_id=? AND episode_id=?', prof, body.episodeId)!);
  }
  if (p === '/playback') return playback(prof, body);
  if (parts[0] === 'playback') { if (method === 'DELETE') sessions.delete(id); return; }
  if (parts[0] === 'episodes') {
    const ep = episode(id); catalog.kids.assert(ep.media_id, prof);
    if (parts[2] === 'context') return { mediaId: ep.media_id, season: ep.season, number: ep.number };
    if (parts[2] === 'markers') {
      if (q.sessionId && sessions.get(q.sessionId)?.episodeId !== id) throw new ApiFailure(409, 'playback-session-expired');
      const duration = Number(q.duration);
      if (!Number.isFinite(duration) || duration < 60 || duration > 86400) return { markers: null, status: 'unavailable' };
      if (playbackMediaType(db, ep.media_id, ep.type) !== 'anime') {
        if (!q.sessionId || db.settings(prof).generalSkipEnabled === false) return {markers:null,status:'unsupported'};
        const markers = await providers.markers.get(id,q.sessionId,duration);
        return {markers,status:markers?'ready':'unavailable'};
      }
      const query = subtitleQuery(db, ep);
      const api = new AniSkipClient({ cache: {
        get: async (key: string) => { const row = db.get('SELECT * FROM enrichment_cache WHERE key=?', key); return row ? { value: JSON.parse(row.payload), expiresAt: row.expires_at } : undefined; },
        set: async (key: string, entry: any) => { db.run('INSERT OR REPLACE INTO enrichment_cache VALUES(?,?,?)', key, JSON.stringify(entry.value), entry.expiresAt); }
      }, fetch: async (url: any, init?: RequestInit) => {
        const wire = await compatibilityHttp({ url: String(url), method: init?.method, headers: init?.headers, body: init?.body }, init?.signal ?? AbortSignal.timeout(8000));
        return new Response(wire.bytes.toString('utf8'), { status: wire.statusCode, headers: { 'Content-Type': wire.contentType } });
      } });
      try { return { markers: (await api.lookup({ title: query.title, aliases: query.aliases.slice(0, 3), season: query.season, episodeNumber: query.episode, episodeLength: duration })).markers }; }
      catch { return { markers: null }; }
    }
    if (parts[2] === 'subtitles') {
      if (parts[3] === 'choice' && method === 'PUT') {
        catalog.kids.assert(ep.media_id, prof);
        db.transaction(() => {
          saveSubtitleChoice(db,prof,ep.id,body.choice,body.migrate === true);
          claimLegacyOnlineChoice(db,prof,ep.id,body.choice);
        });
        return;
      }
      if (parts[3] === 'translate') return startJob(id, prof, body);
      if (parts[3] === 'translations') return db.all('SELECT payload FROM lite_jobs WHERE episode=? AND profile=?', id, prof).map(r => jobView(JSON.parse(r.payload)).track).filter(Boolean);
      const { refresh: _refresh, ...searchQuery } = q;
      const override = { ...searchQuery, ...(q.season !== undefined ? { season: Number(q.season) } : {}), ...(q.episode !== undefined ? { episode: Number(q.episode) } : {}), ...(q.episodeOffset !== undefined ? { episodeOffset: Number(q.episodeOffset) } : {}) };
      const query = subtitleQuery(db, ep, override as any);
      if (parts[3] === 'jimaku') {
        if (parts[4] === 'translate') { const value = await host('api', { path: '/lite/jimaku/file', body }); return startJob(id, prof, { ...value, startAt: body.startAt }); }
        return host('api', { path: '/lite/jimaku', body: { ...query, type: ep.type } });
      }
      if (parts[3] === 'online') {
        if (method === 'POST') {
          const row = db.get('SELECT * FROM lite_searches WHERE id=? AND profile=? AND episode=? AND expires>?', body.searchId, prof, id, Date.now());
          const saved = row && JSON.parse(row.payload);
          const local = savedOnlineSubtitles(db,groups,prof,id);
          if (saved?.localIds) {
            const selected = local.find(row => row.id === body.candidateId && saved.localIds.includes(row.id));
            if (!selected) throw new ApiFailure(409, 'subtitle-search-expired');
            return onlineTrack(selected,true);
          }
          const candidate = (Array.isArray(saved) ? saved : saved?.result?.candidates)?.find((c: any) => c.id === body.candidateId);
          if (!candidate) throw new ApiFailure(409, 'subtitle-search-expired');
          const choice = subtitleChoiceId('online',candidate.format,candidate.content);
          const existing = local.find(row => row.choice_id === choice);
          if (existing) return onlineTrack(existing,true);
          let applied: Record<string, any> | undefined;
          db.transaction(() => {
            const digest = hash(candidate.content);
            db.run('INSERT OR IGNORE INTO online_subtitles VALUES(?,?,?,?,?,?,?,?,?)',randomUUID(),id,candidate.creatorName,candidate.sourceUrl,
              candidate.format,candidate.content,digest,randomUUID(),Date.now());
            applied = db.get('SELECT * FROM online_subtitles WHERE episode_id=? AND creator_name=? AND content_hash=?',id,candidate.creatorName,digest);
            if (!applied) throw new ApiFailure(500,'subtitle-save-failed');
            claimOnlineSubtitle(db,prof,applied.id,choice);
          });
          return onlineTrack(applied!,true);
        }
        const queryKey = JSON.stringify([5, query]);
        db.run('DELETE FROM lite_searches WHERE expires<=?', Date.now());
        const previous = db.get('SELECT * FROM lite_searches WHERE profile=? AND episode=? AND expires>? ORDER BY expires DESC LIMIT 1', prof, id, Date.now());
        const saved = previous && JSON.parse(previous.payload);
        // Short cooldown for failures, longer reuse for successful searches.
        // Explicit retries bypass both, without changing the title identity.
        const local = q.refresh === '1' || Object.keys(override).length ? [] : savedOnlineSubtitles(db,groups,prof,id);
        const localIds = local.map(row => row.id);
        const sameLocal = local.length && saved?.queryKey === queryKey && JSON.stringify(saved.localIds) === JSON.stringify(localIds);
        const cached = !local.length && previous && reuseSubtitleSearch(saved, queryKey, q.refresh === '1');
        const candidates = local.map(row => ({id:row.id,creatorName:row.creator_name,sourceUrl:row.source_url,format:row.format,
          filename:'저장된 자막.' + row.format,matchedEpisode:query.episode,confidence:1}));
        const response = local.length ? {candidates,partial:false,issues:[]} : cached ? saved.result : await host('api', { path: '/lite/subtitles', body: query });
        // Accept a response from the previous deployment during rolling updates.
        const result = Array.isArray(response) ? { candidates: response, partial: false, issues: [] } : response;
        const searchId = cached || sameLocal ? previous!.id : randomUUID(), expiresAt = cached || sameLocal ? previous!.expires : Date.now() + (local.length ? 5*60_000 : subtitleSearchTtl(result));
        if (!cached && !sameLocal) db.run('INSERT INTO lite_searches VALUES(?,?,?,?,?)', searchId, prof, id, JSON.stringify(local.length ? {queryKey,localIds} : {queryKey,result}), expiresAt);
        let cacheBytes = 0, cacheEntries = 0;
        for (const entry of db.all('SELECT id,length(CAST(payload AS BLOB)) AS bytes FROM lite_searches ORDER BY rowid DESC')) {
          cacheBytes += entry.bytes;
          if (++cacheEntries > 16 || cacheBytes > 8 * 1024 * 1024) db.run('DELETE FROM lite_searches WHERE id=?', entry.id);
        }
        return { searchId, expiresAt, query, resolvedTitle: query.title, partial: result.partial, issues: result.issues,
          autoApply: !query.warnings.length, candidates: result.candidates.map(({ content: _content, ...c }: any) => c) };
      }
      if (method === 'DELETE') { removeOwnedSubtitle(db,prof,id,parts[3]); return; }
    }
  }
  if (parts[0] === 'translations') { const job = getJob(id, prof); if (method === 'DELETE') job.state = 'cancelled'; if (parts[2] === 'priority') job.startAt = body.startAt; if (method !== 'GET') { job.revision++; saveJob(job); return; } return jobView(job); }
  if (p === '/lite/job/next') {
    const job = getJob(body.id, prof); if (['cancelled','failed','completed'].includes(job.state)) return null;
    const doc = subtitleDocument(job.content, job.format), batch = nextBatch(doc.lines, job.output, job.startAt, config.translation.batchSize);
    if (!batch.length) { job.startAt = 0; }
    const lines = batch.length ? batch : nextBatch(doc.lines, job.output, 0, config.translation.batchSize);
    if (!lines.length) { job.state = 'completed'; saveJob(job); return null; }
    job.state = 'running'; job.revision++; saveJob(job);
    return { lines, model:job.model, endpoint:job.endpoint, context: { title: episode(job.episode).original_title, sourceLanguage: job.sourceLanguage }, interval: config.translation.requestIntervalMs, retryCount: config.translation.retryCount, keyCount: config.translation.keys?.length ?? 1 };
  }
  if (p === '/lite/job/commit') {
    const job = getJob(body.id, prof); if (job.state === 'cancelled') return null;
    if (body.error) { job.error = body.error; job.state = 'failed'; }
    else { Object.assign(job.output, body.output); job.state = Object.keys(job.output).length >= subtitleDocument(job.content, job.format).lines.length ? 'completed' : 'running'; }
    job.revision++; saveJob(job); return jobView(job);
  }
  throw new ApiFailure(404, 'not-found');
}
function decorate(value: any): any {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decorate);
  const output: any = {};
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === 'string' && field.startsWith('/api/images/')) {
      const image = db.get('SELECT * FROM source_images WHERE id=?', field.split('/').pop()!);
      output[key] = image ? { __image: { url: image.url, headers: JSON.parse(image.headers) } } : undefined;
    } else output[key] = decorate(field);
  }
  return output;
}
let queue: Promise<void> = Promise.resolve();
self.onmessage = ({ data }) => {
  if (data.type === 'host-reply') { hostReply(data); return; }
  if (data.type !== 'request') return;
  queue = queue.catch(() => {}).then(async () => {
    try {
      inRequest = true;
      await initialize(data.state, data.actor, data.config);
      if (data.cloudShared && data.cloudShared.revision !== shared.revision) {
        const pending = data.path === '/lite/shared-accepted' ? undefined : shared.pending;
        const value = rebaseShared(shared.value,pending,data.cloudShared.value);
        applyShared(value); shared = {...data.cloudShared,...(pending ? {pending:value} : {})};
        sharedBaseline = JSON.stringify(sharedValue());
      }
      if (data.cloudSync) { applyRows(data.cloudSync.rows); syncState.revision = data.cloudSync.revision; syncState.protocol = data.cloudSync.protocol ?? 1; }
      const before = actor.role === 'admin' ? sharedBaseline : '';
      const result = ['/lite/sync-state','/lite/shared-accepted','/lite/checkpoint'].includes(data.path) ? null : await dispatch(data.path, data.method ?? 'GET', data.body ?? {}, data.profile);
      collectChanges();
      const value = actor.role === 'admin' ? sharedValue() : shared.value;
      if (actor.role === 'admin' && JSON.stringify(value) !== before) shared.pending = value;
      sharedBaseline = JSON.stringify(value);
      published = database.export(); stamp = randomUUID();
      const resume = db.all('SELECT payload FROM lite_jobs WHERE profile=?', data.profile).map(r => JSON.parse(r.payload)).filter(r => ['queued', 'running'].includes(r.state)).map(r => r.id);
      postMessage({ type: 'result', id: data.id, value: decorate(result), resume, state: { bytes: published, stamp, sync: syncState, shared }, syncRequest: { since: syncState.revision, changes: Object.values(syncState.pending).slice(0, 100) } });
    } catch (error: any) { postMessage({ type: 'failure', id: data.id, error: { status: error.statusCode ?? 502, code: error.error ?? error.message ?? 'execution_failed' } }); }
    finally { inRequest = false; }
  });
};
