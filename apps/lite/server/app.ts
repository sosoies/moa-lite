import {readShared, saveShared, runtimePreferences} from './source-preferences.js';
import { CatalogProviderBroker, catalogKeyView, changeCatalogKey } from './catalog-keys.js';
import { recommendationFeedback } from './recommendation-feedback.js';
import {pluginRoute} from './plugins.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { RedisDocuments, MemoryDocuments, updateDocument, type DocumentStore } from './documents.js';
import { authenticate, handleAuth, AuthCache, sessionToken } from './auth.js';
import { decrypt, encrypt } from './secrets.js';
import { profilePins } from './profile-pins.js';
import { removedProfileData, synchronize } from './sync.js';
import { sourceHttp } from './network.js';
import { TranslationClient } from '../../server/src/translation/client.js';
import { readTranslation, storeTranslation, translationView, patchTranslation, endpointId, keyId } from './translation-settings.js';
import { convertSubtitle } from '@moa/subtitles-ko';
import { searchOnlineSubtitles } from './subtitles.js';
import { parseRepository } from '@moa/extensions';
import { Jimaku } from '../../../apps/server/src/translation/jimaku.js';
import { Store } from '../../../apps/server/src/db.js';
import { Catalog } from '../../../apps/server/src/catalog.js';
import { SqliteDatabase } from '../sqlite.js';
import { sqlite } from './auth.js';
import { RuntimeDiagnostics, createQuotaReader, vercelLimits } from './diagnostics.js';
import { InstanceRateLimiter } from './rate-limit.js';
const MAX_BODY = 4_000_000;
function json(res: ServerResponse, status: number, value: any) {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_BODY) { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end('{"error":"payload-limit"}'); return; }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(body);
}
async function body(req: IncomingMessage) {
  const parsed = (req as IncomingMessage & { body?: any }).body;
  if (parsed !== undefined) {
    const type = String(req.headers['content-type'] ?? '').split(';')[0];
    const value = Buffer.isBuffer(parsed) ? parsed : typeof parsed === 'string' ? Buffer.from(parsed) : type === 'application/x-www-form-urlencoded' ? Buffer.from(new URLSearchParams(parsed).toString()) : Buffer.from(JSON.stringify(parsed));
    if (value.length > MAX_BODY) throw Object.assign(new Error('payload-limit'), { statusCode: 413 });
    return value;
  }
  const chunks: Buffer[] = []; let length = 0;
  for await (const chunk of req) { length += chunk.length; if (length > MAX_BODY) throw Object.assign(new Error('payload-limit'), { statusCode: 413 }); chunks.push(Buffer.from(chunk)); }
  return Buffer.concat(chunks);
}
const safeTmdb = (value: any) => ({ configured: !!(value.token || value.apiKey), source: value.token || value.apiKey ? 'database' : 'none', credentialType: value.token ? 'token' : value.apiKey ? 'apiKey' : null, hasSavedCredential: !!(value.token || value.apiKey), ...(value.revision ? { revision: value.revision } : {}) });
export function createLiteApplication(options: { store?: DocumentStore; secret?: string; setupCode?: string; origin?: string; dev?: boolean; transport?: typeof sourceHttp; catalogFetch?: typeof fetch; tmdbFetch?: typeof fetch; translationFetch?: typeof fetch } = {}) {
  const providerBroker = new CatalogProviderBroker(options.catalogFetch);
  const secret = options.secret ?? process.env.APP_SECRET ?? '', setupCode = options.setupCode ?? process.env.SETUP_CODE ?? '';
  const origin = options.origin ?? process.env.APP_URL ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://127.0.0.1:5180');
  const allowedOrigins = [...new Set([origin, ...[process.env.VERCEL_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL].filter(Boolean).map(host => `https://${host}`)])];
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL, redisToken = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  const backingStore = options.store ?? (redisUrl && redisToken ? new RedisDocuments(redisUrl, redisToken, process.env.AUTH_NAMESPACE ?? 'moa-lite') : options.dev ? new MemoryDocuments() : null);
  const authCache = new AuthCache(), limiter = new InstanceRateLimiter();
  const store: DocumentStore | null = backingStore && {
    get: key => backingStore.get(key),
    transact: backingStore.transact && (async changes => {
      const auth = changes.some(change => change.key === 'auth' && change.write);
      if (auth) authCache.invalidate();
      try { return await backingStore.transact!(changes); }
      finally { if (auth) authCache.invalidate(); }
    }),
    rate: (key, limit, seconds) => backingStore.rate(key, limit, seconds),
    async compareSet(key, revision, value, ttl) {
      if (key === 'auth') authCache.invalidate();
      try { return await backingStore.compareSet(key, revision, value, ttl); }
      finally { if (key === 'auth') authCache.invalidate(); }
    },
  };
  const missing = [...(secret.length < 32 ? ['APP_SECRET'] : []), ...(!/^[A-Z0-9]{4}(?:-[A-Z0-9]{4}){3}$/i.test(setupCode) ? ['SETUP_CODE'] : []), ...(!store ? ['UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN'] : [])];
  const diagnostics = new RuntimeDiagnostics(), quotas = createQuotaReader();
  return { store, async handle(req: IncomingMessage, res: ServerResponse) {
    diagnostics.track(req, res);
    const abort = new AbortController(); req.on('aborted', () => abort.abort()); res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    try {
      const url = new URL(req.url ?? '/', origin), path = url.pathname;
      if (path === '/api/health') { json(res, missing.length ? 503 : 200, { ok: !missing.length, version: '0.1.0', name: 'moa-lite', ...(missing.length ? { missing } : {}) }); return; }
      if (missing.length || !store) { json(res, 503, { error: 'hosting-not-configured', missing }); return; }
      const requestOrigin = `${origin.startsWith('https:') ? 'https' : 'http'}://${req.headers.host}`;
      if (!allowedOrigins.includes(requestOrigin)) { json(res, 400, { error: 'invalid-origin' }); return; }
      const mutation = !['GET', 'HEAD'].includes(req.method ?? 'GET');
      if (mutation && path.startsWith('/api/') && req.headers.origin !== requestOrigin) { json(res, 403, { error: 'csrf-required' }); return; }
      const raw = await body(req);
      if (path.startsWith('/__moa/')) {
        if (mutation) {
          const peer = String(req.headers['x-vercel-forwarded-for'] ?? req.socket.remoteAddress ?? 'unknown').split(',')[0];
          if (!await store.rate(`auth:${createHash('sha256').update(peer).digest('hex')}`, 30, 600)) { json(res, 429, { error: 'rate-limited' }); return; }
        }
        await handleAuth(store, req, res, raw, { secret, setupCode, origin, allowedOrigins });
        return;
      }
      if (path === '/api/lite/image' && req.method === 'GET') {
        const viewer = await authenticate(store, req, authCache);
        if (!viewer) { json(res, 401, { error: 'login-required' }); return; }
        const ticket = url.searchParams.get('ticket');
        let image;
        try { image = ticket ? decrypt(ticket, secret) : null; }
        catch { throw Object.assign(new Error('invalid-image-ticket'), { statusCode: 403 }); }
        if (!image || image.accountId !== viewer.id || !Number.isFinite(image.expires) || image.expires <= Date.now()) {
          throw Object.assign(new Error('image-expired'), { statusCode: 403 });
        }
        const etag = '"' + createHash('sha256').update(ticket!).digest('base64url') + '"';
        const cacheHeaders = { 'Cache-Control': 'private, no-cache', Vary: 'Cookie', ETag: etag };
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, cacheHeaders); res.end(); return; }
        const wire = await (options.transport ?? sourceHttp)({url:image.url,headers:image.headers}, abort.signal);
        if (wire.statusCode !== 200 || !/^image\/(?:png|jpe?g|webp|gif|avif|bmp|x-icon)(?:;|$)/i.test(wire.contentType)) throw new Error('invalid-image');
        res.writeHead(200, { 'Content-Type': wire.contentType, ...cacheHeaders, 'X-Content-Type-Options': 'nosniff' });
        res.end(Buffer.from(wire.bytes, 'base64')); return;
      }
      const refreshSession = path === '/api/lite/sync' || path === '/api/me';
      // Recheck the role before privileged operations and the permission before playback or a paid request.
      const adminAction = path.startsWith('/api/admin/') || (path === '/api/lite/shared' && req.method === 'PUT') ||
        /^\/api\/lite\/plugins\/(install|toggle|remove|rollback|data)\//.test(path);
      if (adminAction || ['/api/lite/access','/api/lite/translate','/api/lite/source-preferences'].includes(path)) authCache.invalidate();
      const actor = await authenticate(store, req, authCache, refreshSession ? { res, secure: origin.startsWith('https:') } : undefined);
      if (!actor) { json(res, 401, { error: 'login-required' }); return; }
      let input: any = {}; if (raw.length) { try { input = JSON.parse(raw.toString('utf8')); } catch { json(res, 400, { error: 'invalid-json' }); return; } }
      const admin = () => { if (actor.role !== 'admin') throw Object.assign(new Error('admin-required'), { statusCode: 403 }); };
      if (path === '/api/lite/recommendation-feedback' && req.method === 'POST') {
        json(res,200,await recommendationFeedback(store,actor.id,input)); return;
      }
      if (path === '/api/lite/diagnostics' && req.method === 'GET') {
        admin();
        if (!limiter.rate(`diagnostics:${actor.id}`, 30, 60)) { json(res, 429, { error: 'rate-limited' }); return; }
        json(res, 200, { limitsCheckedAt: '2026-10-05', vercel: { status: 'dashboard-only', metrics: vercelLimits, dashboard: 'https://vercel.com/dashboard/usage' },
          upstash: await quotas(), runtime: diagnostics.snapshot(), byedpi: { enabled: process.env.BYEDPI_ENABLED !== '0', strategy: process.env.BYEDPI_STRATEGY ?? 'tlsrec' } }); return;
      }
      if (path.startsWith('/api/lite/profile-pins/')) {
        const action = path.slice('/api/lite/profile-pins/'.length);
        if (req.method !== (action === 'status' ? 'GET' : 'POST')) { json(res,405,{ error:'method-not-allowed' }); return; }
        json(res,200,await profilePins(store,actor.id,sessionToken(req)!,action,input)); return;
      }
      if (path === '/api/lite/access' && req.method === 'POST') {
        if (!['video.watch','subtitles.add','subtitles.translate'].includes(input.permission)) throw new Error('invalid-request');
        if (!actor.permissions.includes(input.permission)) { json(res,403,{error:'permission-denied'}); return; }
        json(res,200,{permissions:actor.permissions}); return;
      }
      if (path === '/api/me') { const { profileGate, ...account } = actor; json(res, 200, account); return; }
      if (!limiter.rate(`api:${actor.id}`, 3000, 3600)) { json(res, 429, { error: 'rate-limited' }); return; }
      if (path.startsWith('/api/lite/plugins/')) {
        json(res,200,await pluginRoute(store,actor,req.method ?? 'GET',path.slice('/api/lite/plugins'.length),input)); return;
      }
      if (path === '/api/lite/sync' && req.method === 'POST') {
        if (input.accountId !== undefined && input.accountId !== actor.id) { json(res, 401, { error: 'account-changed' }); return; }
        if (input.sharedRevision !== undefined && (!Number.isSafeInteger(input.sharedRevision) || input.sharedRevision < 0)) throw new Error('invalid-sync');
        const result = await synchronize(store, actor.id, input);
        let shared, pluginDelta;
        if (input.sharedRevision !== undefined) {
          const row = await readShared(store,secret);
          if (row.revision !== input.sharedRevision) {
            if (input.protocol===2 && typeof input.sourceRevision==='number' && row.value?.sourceRevision===input.sourceRevision)
              pluginDelta={revision:row.revision,plugins:row.value.plugins ?? []};
            else shared=row;
          }
        }
        const envelope = { ...result, ...(pluginDelta ? {pluginDelta} : {}), ...(input.protocol === 2 ? { protocol: 2 } : {}) };
        if (input.protocol === 2 && shared && Buffer.byteLength(JSON.stringify({ ...envelope, shared })) > MAX_BODY) {
          json(res, 200, { ...envelope, sharedDeferred: true });
        } else json(res, 200, { ...envelope, ...(shared ? { shared } : {}) });
        return;
      }
      const purge = /^\/api\/admin\/accounts\/([\w-]{1,80})\/data$/.exec(path);
      if (purge && req.method === 'DELETE') {
        admin();
        if ((await store.get('sync:' + purge[1])).value?.deleted) {
          res.writeHead(204); res.end(); return;
        }
        await updateDocument(store, `sync:${purge[1]}`, (doc: any) => {
          doc ??= { revision: 0, rows: {} };
          for (const key of Object.keys(doc.rows)) doc.rows[key] = { version: ++doc.revision, value: null };
          return doc;
        }, 0, () => removedProfileData(store, purge[1]));
        res.writeHead(204); res.end(); return;
      }
      if (path === '/api/lite/source-preferences' && req.method === 'POST') {
        json(res,200,await runtimePreferences(store,secret,input.id,input.ref,actor.role==='admin')); return;
      }
      if (path === '/api/lite/shared') {
        if (req.method === 'PUT') {
          admin(); validateShared(input.value);
          json(res,200,await saveShared(store,secret,input.revision,input.value));
        } else if (req.method === 'GET') json(res,200,await readShared(store,secret));
        else throw new Error('invalid-request');
        return;
      }
      const needsSecrets = ['/api/admin/catalog-providers/config','/api/lite/boxoffice','/api/lite/trailer-check'].includes(path) || path === '/api/lite/config' || path === '/api/lite/tmdb' || path === '/api/lite/translate' || path.startsWith('/api/admin/tmdb/') || path.startsWith('/api/admin/translation/') || path === '/api/translation/config';
      const secretsRow = needsSecrets ? await store.get('secrets') : { revision: 0, value: null }, secrets = decrypt(secretsRow.value ?? undefined, secret);
      if (path === '/api/admin/catalog-providers/config') {
        admin();
        if (req.method === 'PATCH') {
          secrets.catalogKeys = changeCatalogKey(secrets.catalogKeys, input);
          if (!await store.compareSet('secrets',secretsRow.revision,encrypt(secrets,secret))) throw new Error('storage-conflict');
        } else if (req.method !== 'GET') throw new Error('invalid-request');
        json(res,200,catalogKeyView(secrets.catalogKeys)); return;
      }
      if (path === '/api/lite/boxoffice' && req.method === 'POST') {
        json(res,200,await providerBroker.boxoffice(input,secrets.catalogKeys,abort.signal)); return;
      }
      if (path === '/api/lite/trailer-check' && req.method === 'POST') {
        json(res,200,await providerBroker.trailers(input,secrets.catalogKeys)); return;
      }
      if (path === '/api/admin/tmdb/config') {
        admin();
        if (req.method === 'PATCH') {
          if (Object.keys(input).length !== 1 || !(input.clear === true || typeof input.token === 'string' && /^[\w.-]{16,4096}$/.test(input.token) || typeof input.apiKey === 'string' && /^[a-f0-9]{32}$/i.test(input.apiKey))) throw new Error('invalid-request');
          secrets.tmdb = input.clear ? {} : { ...input, revision: secretsRow.revision + 1 };
          if (!await store.compareSet('secrets', secretsRow.revision, encrypt(secrets, secret))) throw new Error('storage-conflict');
        }
        json(res, 200, safeTmdb(secrets.tmdb ?? {})); return;
      }
      if (path === '/api/lite/config') {
        if (req.headers['x-moa-access-version'] !== '1' && (actor.permissions.length < 3 || actor.profileGate)) {
          json(res,403,{error:'client-update-required'}); return;
        }
        json(res, 200, { ...catalogKeyView(secrets.catalogKeys), tmdb: safeTmdb(secrets.tmdb ?? {}), translation: {...translationView(readTranslation(secrets)),keys:[]} }); return; }
      if (path === '/api/lite/tmdb' && req.method === 'POST') {
        const target = new URL(input.url);
        if (target.origin !== 'https://api.themoviedb.org' || !target.pathname.startsWith('/3/') || target.username || target.password || target.hash) throw new Error('invalid-request');
        const key = secrets.tmdb ?? {}; if (!key.token && !key.apiKey) throw new Error('tmdb-not-configured');
        target.searchParams.delete('api_key'); if (key.apiKey) target.searchParams.set('api_key', key.apiKey);
        const response = await (options.tmdbFetch ?? fetch)(target, { headers: { accept: 'application/json', ...(key.token ? { authorization: `Bearer ${key.token}` } : {}) }, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]) });
        const retryAfter = response.status === 429 ? response.headers.get('retry-after') : null;
        if (!response.ok) await response.body?.cancel();
        json(res, 200, { status: response.status, value: response.ok ? await response.json() : null, ...(retryAfter ? { retryAfter } : {}) }); return;
      }
      if (path === '/api/translation/config') {
        const view = translationView(readTranslation(secrets));
        json(res,200,actor.role==='admin' ? view : {...view,keys:[]}); return;
      }
      if (path === '/api/admin/translation/config' && req.method === 'PATCH') {
        admin(); const next = patchTranslation(readTranslation(secrets), input);
        storeTranslation(secrets,next);
        if (!await store.compareSet('secrets', secretsRow.revision, encrypt(secrets, secret))) throw new Error('storage-conflict');
        json(res, 200, translationView(next)); return;
      }
      const testKeyId = /^\/api\/admin\/translation\/keys\/([0-9a-f]{16})\/test$/.exec(path)?.[1];
      if (testKeyId && req.method === 'POST') {
        admin();
        const cfg = readTranslation(secrets), key = cfg.apiKeys.find(k => keyId(k) === testKeyId);
        if ((input.expectedEndpoint !== undefined && input.expectedEndpoint !== endpointId(cfg)) ||
            (input.model !== undefined && input.model !== cfg.model)) throw Object.assign(new Error('translation-config-changed'), {statusCode:409});
        if (!key) throw Object.assign(new Error('translation-key-not-found'), { statusCode:404 });
        let result: {ok:boolean;error?:string} = {ok:true};
        try {
          await new TranslationClient(options.translationFetch).translate(key,cfg.model,[{id:0,text:'Hello.'}],{title:'',sourceLanguage:'en'},AbortSignal.any([abort.signal,AbortSignal.timeout(30000)]),cfg);
        } catch (error: any) {
          if (abort.signal.aborted) throw error;
          result = {ok:false,error:error.error ?? 'translation-unavailable'};
        }
        // Concurrent explicit tests merge only their own result, provided the endpoint, key and model still match.
        const saved = await updateDocument(store,'secrets',(ciphertext:string) => {
          const current = decrypt(ciphertext,secret), active = readTranslation(current);
          if (endpointId(cfg) !== endpointId(active) || active.model !== cfg.model || !active.apiKeys.includes(key)) throw Object.assign(new Error('translation-config-changed'),{statusCode:409});
          active.tests[testKeyId] = result; storeTranslation(current,active); return encrypt(current,secret);
        });
        json(res,200,translationView(readTranslation(decrypt(saved.value,secret)))); return;
      }
      if (path === '/api/admin/translation/models' && req.method === 'GET') {
        admin(); const cfg = readTranslation(secrets);
        if (!cfg.apiKeys.length) throw new Error('translation-not-configured');
        json(res,200,{ models:await new TranslationClient(options.translationFetch).models(cfg.apiKeys[0],abort.signal,cfg) }); return;
      }
      if (path === '/api/lite/translate' && req.method === 'POST') {
        const cfg = readTranslation(secrets);
        if (!actor.permissions.includes('subtitles.translate')) throw Object.assign(new Error('permission-denied'), {statusCode:403});
        if ((input.endpoint ?? endpointId({provider:'gemini',baseUrl:'https://generativelanguage.googleapis.com/v1beta'})) !== endpointId(cfg) || input.model !== undefined && input.model !== cfg.model) throw Object.assign(new Error('translation-config-changed'),{statusCode:409});
        if (!cfg.enabled) throw new Error('translation-disabled'); if (!cfg.apiKeys.length) throw new Error('translation-not-configured');
        if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > cfg.batchSize || input.lines.some((line: any) => !Number.isInteger(line.id) || typeof line.text !== 'string' || line.text.length > 18000) || JSON.stringify(input).length > 150000) throw new Error('invalid-request');
        const turn = await updateDocument(store, 'translation-turn', (saved: any) => {
          const now = Date.now();
          if (saved?.until > now) throw Object.assign(new Error('translation-busy'), { statusCode: 429, retryAfter: saved.until - now });
          return { counter: (saved?.counter ?? -1) + 1, until: now + cfg.requestIntervalMs };
        });
        // Exactly one provider request per invocation. Browser retries rotate to the next key.
        const key = cfg.apiKeys[turn.value.counter % cfg.apiKeys.length];
        const result = await new TranslationClient(options.translationFetch).translate(key, cfg.model, input.lines, input.context ?? { title: '', sourceLanguage: '' }, abort.signal, cfg);
        json(res, 200, result); return;
      }
      if (path === '/api/lite/convert' && req.method === 'POST') { if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > 1024 * 1024) throw new Error('invalid-request'); json(res, 200, convertSubtitle(input.content, input.format)); return; }
      if (path === '/api/lite/subtitles' && req.method === 'POST') {
        if (typeof input.title !== 'string' || input.title.length > 300 || !Number.isFinite(input.episode) || input.episode < 0 || !Number.isInteger(input.season) || input.season < 1) throw new Error('invalid-request');
        json(res, 200, await searchOnlineSubtitles(input, abort.signal)); return;
      }
      if ((path === '/api/lite/jimaku' || path === '/api/lite/jimaku/file') && req.method === 'POST') {
        const sql = await sqlite(), saved = path.endsWith('/file') ? await store.get(`jimaku:${actor.id}:${input.searchId}`) : null;
        if (path.endsWith('/file') && !saved?.value) throw new Error('jimaku-search-expired');
        const database = new SqliteDatabase(sql), db = new Store('/tmp/moa-lite', database as any), catalog = new Catalog(db);
        db.db.exec('CREATE TABLE IF NOT EXISTS source_media(media_id TEXT PRIMARY KEY,source_id TEXT,url TEXT,detail_at INTEGER DEFAULT 0)');
        const context = saved?.value?.context ?? input;
        if (typeof context.title !== 'string' || context.title.length > 300 || !Number.isInteger(context.season) || context.season < 1 || !Number.isFinite(context.episode)) throw new Error('invalid-request');
        db.run('INSERT INTO profiles VALUES(?,?,?,?,?,?,?)', 'profile', 'profile', 'violet', 0, new Date().toISOString(), actor.id, null);
        db.run('INSERT INTO media VALUES(?,NULL,?,?,?,?)', 'media', context.title, context.type ?? 'anime', '{}', new Date().toISOString());
        db.run('INSERT INTO episodes VALUES(?,?,?,?,?,?,NULL)', 'episode', 'media', context.season, context.episode, context.title, 0);
        const jimaku = new Jimaku(db, catalog);
        try {
          if (saved?.value) {
            (jimaku as any).searches.set(input.searchId, { profile: 'profile', episode: 'episode', expires: Date.now() + 60000, result: saved.value.result, files: new Map(saved.value.files) });
            const value = await jimaku.translate('episode', 'profile', input.searchId, input.candidateId, { config: () => ({ configured: true, enabled: true }), start: (_id: string, _profile: string, content: any) => content } as any);
            json(res, 200, value);
          } else {
            const result = await jimaku.search('episode', 'profile', { title: context.title, season: context.season, episode: context.episode });
            const record = (jimaku as any).searches.get(result.searchId);
            await store.compareSet(`jimaku:${actor.id}:${result.searchId}`, 0, { context, result, files: [...record.files] }, 1800);
            json(res, 200, result);
          }
        } finally { await jimaku.close(); database.close(); }
        return;
      }
      if (path === '/api/lite/http' && req.method === 'POST') { json(res, 200, await (options.transport ?? sourceHttp)(input, abort.signal)); return; }
      if (path === '/api/lite/images' && req.method === 'POST') {
        if (!Array.isArray(input.images) || input.images.length > 100) throw new Error('invalid-request');
        const expires = Date.now() + 3600000;
        const tickets = input.images.map((image: any) => {
          if (typeof image?.url !== 'string' || image.url.length > 8192 || !image.headers || typeof image.headers !== 'object' || Array.isArray(image.headers) || Object.keys(image.headers).length > 32 || Object.entries(image.headers).some(([key,value]) => !/^[a-zA-Z0-9-]{1,80}$/.test(key) || typeof value !== 'string' || value.length > 8192 || /[\r\n]/.test(value))) throw new Error('invalid-request');
          return {url: '/api/lite/image?ticket=' + encodeURIComponent(encrypt({...image, accountId:actor.id, expires},secret)), expires};
        });
        json(res,200,tickets); return;
      }
      json(res, 404, { error: 'not-found' });
    } catch (error: any) {
      if (res.headersSent) { res.destroy(); return; }
      const code = error.error ?? error.message ?? 'internal-error';
      const safe = /^[a-z][a-z0-9_-]{2,100}$/.test(code) ? code : 'internal-error';
      json(res, error.statusCode ?? (/invalid|payload|limit|disabled|not-configured/.test(safe) ? 400 : /conflict/.test(safe) ? 409 : 502), { error: safe, ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) });
    }
  } };
}
function validateShared(value: any) {
  if (!value || !Array.isArray(value.repositories) || !Array.isArray(value.sources) || value.repositories.length > 30 || value.sources.length > 100 || JSON.stringify(value).length > 2_000_000) throw new Error('invalid-request');
  for (const repo of value.repositories) { const url = new URL(repo.url); if (url.protocol !== 'https:' || url.username || url.password || repo.kind !== 'mangayomi-js') throw new Error('invalid-request'); }
  const backups=value.backups ?? [];
  if (!Array.isArray(backups) || backups.length>value.sources.length || new Set(backups.map(row=>row.source_id)).size!==backups.length) throw new Error('invalid-request');
  const installed=new Set(value.sources.map((row:any)=>row.id));
  if (installed.size!==value.sources.length) throw new Error('invalid-request');
  for (const backup of backups) {
    if (!installed.has(backup.source_id) || typeof backup.code!=='string') throw new Error('invalid-request');
    if (!backup.sha256) backup.sha256=createHash('sha256').update(backup.code).digest('hex');
  }
  for (const source of [...value.sources,...backups]) {
    const entry = JSON.parse(source.installed_entry ?? source.entry);
    if (entry.format !== 'mangayomi-js' || !/^[a-f0-9]{40}$/.test(source.id ?? source.source_id) || typeof source.code !== 'string' || Buffer.byteLength(source.code) > 1024 * 1024 || createHash('sha256').update(source.code).digest('hex') !== source.sha256) throw new Error('invalid-request');
    parseRepository([{ ...entry, sourceCodeLanguage: 1 }]);
  }
}
