import type { WebsitePlugin } from '@moa/shared';
export type PluginInstall = WebsitePlugin & { generation: string; previous?: WebsitePlugin };
const empty: PluginInstall[] = [];
let owner = '',
  installed = empty;
const listeners = new Set<() => void>();
export const subscribePlugins = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const pluginIndex = () => installed;
export function setPluginIndex(account: string, index?: PluginInstall[]) {
  const next = index ?? empty;
  if (account === owner && JSON.stringify(next) === JSON.stringify(installed)) return;
  owner = account;
  installed = next;
  for (const listener of listeners) listener();
}
