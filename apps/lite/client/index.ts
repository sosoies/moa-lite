import { subtitleScope, subtitleUrls } from '../../web/src/player/subtitle-urls';
import {setPluginIndex} from './plugin-index';
import { catalogFetch } from './catalog-fetch';
import { finishLoginSession, loginGeneration, requestSession } from '../../web/src/lib/login-session.js';
import { translationRetry, translationDelay } from './translation-retry';
import { materializeInline, releaseInline, releaseAllInline } from './inline-playback';
export { getConnectorStatus, onConnectorStatusChange, type ConnectorStatus } from './connector';
import { PROFILE_HEADER, type Account } from '@moa/shared';
import { accountLock, readState, writeState } from './storage';
import { connectorAvailable, connectorHttp, prepareMedia, releaseMedia, releaseAllMedia } from './connector';
import { exchangeSyncBatch, hasSendableChanges } from './sync-batch';
import type { SyncChange } from '../sync-schema';
import { restoreImageTickets, persistImageTickets, clearImageTickets } from './image-cache';
let actor: Account | undefined, config: any, configAt = 0, sequence = 0, worker: Worker | undefined;
const jobs = new Map<string, AbortController>(), hostRequests = new Map<number, AbortController>();

const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('moa-lite') : undefined;
let active: { id: number; resolve: (value: any) => void; reject: (error: Error) => void; cancel: () => void; read: boolean } | undefined;
let bootstrap: Promise<void> | undefined;
let lastSync = 0, syncTimer: ReturnType<typeof setTimeout> | undefined;
let syncRetryAt = 0, syncFailures = 0;
async function backgroundSync(force = false) {
  if (Date.now() < syncRetryAt || navigator.onLine === false) return;
  try { await synchronize(force); syncFailures = 0; syncRetryAt = 0; }
  catch { syncRetryAt = Date.now() + Math.min(300000, 30000 * 2 ** Math.min(syncFailures++, 4)); }
}
function scheduleSync(delay = 1500, force = true) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => { void backgroundSync(force); }, delay);
}
export async function cloud(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', signal?: AbortSignal): Promise<any> {
  const generation = requestSession();
  const response = await fetch('/api' + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { ...(path === '/lite/config' ? {'X-Moa-Access-Version':'1'} : {}), ...(body === undefined ? {} : {'Content-Type':'application/json'}) }, credentials: 'same-origin', signal });
  if (generation !== requestSession()) throw new DOMException('Session changed', 'AbortError');
  if (response.status === 204) return;
  const value = await response.json();
  if (generation !== requestSession()) throw new DOMException('Session changed', 'AbortError');
  if (response.status === 401 && value.error === 'login-required') {
    void finishLoginSession(location.pathname + location.search + location.hash, () => afterLogout());
  }
  if (value.error === 'account-changed') { resetRuntime(); window.dispatchEvent(new Event('moa:profile-required')); }
  if (!response.ok) throw Object.assign(new Error(value.error ?? 'http-error'), { code: value.error, status: response.status, retryAfter: value.retryAfter });
  return value;
}
async function ready() {
  return bootstrap ??= (async () => {
    actor = await cloud('/me');
    const previous = localStorage.getItem('moa-lite.account');
    localStorage.setItem('moa-lite.account', actor!.id);
    channel?.postMessage({ activeAccountId: actor!.id });
    if (previous !== actor!.id) { const profile = localStorage.getItem(`moa-lite.profile.${actor!.id}`); if (profile) localStorage.setItem('moa.profile', profile); else localStorage.removeItem('moa.profile'); }
    config = await cloud('/lite/config'); configAt = Date.now();
    const cached=await readState(actor!.id);
    setPluginIndex(actor!.id,cached?.shared?.value?.plugins);
    await synchronize().catch(() => {});
  })().catch(error => { bootstrap = undefined; throw error; });
}
async function serveHost(data: any, owner: Worker) {
  const abort = new AbortController(); hostRequests.set(data.id, abort);
  try {
    let value;
    if (data.method === 'api') value = await cloud(data.input.path, data.input.body, undefined, abort.signal);
    else if (data.method === 'catalog-fetch') value = await catalogFetch(data.input, abort.signal);
    else if (data.method === 'http') {
      const installed = await connectorAvailable();
      if (installed) {
        try { value = await connectorHttp(data.input, abort.signal); }
        catch (error) { if (['host_permission_missing', 'connector_permission_required', 'connector_not_installed', 'connector_header_unsupported'].includes((error as Error).message)) value = await cloud('/lite/http', data.input, undefined, abort.signal); else throw error; }
      } else value = await cloud('/lite/http', data.input, undefined, abort.signal);
    } else throw new Error('invalid-host-method');
    if (worker === owner) owner.postMessage({ type: 'host-reply', id: data.id, value });
  } catch (error: any) { if (worker === owner) owner.postMessage({ type: 'host-reply', id: data.id, error: { code: error.code ?? error.message, status: error.status } }); }
  finally { if (hostRequests.get(data.id) === abort) hostRequests.delete(data.id); }
}
function getWorker() {
  if (worker) return worker;
  const created = worker = new Worker('/runtime/catalog-worker.js', { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (worker !== created) return;
    if (data.type === 'checkpoint') { void local('/lite/checkpoint', undefined, 'GET', undefined, null).catch(() => {}); return; }
    if (data.type === 'host') { void serveHost(data, created); return; }
    if (data.type === 'host-cancel') { hostRequests.get(data.id)?.abort(); return; }
    if (!active || data.id !== active.id) return;
    if (data.type === 'failure') active.reject(Object.assign(new Error(data.error.code), { status: data.error.status, code: data.error.code }));
    else if (data.type === 'result') active.resolve(data);
    active = undefined;
  };
  worker.onerror = () => { active?.reject(new Error('catalog-runtime-unavailable')); active = undefined; worker?.terminate(); worker = undefined; };
  return worker;
}
async function command(path: string, method: string, body: any, state: any, signal?: AbortSignal, cloudSync?: any, cloudShared?: any, profile: string | null = null) {
  if (signal?.aborted) throw Object.assign(new Error('cancelled'), { status: 499 });
  return new Promise<any>((resolve, reject) => {
    const cancel = () => { signal?.removeEventListener('abort', cancel); for (const abort of hostRequests.values()) abort.abort(); hostRequests.clear(); worker?.terminate(); worker = undefined; active = undefined; reject(Object.assign(new Error('cancelled'), { status: 499 })); };
    signal?.addEventListener('abort', cancel, { once: true });
    const done = () => signal?.removeEventListener('abort', cancel);
    active = { id: ++sequence, cancel, read: !path.startsWith('/lite/') && (method === 'GET' || /\/browse(?:\?|$)|^\/playback$/.test(path)), resolve: value => { done(); resolve(value); }, reject: error => { done(); reject(error); } };
    getWorker().postMessage({ type: 'request', id: active.id, path, method, body, state, actor, config, profile, cloudSync, cloudShared });
  });
}
export function cancelPendingReads() { if (active?.read) active.cancel(); }
let syncing: Promise<void> | undefined;
export async function synchronize(force = true): Promise<void> {
  if (!actor || !config) return;
  if (syncing) return syncing;
  const account = actor;
  const checkAccount = () => { if (actor?.id !== account.id || actor.role !== account.role) throw Object.assign(new Error('account-changed'), { status: 401 }); };
  return syncing = accountLock(account.id, async () => {
    checkAccount();
    let state = await readState(account.id);
    const pending = state?.sync?.pending ?? {};
    if (!force && !Object.keys(pending).length && !state?.shared?.pending && Date.now() - (state?.syncedAt ?? 0) < 60000) { lastSync = state.syncedAt; return; }
    const tables = new Set<string>();
    let sharedChanged = false;
    for (let round = 0; round < 40; round++) {
      checkAccount();
      const { response, submitted } = await exchangeSyncBatch(state, account.id, Object.values(pending), body => cloud('/lite/sync', body));
      if (response.pluginDelta && state?.shared?.value) response.shared={revision:response.pluginDelta.revision,value:{...state.shared.value,plugins:response.pluginDelta.plugins}};
      if (response.sharedDeferred) response.shared = await cloud('/lite/shared');
      checkAccount();
      const result = await command('/lite/sync-state', 'GET', {}, state, undefined, response, response.shared);
      state = result.state; await writeState(account.id, state);
      if (result.sharedConflict) {
        sessionStorage.setItem('moa-lite.shared-conflict', account.id);
        window.dispatchEvent(new Event('moa-lite:shared-conflict'));
      }
      for (const key of Object.keys(response.rows)) tables.add(JSON.parse(key)[0]);
      sharedChanged ||= Boolean(response.shared);
      for (const change of submitted) delete pending[change.key];
      if (!hasSendableChanges(Object.values(pending) as SyncChange[], response.protocol)) break;
    }
    checkAccount();
    if (account.role === 'admin' && state.shared?.pending) {
      const accepted = await cloud('/lite/shared', { revision: state.shared.revision, value: state.shared.pending }, 'PUT');
      sharedChanged = true;
      const result = await command('/lite/shared-accepted','GET',{},state,undefined,undefined,accepted);
      state = result.state; await writeState(account.id,state);
    }
    setPluginIndex(account.id,state.shared?.value?.plugins);
    if(localStorage.getItem('moa-lite.pending-plugin-data.'+account.id))
      void import('./plugin-storage').then(m=>m.reconcilePluginData(account.id,state.shared?.value?.plugins ?? [],cloud)).catch(()=>{});
    lastSync = state.syncedAt = Date.now(); await writeState(account.id, state);
    if (tables.size || sharedChanged) {
      const update = { accountId: account.id, tables: [...tables], sharedChanged };
      notifySync(update);
      channel?.postMessage(update);
    }
  }).finally(() => { syncing = undefined; });
}
const imageTickets = new Map<string, {url: string; expires: number}>();
async function materializeImages(value: any, path: string, account: string, profile: string | null) {
  function assertCurrentAccount() {
    if (actor?.id !== account) throw Object.assign(new Error('account-changed'), {status:401});
  }
  assertCurrentAccount();
  restoreImageTickets(account, imageTickets);
  const missing = new Map<string, any>();
  const visit = (v: any) => { if (!v || typeof v !== 'object') return; if (v.__image) { const key = v.__imageKey ?? JSON.stringify(v.__image); if ((imageTickets.get(key)?.expires ?? 0) < Date.now()) missing.set(key, v.__image); } else for (const child of Object.values(v)) visit(child); };
  visit(value);
  const entries = [...missing];
  for (let i = 0; i < entries.length; i += 100) {
    const batch = entries.slice(i, i + 100), tickets = await cloud('/lite/images', {images: batch.map(([, image]) => image)});
    assertCurrentAccount();
    batch.forEach(([key], index) => imageTickets.set(key, tickets[index]));
  }
  if (entries.length) persistImageTickets(account, imageTickets);
  const match = /^\/episodes\/([^/?]+)\/subtitles(?:\/|$)/.exec(path);
  const episode = value?.episodeId ?? (match && decodeURIComponent(match[1])) ?? undefined;
  const scope = subtitleScope(account,profile,episode);
  const sessionId = path === '/playback' ? value?.sessionId : undefined;
  if (sessionId) subtitleUrls.open(sessionId,scope);
  const output = materialize(value,scope,sessionId);
  while (imageTickets.size > 2048) imageTickets.delete(imageTickets.keys().next().value!);
  return output;
}
function materialize(value: any, scope: string, sessionId?: string): any {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => materialize(item,scope,sessionId));
  if (value.__image) return imageTickets.get(value.__imageKey ?? JSON.stringify(value.__image))?.url;
  const result: any = {};
  if (typeof value.__content === 'string') {
    result.url = subtitleUrls.get(scope,value,sessionId);
  }
  for (const [key, field] of Object.entries(value)) if (key !== '__content' && (key !== 'url' || !result.url)) result[key] = materialize(field,scope,sessionId);
  return result;
}
async function local(path: string, body?: any, method = body === undefined ? 'GET' : 'POST', signal?: AbortSignal, profile: string | null = localStorage.getItem('moa.profile')) {
  const account = actor;
  if (!account) throw Object.assign(new Error('login-required'), { status: 401 });
  return accountLock(account.id, async () => {
    if (actor?.id !== account.id || actor.role !== account.role) throw Object.assign(new Error('account-changed'), { status: 401 });
    const state = await readState(account.id), result = await command(path, method, body, state, signal, undefined, undefined, profile);
    result.state.syncedAt = state?.syncedAt ?? 0;
    await writeState(account.id, result.state);
    if (!path.startsWith('/lite/job/')) for (const id of result.resume ?? []) queueMicrotask(() => runTranslation(id, profile));
    return materializeImages(result.value,path,account.id,profile);
  });
}
function runTranslation(id: string, profile: string | null) {
  if (jobs.has(id) || !actor) return;
  const accountId = actor.id;
  const abort = new AbortController(); jobs.set(id, abort);
  void accountLock(`translation:${accountId}:${id}`, async () => {
    while (!abort.signal.aborted) {
      const step = await local('/lite/job/next', { id }, 'POST', abort.signal, profile); if (!step) break;
      let output, error;
      for (let attempt = 0; attempt <= step.retryCount; attempt++) {
        try { output = await cloud('/lite/translate', { lines: step.lines, context: step.context, model:step.model, endpoint:step.endpoint }, 'POST', abort.signal); break; }
        catch (failure: any) {
          error = failure.code ?? failure.message; if (abort.signal.aborted) return;
          if (failure.code === 'translation-busy') { attempt--; await translationDelay(Math.max(100, Math.min(60000, failure.retryAfter || 1000)), abort.signal); continue; }
          const delay = translationRetry(error, attempt, step.retryCount, step.keyCount ?? 1, step.interval);
          if (delay === null) break;
          await translationDelay(delay, abort.signal);
        }
      }
      await local('/lite/job/commit', { id, ...(output ? { output } : { error }) }, 'POST', abort.signal, profile);
      if (!output) break;
      await translationDelay(step.interval, abort.signal);
    }
  }).catch(() => {}).finally(() => jobs.delete(id));
}
const remote = /^\/(?:me$|health$|lite\/|admin\/(?:tmdb|catalog-providers)\/config|translation\/config|admin\/translation\/|admin\/accounts\/)/;
export async function liteFetch(path: string, init: RequestInit): Promise<Response> {
  const profile = new Headers(init.headers).get(PROFILE_HEADER) ?? localStorage.getItem('moa.profile');
  try {
    const endpoint = path.replace(/^\/api/, '');
    if (endpoint.startsWith('/playback/') && init.method === 'DELETE') { subtitleUrls.close(endpoint.split('/')[2]); releaseMedia(endpoint.split('/')[2]); releaseInline(endpoint.split('/')[2]); }
    if (remote.test(endpoint) && !endpoint.startsWith('/lite/plugin-data/')) {
      const generation = requestSession();
      const response = await fetch(path, init);
      if (generation !== requestSession()) throw new DOMException('Session changed', 'AbortError');
      if (endpoint === '/me' && response.ok && actor) {
        const current = await response.clone().json();
        if (generation !== requestSession()) throw new DOMException('Session changed', 'AbortError');
        if (current.id !== actor.id || current.role !== actor.role) { resetRuntime(); window.dispatchEvent(new Event('moa:profile-required')); }
        else actor = current;
      }
      if (response.ok && init.method === 'PATCH' && endpoint.startsWith('/admin/')) configAt = 0;
      return response;
    }
    await ready();
    if (Date.now() - configAt > 30000) {
      try { config = await cloud('/lite/config'); }
      catch (error: any) { if (error.status === 401 || error.status === 403 || !config) throw error; }
      configAt = Date.now();
    }
    const method = init.method ?? 'GET', body = init.body ? JSON.parse(String(init.body)) : undefined;
    const permission = endpoint === '/playback' && method === 'POST' ? 'video.watch'
      : /^\/episodes\/[^/]+\/subtitles\/(?:jimaku\/)?translate$/.test(endpoint) && method === 'POST' ? 'subtitles.translate'
      : /^\/episodes\/[^/]+\/subtitles\/online(?:\?|$)/.test(endpoint) ? 'subtitles.add' : null;
    if (permission) {
      const access = await cloud('/lite/access',{permission},'POST',init.signal ?? undefined);
      if (actor) actor.permissions = access.permissions;
    }
    if (/^\/(?:plugins$|admin\/plugins(?:\/|$)|plugin-runtime(?:\/|$))/.test(endpoint)) {
      const {pluginRequest} = await import('./plugin-runtime');
      const value = await pluginRequest(endpoint,method,body,profile,actor!,cloud,
        (path,data)=>local(path,data,'POST',init.signal ?? undefined,profile),
        ()=>{ channel?.postMessage({accountId:actor!.id,pluginChanged:true}); scheduleSync(0); },init.signal ?? undefined);
      return Response.json(value);
    }
    const translationId = /^\/translations\/([^/?]+)$/.exec(endpoint)?.[1];
    if (method === 'DELETE' && translationId) jobs.get(translationId)?.abort();
    const value = await local(endpoint, body, method, init.signal ?? undefined, profile);
    if (endpoint === '/playback' && value && !value.edl) { const inline = materializeInline(value); try { if (await prepareMedia(value.sessionId, inline?.url ?? value.url, inline?.headers ?? value.headers, value.mime, inline?.playlist)) value.transport = 'connector'; } catch { /* Direct playback remains available without connector permission. */ } }
    if (endpoint.startsWith('/playback/') && method === 'DELETE') { releaseMedia(endpoint.split('/')[2]); releaseInline(endpoint.split('/')[2]); }
    if (value?.state && ['queued', 'running'].includes(value.state) && value.id) runTranslation(value.id, profile);
    if (endpoint === '/progress') scheduleSync(10000);
    else if (method !== 'GET' && !endpoint.startsWith('/lite/plugin-data/') && endpoint !== '/media/popular' && endpoint !== '/media/groups/resolve' && !/^\/sources\/[^/]+\/browse(?:\?|$)/.test(endpoint)) scheduleSync();
    else if (Date.now() - lastSync > 60000) scheduleSync(1500, false);
    if (endpoint.startsWith('/playback/') && method === 'DELETE') void synchronize().catch(() => {});
    return value === undefined ? new Response(null, { status: 204 }) : new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
  } catch (error: any) { return new Response(JSON.stringify({ error: error.code ?? error.message ?? 'runtime-error' }), { status: error.status ?? 502, headers: { 'Content-Type': 'application/json' } }); }
}
const documentLogin = loginGeneration();
export async function beforeLogout() {
  // Preserve offline changes when this browser explicitly ends its own login.
  if (actor) await synchronize().catch(() => {});
}
export async function afterLogout(account = actor?.id ?? localStorage.getItem('moa-lite.account'), broadcast = true) {
  if (account && account !== localStorage.getItem('moa-lite.account')) return;
  if (broadcast) channel?.postMessage({ logoutAccountId: account, previous: documentLogin, generation: loginGeneration() });
  window.dispatchEvent(new CustomEvent('moa:session-ended', { detail: { accountId: account } }));
  resetRuntime();
  if (account) {
    clearImageTickets(account);
    await (await import('./plugin-cache')).prunePlugins(account,[]).catch(()=>{});
    await (await import('../../web/src/player/subtitle-file-cache')).forgetSubtitleFiles(account);
  }
}
function resetRuntime() {
  setPluginIndex('');
  sessionStorage.removeItem('moa-lite.shared-conflict');
  syncFailures = 0; syncRetryAt = 0; lastSync = 0;
  if (actor) clearImageTickets(actor.id);
  clearTimeout(syncTimer); for (const abort of jobs.values()) abort.abort();
  for (const abort of hostRequests.values()) abort.abort(); hostRequests.clear();
  releaseAllMedia(); releaseAllInline(); subtitleUrls.clear(); imageTickets.clear();
  active?.reject(Object.assign(new Error('login-required'), { status: 401 })); active = undefined;
  worker?.terminate(); worker = undefined; actor = undefined; bootstrap = undefined; config = undefined; configAt = 0;
  localStorage.removeItem('moa.profile');
}
setInterval(() => { if (document.visibilityState === 'visible') void backgroundSync(); }, 60000);
document.addEventListener('visibilitychange', () => { void backgroundSync(); });
window.addEventListener('online', () => { syncRetryAt = 0; void backgroundSync(true); });
window.addEventListener('pagehide', () => { for (const abort of jobs.values()) abort.abort(); void synchronize().catch(() => {}); });
function notifySync(update: { tables?: string[]; sharedChanged?: boolean }) {
  if (!update.tables || update.sharedChanged) window.dispatchEvent(new Event('moa-lite:changed'));
  else window.dispatchEvent(new CustomEvent('moa:catalog-synced', { detail: { tables: update.tables } }));
}
channel?.addEventListener('message', event => {
  if (event.data.logoutAccountId && event.data.logoutAccountId === localStorage.getItem('moa-lite.account') &&
      event.data.previous === documentLogin && event.data.generation === loginGeneration()) {
    void finishLoginSession(undefined, () => afterLogout(event.data.logoutAccountId, false));
  }
  else if (actor && (event.data.activeAccountId && event.data.activeAccountId !== actor.id)) { resetRuntime(); window.dispatchEvent(new Event('moa:profile-required')); }
  else if (actor && event.data.accountId === actor.id) {
    const id=actor.id;
    if (event.data.pluginChanged) scheduleSync(0);
    if (event.data.sharedChanged) void readState(id).then(state=>{if(actor?.id===id)setPluginIndex(id,state?.shared?.value?.plugins);});
    notifySync(event.data);
  }
});

window.addEventListener('pagehide', releaseAllInline);
