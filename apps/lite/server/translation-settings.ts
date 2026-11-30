import { createHash } from 'node:crypto';
import { DEFAULT_ENDPOINT, DEFAULT_MODEL, ENDPOINTS, normalizeEndpoint, validKey, validModel, type Endpoint } from '../../server/src/translation/endpoint.js';
import { validGeminiKey } from '../../server/src/translation/gemini.js';

type KeyTest = { ok: boolean; error?: string };
type Credentials = { apiKeys: string[]; model: string; tests: Record<string, KeyTest> };
type TranslationSettings = Credentials & Endpoint & {
  enabled: boolean; batchSize: number; requestIntervalMs: number; retryCount: number; saved: Record<string, Credentials>;
};
export const keyId = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16);
export const endpointId = (endpoint: Endpoint) => JSON.stringify([endpoint.provider, endpoint.baseUrl]);
export function translationSettings(value?: Partial<TranslationSettings>): TranslationSettings {
  return { ...DEFAULT_ENDPOINT, model: DEFAULT_MODEL, enabled: true, batchSize: 120, requestIntervalMs: 1000,
    retryCount: 2, apiKeys: [], ...value, tests: { ...value?.tests }, saved: { ...value?.saved } };
}
// Older deployments spread every field except apiKeys into responses. Their configuration
// must contain only the original Gemini fields, including when Vercel serves mixed versions.
type SecretConfig = {translation?:Partial<TranslationSettings>; translationProviders?:TranslationSettings};
export function readTranslation(secrets: SecretConfig): TranslationSettings {
  const stored = secrets.translationProviders;
  if (!stored) return translationSettings(secrets.translation);
  const legacy = secrets.translation;
  if (endpointId(stored) === endpointId(DEFAULT_ENDPOINT)) {
    return translationSettings({ ...stored, ...legacy, provider:stored.provider, baseUrl:stored.baseUrl });
  }
  const cfg = translationSettings(stored);
  if (legacy?.apiKeys?.length) {
    const id = endpointId(DEFAULT_ENDPOINT), previous = cfg.saved[id];
    cfg.saved[id] = { apiKeys:[...new Set([...(previous?.apiKeys ?? []), ...legacy.apiKeys])].slice(0,20),
      model:legacy.model ?? previous?.model ?? DEFAULT_MODEL, tests:previous?.tests ?? {} };
  }
  return cfg;
}
export function storeTranslation(secrets: SecretConfig, cfg: TranslationSettings) {
  const standard = endpointId(cfg) === endpointId(DEFAULT_ENDPOINT);
  secrets.translationProviders = cfg;
  secrets.translation = { enabled: standard && cfg.enabled, model: standard ? cfg.model : DEFAULT_MODEL,
    apiKeys: standard ? cfg.apiKeys : [], batchSize:cfg.batchSize, requestIntervalMs:cfg.requestIntervalMs, retryCount:cfg.retryCount };
}
export function translationView(value?: Partial<TranslationSettings>) {
  const { provider, baseUrl, enabled, batchSize, requestIntervalMs, retryCount, model, apiKeys, tests } = translationSettings(value);
  return { provider, baseUrl, enabled, batchSize, requestIntervalMs, retryCount, model, configured: !!apiKeys.length,
    keys: apiKeys.map((key, i) => ({ id: keyId(key), label: key.length > 8 ? `키 ${i+1} · …${key.slice(-4)}` : `키 ${i+1}`, test: tests[keyId(key)] })) };
}
export function patchTranslation(value: Partial<TranslationSettings> | undefined, input: Record<string, any>) {
  const cfg = translationSettings(value);
  const fields = ['provider','baseUrl','expectedEndpoint','apiKey','addKeys','removeKeyIds','model','enabled','clearKey','batchSize','requestIntervalMs','retryCount'];
  if (Object.keys(input).some(k => !fields.includes(k))) throw new Error('invalid-request');
  const provider = input.provider ?? cfg.provider;
  if (!Object.hasOwn(ENDPOINTS,provider) || input.model !== undefined && !validModel(input.model) ||
    input.enabled !== undefined && typeof input.enabled !== 'boolean' || input.clearKey !== undefined && typeof input.clearKey !== 'boolean') throw new Error('invalid-request');
  const baseUrl = normalizeEndpoint(input.baseUrl ?? (provider === cfg.provider ? cfg.baseUrl : ENDPOINTS[provider as keyof typeof ENDPOINTS]));
  const previous = endpointId(cfg), target = endpointId({provider,baseUrl});
  const credentialWrite = ['apiKey','addKeys','removeKeyIds','clearKey'].some(k => Object.hasOwn(input,k));
  // Older browsers only know the default Gemini service. A stale form cannot send its key to a different endpoint.
  if (input.expectedEndpoint !== undefined ? input.expectedEndpoint !== previous :
    credentialWrite && previous !== endpointId(DEFAULT_ENDPOINT)) throw Object.assign(new Error('translation-config-changed'), {statusCode:409});
  if (target !== previous) {
    if (credentialWrite) throw new Error('invalid-request');
    if (cfg.apiKeys.length || cfg.model !== (cfg.provider === 'gemini' ? DEFAULT_MODEL : 'gpt-4o-mini')) {
      cfg.saved[previous] = { apiKeys:cfg.apiKeys, model:cfg.model, tests:cfg.tests };
    }
    const next = cfg.saved[target] ?? { apiKeys:[], model:provider === 'gemini' ? DEFAULT_MODEL : 'gpt-4o-mini', tests:{} };
    delete cfg.saved[target];
    if (Object.keys(cfg.saved).length > 32) throw new Error('translation-endpoint-limit');
    Object.assign(cfg, {provider,baseUrl}, next);
  }
  for (const [name,min,max] of [['batchSize',10,300],['requestIntervalMs',0,60000],['retryCount',0,5]] as const) {
    if (input[name] !== undefined) {
      if (!Number.isInteger(input[name]) || input[name] < min || input[name] > max) throw new Error('invalid-request');
      cfg[name] = input[name];
    }
  }
  if (input.enabled !== undefined) cfg.enabled = input.enabled;
  if (input.model !== undefined && cfg.model !== input.model) { cfg.model = input.model; cfg.tests = {}; }
  if (!Array.isArray(input.addKeys ?? []) || !Array.isArray(input.removeKeyIds ?? []) || input.removeKeyIds?.some((v:unknown) => typeof v !== 'string')) throw new Error('invalid-request');
  const additions = [...(input.apiKey === undefined ? [] : [input.apiKey]), ...(input.addKeys ?? [])].map(v => typeof v === 'string' ? v.trim() : v);
  const validate = cfg.provider === 'gemini' && cfg.baseUrl === ENDPOINTS.gemini ? validGeminiKey : validKey;
  if (!additions.every(validate)) throw new Error('translation-key-invalid');
  cfg.apiKeys = [...new Set([...(input.clearKey ? [] : cfg.apiKeys.filter(k => !input.removeKeyIds?.includes(keyId(k)))), ...additions])];
  if (cfg.apiKeys.length > 20) throw Object.assign(new Error('translation-too-many-keys'),{statusCode:400});
  cfg.tests = Object.fromEntries(cfg.apiKeys.map(keyId).filter(id => cfg.tests[id]).map(id => [id,cfg.tests[id]]));
  return cfg;
}
