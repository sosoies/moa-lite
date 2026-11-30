export const PLUGIN_API_VERSION = 2;
export interface WebsitePlugin {
  apiVersion: number;
  minMoaVersion?: string;
  hooks?: Array<'catalog.transform' | 'title.people' | 'title.reviews'>;
  compatibility?: { supported: boolean; apiVersion: number; moaVersion: string | null };
  revision: string;
  id: string;
  name: string;
  version: string;
  description: string;
  placements: Array<'app' | 'settings' | 'player' | 'home' | 'detail'>;
  permissions: Array<'app.context' | 'app.navigate' | 'ui' | 'player.context' | 'player.control' | 'subtitles.import' | 'storage' | 'notifications' | 'catalog.modify' | 'discovery.read' | 'metadata.read' | 'history.read' | 'watchlist.read' | 'schedule.read' | 'boxoffice.read' | 'reviews.read'>;
  kind: 'html' | 'script';
  actions?: Array<{ id: string; label: string }>;
  connect: string[];
  enabled: boolean;
  updateUrl?: string;
  storage?: { bytes: number; profiles: number };
}
export interface WebsitePluginPackage extends Omit<WebsitePlugin, 'enabled' | 'revision' | 'kind' | 'compatibility' | 'storage'> { html?: string; script?: string }
export interface WebsitePluginData { profileId: string; profileName: string; bytes: number; value: Record<string, unknown> }
export type WebsitePluginRuntime = Pick<WebsitePlugin, 'id' | 'name' | 'revision' | 'kind' | 'placements' | 'permissions' | 'actions' | 'hooks' | 'enabled'> & {generation?:string};
