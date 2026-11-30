import { YouTubeTrailers } from './youtube-trailers.js';

type Keys = Partial<Record<'kobis'|'youtube',string>>;
const envKey = (name: keyof Keys) => name === 'kobis' ? process.env.MOA_KOBIS_API_KEY : process.env.MOA_YOUTUBE_API_KEY;
const getKey = (keys: Keys | undefined,name: keyof Keys) => envKey(name) || keys?.[name] || '';
export function catalogKeyView(keys?: Keys) {
  const view = (name: keyof Keys) => ({configured:Boolean(getKey(keys,name)),managed:Boolean(envKey(name))});
  return {kobis:view('kobis'),youtube:view('youtube')};
}
export function changeCatalogKey(current: Keys | undefined, input: any): Keys {
  const {provider,key,clear} = input;
  if (!['kobis','youtube'].includes(provider) || Object.keys(input).some(k=>!['provider','key','clear'].includes(k)) ||
      (clear !== true ? typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,200}$/.test(key) : key !== undefined)) throw Error('invalid-provider-key');
  const name: keyof Keys = provider;
  if (envKey(name)) throw Error('provider-key-managed');
  const next = {...current};
  if (clear) delete next[name]; else next[name] = key;
  return next;
}
export class CatalogProviderBroker {
  private youtubeKey = '';
  private checker?: YouTubeTrailers;
  constructor(private fetcher: typeof fetch = fetch) {}
  async trailers(input: any, keys?: Keys) {
    if (!Array.isArray(input.trailers) || input.trailers.length>5 || input.trailers.some((s:unknown)=>typeof s!=='string'|| !/^[A-Za-z0-9_-]{11}$/.test(s))) throw Error('invalid-trailers');
    const key = getKey(keys,'youtube');
    if (!this.checker || this.youtubeKey !== key) {
      this.checker?.close(); this.youtubeKey = key; this.checker = new YouTubeTrailers({apiKey:key},this.fetcher);
    }
    return this.checker.check(input.trailers);
  }
  async boxoffice(input: any, keys: Keys | undefined, signal: AbortSignal) {
    const key = getKey(keys,'kobis');
    if (!key) throw Error('provider-not-configured');
    if (!['day','week'].includes(input.period) || typeof input.date!=='string' || !/^\d{8}$/.test(input.date)) throw Error('invalid-boxoffice-query');
    const date = new Date(Date.now()+9*3600_000);
    const offset = input.period === 'day' ? 1 : date.getUTCDay() || 7;
    const target = new Date(date.getTime()-86400_000*offset).toISOString().slice(0,10).replaceAll('-','');
    if (target !== input.date) throw Error('invalid-boxoffice-query');
    const name = input.period==='day' ? 'searchDailyBoxOfficeList' : 'searchWeeklyBoxOfficeList';
    const url = new URL('https://www.kobis.or.kr/kobisopenapi/webservice/rest/boxoffice/'+name+'.json');
    url.search = new URLSearchParams({key,targetDt:target,itemPerPage:'10',...(input.period==='week'?{weekGb:'0'}:{})}).toString();
    const response = await this.fetcher(url,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])});
    if (!response.ok || !response.body) { await response.body?.cancel(); throw Error('provider-unavailable'); }
    const reader=response.body.getReader(), chunks:Uint8Array[]=[]; let size=0;
    try {
      for (;;) { const {done,value}=await reader.read(); if(done) break; size+=value.length; if(size>512*1024) throw Error('provider-response-limit'); chunks.push(value); }
    } finally { await reader.cancel(); }
    const json=JSON.parse(Buffer.concat(chunks).toString());
    if(!json.boxOfficeResult) throw Error('provider-unavailable');
    return {boxOfficeResult:json.boxOfficeResult};
  }
}
