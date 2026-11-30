// The main player supplies the only network loader. The second HLS decoder
// can consume these session-scoped bytes but cannot fetch a missing resource.
import type { FragmentLoaderContext, HlsConfig, LoaderCallbacks, LoaderConfiguration, LoaderContext } from 'hls.js';
import { devicePrefs } from '../lib/device-prefs';

type Cached = { data:string | ArrayBuffer; url:string; start?:number; end?:number; level?:number; size:number };
const byteLimit = 12 * 1024 * 1024;
const windows = new Map<string, Map<string, Cached>>();

function identity(context: LoaderContext) {
  const {frag,part,resetIV} = context as FragmentLoaderContext;
  if (part || resetIV || frag?.encrypted) return;
  if (frag) return JSON.stringify([context.url, context.rangeStart, context.rangeEnd, frag.cc, frag.sn, frag.type]);
  if (context.responseType === 'text') return JSON.stringify([context.url,'text']);
}

export function recordPlayback(sessionId:string, Base:HlsConfig['loader']) {
  const entries = new Map<string,Cached>();
  windows.set(sessionId,entries);
  let size = 0;
  function remember(key:string, context:LoaderContext, data:unknown, url:string) {
    if (!(typeof data === 'string' || data instanceof ArrayBuffer) || entries.has(key)) return;
    const bytes = typeof data === 'string' ? data.length * 2 : data.byteLength;
    if (!bytes || bytes > byteLimit / 2 || context.rangeEnd && bytes !== context.rangeEnd - (context.rangeStart ?? 0)) return;
    while (size + bytes > byteLimit || entries.size >= 40) {
      // Keep manifests available for the second decoder while rotating old segments.
      const first = [...entries].find(([,v]) => typeof v.data !== 'string') ?? entries.entries().next().value;
      if (!first) break;
      size -= first[1].size; entries.delete(first[0]);
    }
    const frag = (context as FragmentLoaderContext).frag;
    entries.set(key,{data:typeof data === 'string' ? data : data.slice(0),url,size:bytes,
      ...(frag?.type === 'main' && typeof frag.sn === 'number' ? {start:frag.start,end:frag.end,level:frag.level} : {})});
    size += bytes;
  }
  return {
    loader: class extends Base {
      load(context:LoaderContext, config:LoaderConfiguration, callbacks:LoaderCallbacks<LoaderContext>) {
        const key = devicePrefs().seekPreview && identity(context);
        if (!key) return super.load(context,config,callbacks);
        super.load(context,config,{...callbacks,
          onProgress: callbacks.onProgress && ((stats,ctx,data,network) => {
            if (stats.loading.end && data instanceof ArrayBuffer && data.byteLength === stats.total) remember(key,context,data,context.url);
            callbacks.onProgress!(stats,ctx,data,network);
          }),
          onSuccess: (response,stats,ctx,network) => {
            remember(key,context,response.data,response.url || context.url);
            callbacks.onSuccess(response,stats,ctx,network);
          },
        });
      }
    },
    release() { if (windows.get(sessionId) === entries) windows.delete(sessionId); entries.clear(); },
  };
}

export function bufferedPreview(sessionId:string, seconds:number, Base:HlsConfig['loader']) {
  const entries = windows.get(sessionId);
  const segment = entries && [...entries.values()].find(v=>v.start !== undefined && v.start <= seconds && seconds < v.end!);
  if (!segment) return;
  return {
    level:segment.level!,
    loader: class extends Base {
      load(context:LoaderContext,_config:LoaderConfiguration,callbacks:LoaderCallbacks<LoaderContext>) {
        this.context = context;
        const key = identity(context), entry = key && entries?.get(key);
        const stats = this.stats;
        stats.loading.start = performance.now();
        queueMicrotask(() => {
          if (stats.aborted || this.context !== context) return;
          if (!entry) { callbacks.onError({code:404,text:'preview-cache-miss'},context,null,stats); return; }
          const data = typeof entry.data === 'string' ? entry.data : entry.data.slice(0);
          stats.total=stats.loaded=entry.size; stats.loading.end=stats.loading.first=performance.now();
          callbacks.onSuccess({data,url:entry.url,code:200},stats,context,null);
        });
      }
    },
  };
}
