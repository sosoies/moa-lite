import { accountLock } from './storage';
import type { Account, WebsitePluginPackage } from '@moa/shared';
import { pluginIndex, setPluginIndex, type PluginInstall } from './plugin-index';
import { cachePlugin, prunePlugins, readPlugin } from './plugin-cache';
import { base64, previewPlugin, readPluginUrl } from './plugin-package';
import type { cloud as Cloud } from './index';
import { profilePluginData } from './plugin-storage';
export type CloudPluginCall = typeof Cloud;
const fail = (status: number, message: string): never => {
  throw Object.assign(new Error(message), { status });
};
const permissions: Record<string, string[]> = {
  history: ['history.read'],
  watchlist: ['watchlist.read'],
  'watchlist/news': ['watchlist.read', 'schedule.read'],
  reviews: ['reviews.read'],
  'metadata/lookup': ['metadata.read'],
  'metadata/details': ['metadata.read'],
  'metadata/credits': ['metadata.read'],
  'metadata/person': ['metadata.read'],
  'discovery/schedule': ['schedule.read'],
  'discovery/trending': ['discovery.read'],
  'discovery/boxoffice': ['boxoffice.read']
};
const fetching = new Map<string, Promise<WebsitePluginPackage>>();
async function content(account: string, p: PluginInstall, cloud: typeof Cloud) {
  const key = JSON.stringify([account, p.revision]);
  let pending = fetching.get(key);
  if (!pending) {
    pending = accountLock('plugin-file:' + key, async () => {
      let file = await readPlugin(account, p.revision);
      if (!file) {
        file = (await cloud('/lite/plugins/content/' + p.id, {
          revision: p.revision
        })) as WebsitePluginPackage;
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(file)));
        if (
          Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('') !== p.revision
        )
          fail(409, 'plugin-digest-mismatch');
        await cachePlugin(account, p.revision, file);
      }
      return file;
    }).finally(() => fetching.delete(key));
    fetching.set(key, pending);
  }
  return pending;
}
export async function pluginRequest(
  endpoint: string,
  method: string,
  body: any,
  profile: string | null,
  account: Account,
  cloud: typeof Cloud,
  local: (path: string, body: any) => Promise<any>,
  changed: () => void,
  signal?: AbortSignal
) {
  const index = pluginIndex();
  const admin = endpoint.startsWith('/admin/') || endpoint === '/plugins';
  if (admin && account.role !== 'admin') fail(403, 'admin-required');
  if (endpoint === '/plugins' || endpoint === '/plugin-runtime') return index;
  if (endpoint === '/admin/plugins/preview' && method === 'POST') return previewPlugin(body, signal);
  const match = /^\/(?:admin\/plugins|plugin-runtime)(?:\/([a-z][a-z0-9-]{1,63}))?(?:\/(.+))?$/.exec(
    endpoint
  );
  if (!match) fail(404, 'not-found');
  const id = match![1] ?? body?.package?.id,
    action = match![2],
    plugin = index.find((p) => p.id === id);
  if (action === 'preview' && plugin?.updateUrl) {
    const draft = await previewPlugin({ url: plugin.updateUrl }, signal);
    if (draft.id !== id) fail(400, 'plugin-id-mismatch');
    return draft;
  }
  const install = endpoint === '/admin/plugins' && method === 'POST';
  if (!plugin && !install) fail(404, 'plugin-not-installed');
  if (admin && action === 'data') return cloud('/lite/plugins/data/' + id, { revision: plugin!.revision });
  if (admin) {
    const operation = install
      ? 'install'
      : action === 'rollback' && method === 'POST'
        ? 'rollback'
        : method === 'PATCH'
          ? 'toggle'
          : method === 'DELETE'
            ? 'remove'
            : null;
    if (!operation) fail(405, 'method-not-allowed');
    const next = await cloud('/lite/plugins/' + operation + '/' + id, {
      ...body,
      revision: install ? body.revision : (body?.revision ?? plugin!.revision)
    });
    setPluginIndex(account.id, next);
    await prunePlugins(
      account.id,
      next.flatMap((p: PluginInstall) => [p.revision, p.previous?.revision].filter(Boolean))
    );
    changed();
    return next;
  }
  if (!plugin?.enabled || plugin.compatibility?.supported === false || !profile) fail(403, 'plugin-disabled');
  const p = plugin!;
  if (!action && method === 'GET') return { ...(await content(account.id, p, cloud)), revision: p.revision };
  if (method !== 'POST' || p.revision !== body?.revision) fail(409, 'plugin-revision-conflict');
  if (action === 'storage' && p.permissions.includes('storage'))
    return profilePluginData(account.id, p, profile!, body.value, cloud);
  if (action === 'request' && p.connect.includes(new URL(body.url).origin))
    return { base64: base64(await readPluginUrl(body.url, 2097152, signal)) };
  if (
    !action ||
    !permissions[action]?.every((permission) => (p.permissions as string[]).includes(permission))
  )
    fail(403, 'plugin-permission-required');
  return local('/lite/plugin-data/' + action, body);
}
