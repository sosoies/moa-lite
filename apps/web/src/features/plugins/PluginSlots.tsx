import { lazy, Suspense, useSyncExternalStore, type ComponentProps } from 'react';
import { pluginIndex, subscribePlugins } from '../../../../lite/client/plugin-index';
const load = () => import('./WebsitePlugins');
const Scripts = lazy(() => load().then((m) => ({ default: m.PluginScripts })));
const Tools = lazy(() => load().then((m) => ({ default: m.PluginTools })));
const Inline = lazy(() => load().then((m) => ({ default: m.InlinePlugins })));
const Menu = lazy(() => load().then((m) => ({ default: m.PluginShortcuts })));
const Management = lazy(() => load().then((m) => ({ default: m.WebsitePlugins })));
const useEnabled = () => useSyncExternalStore(subscribePlugins, pluginIndex).some((p) => p.enabled);
export function PluginScripts(props: ComponentProps<typeof Scripts>) {
  return useEnabled() ? (
    <Suspense>
      <Scripts {...props} />
    </Suspense>
  ) : null;
}
export function PluginTools(props: ComponentProps<typeof Tools>) {
  return useEnabled() ? (
    <Suspense>
      <Tools {...props} />
    </Suspense>
  ) : null;
}
export function InlinePlugins(props: ComponentProps<typeof Inline>) {
  return useEnabled() ? (
    <Suspense>
      <Inline {...props} />
    </Suspense>
  ) : null;
}
export function PluginShortcuts(props: ComponentProps<typeof Menu>) {
  return useEnabled() ? (
    <Suspense>
      <Menu {...props} />
    </Suspense>
  ) : null;
}
export function WebsitePlugins(props: ComponentProps<typeof Management>) {
  return (
    <Suspense fallback={<p role="status">플러그인을 불러오는 중…</p>}>
      <Management {...props} />
    </Suspense>
  );
}
