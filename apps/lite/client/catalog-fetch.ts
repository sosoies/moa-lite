// The catalog worker uses the page's CORS fetch for these fixed, keyless metadata services.
export async function catalogFetch(input: {url: string; body?: string}, signal: AbortSignal) {
  const url = new URL(input.url);
  const endpoint = url.origin + url.pathname;
  if (!['https://api.theintrodb.org/v3/media','https://graphql.anilist.co/','https://api.tvmaze.com/schedule'].includes(endpoint) ||
      url.username || url.password || url.hash || url.href.length > 2048) throw new Error('invalid-provider');
  const post = endpoint === 'https://graphql.anilist.co/';
  if (post && (typeof input.body !== 'string' || input.body.length > 8192)) throw new Error('invalid-provider-query');
  const response = await fetch(url, { method: post ? 'POST' : 'GET', body: post ? input.body : undefined,
    headers: post ? { 'Content-Type': 'application/json' } : {}, credentials: 'omit', referrerPolicy: 'no-referrer',
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
  const headers: Record<string,string> = {};
  for (const key of ['retry-after','x-ratelimit-remaining','x-ratelimit-reset']) {
    const value = response.headers.get(key); if (value) headers[key] = value;
  }
  if (!response.ok) { await response.body?.cancel(); return {status:response.status,text:null,headers}; }
  const reader = response.body?.getReader(); if (!reader) throw new Error('provider-empty');
  const decoder = new TextDecoder(); let text = '', bytes = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read(); if (done) break;
      bytes += value.length; if (bytes > 1024*1024) throw new Error('provider-response-limit');
      text += decoder.decode(value,{stream:true});
    }
    text += decoder.decode();
  } finally { await reader.cancel(); }
  return {status:response.status,text,headers};
}
