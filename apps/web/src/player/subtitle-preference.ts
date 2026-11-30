import type { SubtitleTrack } from '@moa/shared';
import { api, currentProfileId } from '../lib/api';

type MemoryWindow = {cutoff: number; cleared: number};
const timestamps = new Map<string,number>();
function stampMemory(key: string) {
  const at = Date.now();
  try { localStorage.setItem(key+'.at',String(at)); timestamps.delete(key); } catch { timestamps.set(key,at); }
}
function rememberedIn(key: string, window?: MemoryWindow) {
  if (!window) return true;
  try {
    const at = timestamps.get(key) ?? Number(localStorage.getItem(key+'.at'));
    if (at) return at > window.cutoff;
    if (window.cleared) return false;
    // Previous versions stored no timestamp. Give an existing local choice one retention period.
    if (localStorage.getItem(key) !== null) stampMemory(key);
    return true;
  } catch { return (timestamps.get(key) ?? 0) > window.cutoff; }
}
type SubtitlePreference = Pick<SubtitleTrack, 'id' | 'choiceId' | 'source' | 'label' | 'lang' | 'format'> & { episodeId: string; automatic?: boolean };
function preferenceKey(prefix: string, id: string) {
  const profile = currentProfileId();
  let account: string | null = null;
  try { account = localStorage.getItem('moa-lite.account'); } catch {}
  const legacy = prefix + JSON.stringify([profile, id]);
  if (!account) return legacy;
  const scoped = prefix + JSON.stringify([account, profile, id]);
  try {
    const raw = localStorage.getItem(legacy);
    if (raw !== null && profile && localStorage.getItem(`moa-lite.profile.${account}`) === profile
      && !Object.keys(localStorage).some(key => key.startsWith('moa-lite.profile.') && key !== `moa-lite.profile.${account}` && localStorage.getItem(key) === profile)) {
      if (localStorage.getItem(scoped) === null) localStorage.setItem(scoped, raw);
      localStorage.removeItem(legacy);
    }
  } catch {}
  return scoped;
}
const choiceKey = (episodeId: string) => preferenceKey('moa.subtitleChoice:', episodeId);
const choices = new Map<string, SubtitlePreference | null>();
export function subtitlePreference(episodeId: string, window?: MemoryWindow): SubtitlePreference | null | undefined {
  const key = choiceKey(episodeId);
  if (!rememberedIn(key,window)) return undefined;
  if (choices.has(key)) return choices.get(key);
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return undefined;
    const value = JSON.parse(raw);
    if (value === null) return null;
    return value && typeof value.id === 'string' && typeof value.episodeId === 'string' && typeof value.label === 'string' && ['vtt', 'ass'].includes(value.format) ? value : undefined;
  } catch { return undefined; }
}
export function publishSubtitleChoice(episodeId: string, track: SubtitleTrack | null, migrate = false) {
  const choice = track ? track.choiceId : 'off';
  if (!choice || import.meta.env.VITE_MOA_LITE !== '1') return;
  void api(`/episodes/${encodeURIComponent(episodeId)}/subtitles/choice`, { method: 'PUT', body: { choice, migrate } }).catch(() => {});
}
export function rememberSubtitle(episodeId: string, track: SubtitleTrack | null, originEpisodeId?: string, automatic = false) {
  const previous = subtitlePreference(episodeId);
  const value = track ? { id: track.id, choiceId: track.choiceId, automatic, source: track.source, label: track.label, lang: track.lang, format: track.format, episodeId: originEpisodeId ?? (previous?.id === track.id ? previous.episodeId : episodeId) } : null;
  const key = choiceKey(episodeId);
  stampMemory(key);
  try { localStorage.setItem(key, JSON.stringify(value)); choices.delete(key); } catch { choices.set(key, value); }
  if (!automatic) publishSubtitleChoice(episodeId, track);
}
export async function restoreSubtitle(episodeId: string, tracks: SubtitleTrack[], preference: SubtitlePreference, signal: AbortSignal): Promise<SubtitleTrack | null> {
  const stable = preference.choiceId && tracks.find(track => track.choiceId === preference.choiceId);
  if (stable) return stable;
  const saved = ['upload', 'translation', 'online'].includes(preference.source ?? '');
  const matches = (track: SubtitleTrack) => track.source === preference.source && track.label === preference.label && track.lang === preference.lang && track.format === preference.format;
  const current = tracks.find(track => track.id === preference.id && (!preference.choiceId || track.choiceId === preference.choiceId) && (saved || matches(track)));
  if (current) return current;
  if (preference.episodeId === episodeId && !saved && !preference.choiceId) {
    const matching = tracks.filter(matches);
    return matching.length === 1 ? matching[0] : null;
  }
  if (preference.source !== 'translation') return null;
  const items = await api<SubtitleTrack[]>(`/episodes/${encodeURIComponent(preference.episodeId)}/subtitles/translations`, { signal });
  return items.find(track => preference.choiceId ? track.choiceId === preference.choiceId : track.id === preference.id) ?? null;
}

const key = (mediaId: string) => preferenceKey('moa.subtitlesOff:', mediaId);
// Preserve the choice for this app session even when browser storage is unavailable.
const fallback = new Map<string, boolean>();
export function subtitlesOffForTitle(mediaId: string, window?: MemoryWindow): boolean {
  const id = key(mediaId);
  if (!rememberedIn(id,window)) return false;
  if (fallback.has(id)) return fallback.get(id)!;
  try { return localStorage.getItem(id) === '1'; } catch { return fallback.get(id) ?? false; }
}
export function rememberSubtitlesOff(mediaId: string, off: boolean) {
  const id = key(mediaId);
  stampMemory(id);
  try {
    if (off) localStorage.setItem(id, '1'); else localStorage.removeItem(id);
    fallback.delete(id);
  } catch { fallback.set(id, off); }
}

/** Timing is specific to this profile, episode and browser. Old title offsets are not inherited. */
export const subtitleOffsetKey = (episodeId: string) => `moa.episodeSubtitleOffset:${JSON.stringify([localStorage.getItem('moa-lite.account'), currentProfileId(), episodeId])}`;
export function manualSubtitleOffset(episodeId: string): number | undefined {
  try {
    const raw = localStorage.getItem(subtitleOffsetKey(episodeId));
    const value = raw === null || !raw.trim() ? NaN : Number(raw);
    return Number.isFinite(value) ? Math.max(-600, Math.min(600, value)) : undefined;
  } catch { return undefined; }
}
export function subtitleOffsetForEpisode(episodeId: string): number {
  return manualSubtitleOffset(episodeId) ?? 0;
}
export function rememberSubtitleOffset(episodeId: string, seconds?: number) {
  try {
    if (seconds === undefined) localStorage.removeItem(subtitleOffsetKey(episodeId));
    else localStorage.setItem(subtitleOffsetKey(episodeId), String(Math.max(-600, Math.min(600, seconds))));
    return true;
  } catch { return false; }
}
