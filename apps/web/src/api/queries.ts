import { useMemo, useState } from 'react';
import { deviceSettingsPatch, loadDevicePrefs, saveDevicePrefs, useDevicePrefs, useTitleGrouping } from "../lib/device-prefs";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { Account, HomeResponse, LibraryFolder, MediaCard, MediaDetail, MediaType, Page, Profile, ScanStatus, SearchGroup, Settings, HistoryEntry } from "@moa/shared";
import { api, ApiError, currentProfileId } from "../lib/api";

export const keys = {
  me: ["me"] as const,
  profiles: ["profiles"] as const,
  home: (type?: MediaType) => ["home", type ?? "all"] as const,
  media: (id: string) => ["media", id] as const,
  list: (params: Record<string, string | number | undefined>) => ["media-list", params] as const,
  genres: (type?: MediaType) => ["genres", type ?? "all"] as const,
  search: (q: string) => ["search", currentProfileId(), q] as const,
  watchlist: ["watchlist"] as const,
  history: ["history"] as const,
  folders: ["library-folders"] as const,
  scan: ["library-scan"] as const,
  settings: ["settings"] as const
};

export const useMe = () => useQuery({ queryKey: keys.me, queryFn: () => api<Account>('/me'), retry: false });

export const useProfiles = () => useQuery({ queryKey: keys.profiles, queryFn: () => api<Profile[]>("/profiles") });

// A sync may change cached cards without authorizing a provider/TMDB lookup.
// Only active queries with a previous response need this local-only refresh.
const localReads = new WeakSet<Query>();
export function refreshCachedCatalog(client: QueryClient, key: QueryKey) {
  for (const query of client.getQueryCache().findAll({ queryKey: key, type: 'active' })) {
    if (query.state.data !== undefined) localReads.add(query);
  }
  void client.invalidateQueries({ queryKey: key });
}
function consumeLocalRead(client: QueryClient, key: QueryKey) {
  const query = client.getQueryCache().find({ queryKey: key, exact: true });
  return Boolean(query && localReads.delete(query));
}

export const useHome = (type?: MediaType, providers?: string[], continueScope: "tab" | "all" = "tab") => {
  const titleGrouping = useTitleGrouping();
  return useQuery({ queryKey: [...keys.home(type), providers, continueScope, titleGrouping], queryFn: ({ signal, client, queryKey }) => api<HomeResponse>(`/home?${new URLSearchParams({ ...(consumeLocalRead(client, queryKey) ? { cached: '1' } : {}), continueScope, watchlistScope: continueScope, titleGrouping: String(titleGrouping), ...(type ? { type } : {}), ...(providers ? { providers: providers.join(",") } : {}) })}`, { signal }) });
};

export const useMedia = (id: string) =>
  useQuery({ queryKey: keys.media(id), queryFn: ({ signal, client, queryKey }) => api<MediaDetail>(`/media/${encodeURIComponent(id)}${consumeLocalRead(client, queryKey) ? "?cached=1" : ""}`, { signal }),
    enabled: id !== "", refetchInterval: query => query.state.data?.refreshing ? 1500 : false });

export function useSourceDetailRefresh(id: string) {
  const client = useQueryClient(), profile = currentProfileId();
  return useMutation({
    mutationFn: () => api<{ detail: MediaDetail; errors: string[] }>(`/media/${encodeURIComponent(id)}/refresh`, { method: 'POST', body: {} }),
    onSuccess: result => {
      if (currentProfileId() !== profile) return;
      client.setQueryData(keys.media(id), result.detail);
      if (!result.errors.length) {
        for (const key of ['home', 'watchlist', 'history', 'title-group', 'franchise', 'media-list']) {
          void client.invalidateQueries({ queryKey: [key] });
        }
      }
    },
  });
}

export const useMediaList = (params: { type?: MediaType; provider?: string; genre?: string; sort?: string; page?: number }) => {
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]));
  return useQuery({ queryKey: keys.list(params), queryFn: ({ signal }) => api<Page<MediaCard>>(`/media?${query}`, { signal }) });
};

export const useGenres = (type?: MediaType) =>
  useQuery({ queryKey: keys.genres(type), queryFn: () => api<string[]>(`/genres${type ? `?type=${type}` : ""}`), staleTime: 5 * 60_000 });

export const useSearch = (q: string) =>
  useQuery({
    queryKey: keys.search(q),
    queryFn: ({ signal }) => api<{ query: string; groups: SearchGroup[] }>(`/search?q=${encodeURIComponent(q)}`, { signal }),
    enabled: q.trim().length > 0,
  });

