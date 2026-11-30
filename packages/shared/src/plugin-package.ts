import { PLUGIN_API_VERSION, type WebsitePluginPackage, type WebsitePlugin } from './website-plugins.js';
class ApiFailure extends Error { constructor(public statusCode: number, message: string) { super(message); } }
const semver = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export function pluginCompatibility(p: WebsitePluginPackage, current = '0.1.3-beta.3'): NonNullable<WebsitePlugin['compatibility']> {
  const actual = typeof current === 'string' && current.length <= 80 ? current.match(semver) : null;
  let supported = p.apiVersion <= PLUGIN_API_VERSION;
  if (p.minMoaVersion) {
    const minimum = p.minMoaVersion.match(semver)!;
    const compare = actual ? [1, 2, 3].map(i => BigInt(actual[i]) - BigInt(minimum[i])).find(value => value !== 0n) : undefined;
    if (!actual || compare !== undefined && compare < 0n) supported = false;
    else if (compare === undefined && actual[4]) {
      const left = actual[4].split('.'), right = minimum[4]?.split('.');
      if (!right) supported = false;
      else for (let i = 0; i < Math.max(left.length, right.length); i++) {
        if (left[i] === right[i]) continue;
        supported &&= right[i] === undefined || left[i] !== undefined && (/^\d+$/.test(left[i]) && /^\d+$/.test(right[i]) ? BigInt(left[i]) > BigInt(right[i]) : /^\d+$/.test(left[i]) ? false : /^\d+$/.test(right[i]) || left[i] > right[i]);
        break;
      }
    }
  }
  return { supported, apiVersion: PLUGIN_API_VERSION, moaVersion: actual ? current!.replace(/^v/, '') : null };
}

export function pluginPackage(value: unknown): WebsitePluginPackage {
  const p = value as WebsitePluginPackage;
  const list = (items: unknown, allowed: string[]) => Array.isArray(items) && items.length <= allowed.length && new Set(items).size === items.length && items.every(item => allowed.includes(item));
  if (!p || typeof p !== 'object' || Object.keys(p).some(key => !['apiVersion', 'minMoaVersion', 'hooks', 'id', 'name', 'version', 'description', 'placements', 'permissions', 'connect', 'html', 'script', 'actions', 'updateUrl'].includes(key)) ||
    !Number.isSafeInteger(p.apiVersion) || p.apiVersion < 1 || p.apiVersion > 1000 || p.minMoaVersion !== undefined && (typeof p.minMoaVersion !== 'string' || p.minMoaVersion.length > 80 || !semver.test(p.minMoaVersion)) || typeof p.id !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(p.id) || typeof p.name !== 'string' || !p.name.trim() || p.name.length > 80 ||
    typeof p.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(p.version) || p.version.length > 40 ||
    typeof p.description !== 'string' || p.description.length > 500 || !list(p.placements, ['app', 'settings', 'player', 'home', 'detail']) || !p.placements.length ||
    !list(p.permissions, ['app.context', 'app.navigate', 'ui', 'player.context', 'player.control', 'subtitles.import', 'storage', 'notifications', 'catalog.modify', 'discovery.read', 'metadata.read', 'history.read', 'schedule.read', 'watchlist.read', 'boxoffice.read', 'reviews.read']) || !Array.isArray(p.connect) || p.connect.length > 10 || new Set(p.connect).size !== p.connect.length ||
    p.hooks !== undefined && (!list(p.hooks, ['catalog.transform', 'title.people', 'title.reviews']) || p.hooks.includes('catalog.transform') && !p.permissions.includes('catalog.modify') || p.hooks.includes('title.people') && !p.permissions.includes('metadata.read') || p.hooks.includes('title.reviews') && !p.permissions.includes('reviews.read') || !p.script || p.apiVersion < 2) || p.placements.includes('detail') && p.apiVersion < 2 ||
    (p.html !== undefined && typeof p.html !== 'string') || (p.script !== undefined && typeof p.script !== 'string') || (typeof p.html === 'string') === (typeof p.script === 'string') || typeof (p.html ?? p.script) !== 'string' || !(p.html ?? p.script)!.trim() || new TextEncoder().encode((p.html ?? p.script)!).length > 200 * 1024 ||
    p.actions !== undefined && (!p.script || !Array.isArray(p.actions) || p.actions.length > 8 || new Set(p.actions.map(action => action?.id)).size !== p.actions.length || p.actions.some(action => !action || Object.keys(action).some(key => !['id', 'label'].includes(key)) || typeof action.id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(action.id) || typeof action.label !== 'string' || !action.label.trim() || action.label.length > 60))) throw new ApiFailure(400, 'invalid-plugin');
  for (const origin of p.connect) {
    try {
      const url = new URL(origin);
      if (typeof origin !== 'string' || origin.length > 250 || url.protocol !== 'https:' || pluginUrl(origin) !== url.href || url.origin !== origin || url.username || url.password) throw new Error();
    } catch { throw new ApiFailure(400, 'invalid-plugin-origin'); }
  }
  if (p.updateUrl !== undefined) pluginUrl(p.updateUrl);
  return p;
}

export function pluginUrl(value: unknown): string {
  try { if (typeof value !== 'string' || value.length > 2048) throw new Error();
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.') || /^[0-9.:\[\]]+$/.test(url.hostname) || /(?:^|\.)(?:local|localhost|internal|test)$/.test(url.hostname)) throw new Error();
    return url.href; }
  catch { throw new ApiFailure(400, 'plugin-url-invalid'); }
}
