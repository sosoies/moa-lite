import type { Catalog } from '../../server/src/catalog.js';
import type { TitleGroups } from '../../server/src/title-groups.js';
import type { Store } from '../../server/src/db.js';
import type { Tmdb } from '../../server/src/tmdb.js';
import { GeneralMarkers } from '../../server/src/general-markers.js';
import { PluginDiscovery } from '../../server/src/plugins/discovery.js';
import { PluginNews } from '../../server/src/plugins/news.js';
import { PluginPeople } from '../../server/src/plugins/people.js';
import { PluginReviews } from '../../server/src/plugins/reviews.js';
import { PluginBoxOffice } from '../../server/src/plugins/boxoffice.js';
import { PluginSchedule } from '../../server/src/plugins/schedule.js';
import { HistoryReader } from '../../server/src/profiles/history.js';
import { WatchlistReader } from '../../server/src/profiles/watchlist.js';
import { Recommendations } from '../../server/src/profiles/recommendations.js';
import { AniListRecommendations } from '../../server/src/profiles/anilist-recommendations.js';
import { AniListClient } from '../../server/src/metadata/anilist-client.js';
import { ApiFailure } from '../domain.js';
import { host } from './host.js';

const publicFetch: typeof fetch = async (url, init) => {
  const result = await host('catalog-fetch', { url: String(url), body: init?.body }, init?.signal ?? undefined);
  return new Response(result.text, { status: result.status, headers: result.headers });
};

export function catalogProviders(db: Store, catalog: Catalog, groups: TitleGroups, tmdb: Tmdb, kobisConfigured: boolean) {
  const aniList = new AniListClient(publicFetch);
  const anime = new AniListRecommendations(q => tmdb.search(q), publicFetch, Date.now, aniList);
  const recommendations = new Recommendations(db, tmdb, Date.now, anime);
  const markers = new GeneralMarkers(db, publicFetch);
  const discovery = new PluginDiscovery(db, tmdb);
  const people = new PluginPeople(db, tmdb, Date.now, { catalog, groups });
  const news = new PluginNews(db, tmdb);
  const schedule = new PluginSchedule(db, tmdb, { fetch: publicFetch });
  const reviews = new PluginReviews(db, tmdb, { anilist: aniList });
  const history = new HistoryReader(db), watchlist = new WatchlistReader(db);
  const boxoffice = new PluginBoxOffice(db, { key: kobisConfigured ? 'broker' : '', fetch: async (raw, init) => {
    const url = new URL(String(raw));
    const result = await host('api', { path: '/lite/boxoffice', body: {
      date: url.searchParams.get('targetDt'), period: url.pathname.includes('Daily') ? 'day' : 'week',
    } }, init?.signal ?? undefined);
    return Response.json(result);
  } });
  const feedbackAt = new Map<string,number>();
  return {
    async feedback(profile: string, action: 'read'|'reset'|'undo'|'dismiss', key?: string) {
      if (action === 'read' && Date.now() - (feedbackAt.get(profile) ?? 0) < 60_000) return;
      try {
        const keys: string[] = await host('api',{path:'/lite/recommendation-feedback',body:{profile,action,key}});
        db.transaction(() => {
          recommendations.reset(profile);
          for (const item of keys) recommendations.dismiss(profile,item);
        });
        feedbackAt.set(profile,Date.now());
      } catch(error) {
        if (action !== 'read') throw error;
        feedbackAt.set(profile,Date.now());
      }
    },
    recommendations, markers,
    close() { recommendations.close(); aniList.close(); reviews.close(); markers.close(); schedule.close(); boxoffice.close(); },
    async plugin(action: string, profile: string, body: any) {
      const query = body.query ?? {};
      const invalid = () => { throw new ApiFailure(400, 'invalid-provider-query'); };
      if (action === 'history') return history.list(profile, query);
      if (action === 'watchlist') return watchlist.list(profile, query);
      if (action === 'watchlist/news') return news.list(profile);
      if (action === 'discovery/schedule') return schedule.list(profile, query);
      if (action === 'discovery/boxoffice') return boxoffice.list(profile, query.period);
      if (action === 'discovery/trending') {
        if (!['movie','tv'].includes(query.kind) || !['day','week'].includes(query.window)) return invalid();
        return discovery.trending(profile, query);
      }
      if (action === 'metadata/lookup') {
        if (typeof query.title !== 'string' || !query.title.trim() || query.title.length > 200 ||
            query.type !== undefined && !['anime','movie','series'].includes(query.type)) return invalid();
        return people.lookup(profile,query);
      }
      if (typeof body.mediaId !== 'string' || !body.mediaId || body.mediaId.length > 256) return invalid();
      if (action === 'metadata/details') return people.details(profile,body.mediaId);
      if (action === 'metadata/credits') return people.credits(profile,body.mediaId);
      if (action === 'metadata/person') {
        if (body.person?.provider !== 'tmdb' || typeof body.person.id !== 'string' || !/^[1-9]\d{0,14}$/.test(body.person.id)) return invalid();
        return people.person(profile,body.mediaId,body.person);
      }
      if (action === 'reviews') {
        if (!['tmdb','anilist'].includes(body.provider) || body.selection !== undefined &&
           (body.provider !== 'anilist' || typeof body.selection !== 'string' || !/^[1-9]\d{0,8}$/.test(body.selection))) return invalid();
        return reviews.list(profile, body.mediaId, body.provider, body.selection);
      }
      throw new ApiFailure(404, 'provider-action-not-found');
    },
  };
}