export const useWatchlist = (sort: 'saved' | 'updated' = 'saved') => useQuery({
  queryKey: [...keys.watchlist, currentProfileId(), sort],
  queryFn: ({ signal }) => api<MediaCard[]>(`/watchlist?sort=${sort}`, { signal }),
  networkMode: 'always',
  refetchOnMount: 'always',
});
interface HistoryPageParam { page: number; groupHistory?: boolean }
export const useHistory = (groupHistory: boolean | undefined, enabled: boolean) => useInfiniteQuery({
  enabled,
  queryKey: [...keys.history, currentProfileId(), groupHistory],
  initialPageParam: { page: 1, groupHistory } as HistoryPageParam,
  queryFn: ({ pageParam, signal }) => {
    const params = new URLSearchParams({ page: String(pageParam.page) });
    if (pageParam.groupHistory !== undefined) params.set("groupHistory", String(pageParam.groupHistory));
    return api<Page<HistoryEntry>>(`/history?${params}`, { signal });
  },
  getNextPageParam: (last, [first]) => last.hasNextPage
    ? { page: last.page + 1, groupHistory: first.items[0]?.groupedCount !== undefined }
    : undefined,
  retry: false,
});
export const useFolders = () => useQuery({ queryKey: keys.folders, queryFn: () => api<LibraryFolder[]>("/library/folders") });
export const useScanStatus = (poll: boolean) =>
  useQuery({ queryKey: keys.scan, queryFn: () => api<ScanStatus>("/library/status"), refetchInterval: poll ? 1500 : false });
export const useSettings = () => {
  const device = useDevicePrefs();
  const result = useQuery({ queryKey: keys.settings, queryFn: async ({ signal }) => {
    const profile = currentProfileId();
    const settings = await api<Settings>('/settings', { signal });
    if (settings && currentProfileId() === profile) await loadDevicePrefs(settings, signal);
    return settings;
  } });
  const deviceKey = JSON.stringify(deviceSettingsPatch(device));
  const data = useMemo(() => result.data ? { ...result.data, ...JSON.parse(deviceKey) } as Settings : result.data, [result.data, deviceKey]);
  return { ...result, data };
};

const settingsSaves = new Map<string | null, Promise<void>>();
export function useSaveSettings() {
  const client = useQueryClient(), profile = currentProfileId();
  const accountId = () => { try { return localStorage.getItem('moa-lite.account'); } catch { return null; } };
  const account = accountId();
  const current = () => currentProfileId() === profile && accountId() === account;
  return (patch: Partial<Settings>) => {
    // An input may commit during unmount after the viewer has changed profile.
    if (!current()) return Promise.resolve();
    const device = deviceSettingsPatch(patch);
    const deviceSave = Object.keys(device).length ? saveDevicePrefs(device) : Promise.resolve();
    patch = Object.fromEntries(Object.entries(patch).filter(([key]) => !(key in device)));
    if (!Object.keys(patch).length) return deviceSave;
    client.setQueryData<Settings>(keys.settings, old => old ? { ...old, ...patch } : old);
    const save = (settingsSaves.get(profile) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!current()) return;
      const saved = await api<Settings>('/settings', { method: 'PATCH', body: patch, keepalive: true });
      if (settingsSaves.get(profile) === save && current()) client.setQueryData(keys.settings, saved);
    });
    settingsSaves.set(profile, save);
    void save.finally(() => {
      if (settingsSaves.get(profile) !== save) return;
      settingsSaves.delete(profile);
      if (currentProfileId() === profile) void client.invalidateQueries({ queryKey: keys.settings });
    }).catch(() => {});
    return Promise.all([save, deviceSave]).then(() => {});
  };
}

export type WatchlistFailure = { add: boolean; groupChanged: boolean };
export const watchlistFailureText = (failure: WatchlistFailure) => failure.groupChanged
  ? "작품 묶음이 바뀌어 내 목록을 바꾸지 못했어요."
  : `내 목록${failure.add ? "에 추가하지" : "에서 빼지"} 못했어요.`;

/** A watchlist button keeps its add/remove role. Transient errors retry quietly; a final failure is
 *  reported beside the button, which falls back to the confirmed state. The report belongs to the view
 *  it was made in (profile, title and the page's saved edition), not to the write target: a 409 that
 *  splits the group moves the toggle to another key, yet the same page keeps its report. */
export function useWatchlistChange(id: string, confirmed: boolean, savedEdition?: string, view: string | null = null) {
  const toggle = useWatchlistToggle(id, savedEdition);
  const scope = JSON.stringify([currentProfileId(), id, view]);
  const [failure, setFailure] = useState<(WatchlistFailure & { scope: string }) | null>(null);
  const pending = toggle.isPending;
  // Another view drops the report. So does the first read showing the requested state after all,
  // so that a later change from elsewhere cannot bring the old note back.
  if (failure && (failure.scope !== scope || (!pending && !failure.groupChanged && failure.add === confirmed))) setFailure(null);
  const change = (add: boolean) => {
    if (pending) return;
    setFailure(null);
    toggle.mutate(add, { onError: error => setFailure({ add, groupChanged: error instanceof ApiError && error.code === "watchlist-group-changed", scope }) });
  };
  const current = !pending && failure && failure.scope === scope && (failure.groupChanged || failure.add !== confirmed) ? failure : null;
  return {
    saved: pending ? toggle.variables : confirmed,
    pending,
    change,
    failure: current && { add: current.add, groupChanged: current.groupChanged }
  };
}

interface GroupWatchlistState { grouped: boolean; inWatchlist: boolean }
const groupWatchlistKey = (id: string, savedEdition: string | null) => [...keys.watchlist, currentProfileId(), "group", id, savedEdition] as const;
const groupWatchlistPath = (id: string, savedEdition: string) =>
  `/watchlist/${encodeURIComponent(id)}/group?savedEdition=${encodeURIComponent(savedEdition)}`;

export function useGroupWatchlist(id: string, savedEdition: string | null) {
  // Reading the saved group recovers from the same transient failures as writing to it.
  return useQuery({ queryKey: groupWatchlistKey(id, savedEdition), enabled: Boolean(id && (savedEdition || import.meta.env.VITE_MOA_LITE === '1')), networkMode: 'always', refetchOnMount: 'always',
    retry: (failures, error) => failures < WATCHLIST_RETRY_DELAYS.length && transientWatchlistError(error),
    retryDelay: failures => WATCHLIST_RETRY_DELAYS[failures] ?? 1500,
    queryFn: ({ signal }) => api<GroupWatchlistState>(savedEdition ? groupWatchlistPath(id, savedEdition) : `/watchlist/${encodeURIComponent(id)}`, { signal }) });
}

// Lost connections and server hiccups are worth a couple of quiet attempts. Watchlist writes are
// idempotent, so repeating one cannot double-apply. A changed group (409) or other refusal is final.
const WATCHLIST_RETRY_DELAYS = [600, 1500];
const transientWatchlistError = (error: unknown) =>
  error instanceof ApiError ? error.status === 408 || error.status === 429 || error.status >= 500
    : error instanceof TypeError;

/** Show the requested state in the acting control while the server confirms the change. */
export function useWatchlistToggle(id: string, savedEdition?: string) {
  const client = useQueryClient();
  const profile = currentProfileId();
  const mutationKey = ['toggle-watchlist', profile, id, savedEdition ?? null];
  return useMutation({
    mutationKey,
    networkMode: 'always',
    scope: { id: JSON.stringify(mutationKey) },
    retry: (failures, error) => failures < WATCHLIST_RETRY_DELAYS.length && profile === currentProfileId() && transientWatchlistError(error),
    retryDelay: failures => WATCHLIST_RETRY_DELAYS[failures] ?? 1500,
    mutationFn: (add: boolean) => {
      if (profile !== currentProfileId()) throw new DOMException('Profile changed', 'AbortError');
      return api<void>(savedEdition ? groupWatchlistPath(id, savedEdition) : `/watchlist/${encodeURIComponent(id)}`, { method: add ? "PUT" : "DELETE" });
    },
    onSuccess: (_data, add) => {
      if (profile !== currentProfileId()) return;
      if (savedEdition) client.setQueryData<GroupWatchlistState>(groupWatchlistKey(id, savedEdition), { grouped: true, inWatchlist: add });
      else {
        client.setQueryData<GroupWatchlistState>(groupWatchlistKey(id, null), { grouped: false, inWatchlist: add });
        client.setQueryData<MediaDetail>(keys.media(id), old => old && { ...old, inWatchlist: add });
      }
    },
    onSettled: () => {
      if (profile !== currentProfileId()) return;
      if (import.meta.env.VITE_MOA_LITE === '1') refreshCachedCatalog(client, ['home']);
      else void client.invalidateQueries({ queryKey: ['home'] });
      // A list write cannot change source metadata. Defer expensive detail revalidation until revisited.
      void client.invalidateQueries({ queryKey: savedEdition ? ["media"] : keys.media(id), refetchType: 'none' });
      void client.invalidateQueries({ queryKey: [...keys.watchlist, profile] });
    }
  });
}
