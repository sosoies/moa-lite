import type { BrowserEdlStream } from '@moa/shared';

export function splitHlsManifest(streams: BrowserEdlStream[]) {
  const video = streams[0].segments[0].url, audio = streams[1]?.segments[0].url;
  if (!audio || [video, audio].some(url => /["\r\n]/.test(url))) throw new Error('지원하지 않는 분리 음성이에요.');
  return ['#EXTM3U', '#EXT-X-VERSION:4',
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="${audio}"`,
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="audio"', video, ''].join('\n');
}

const MAX_CLIP_BYTES = 32 * 1024 * 1024;
async function fetchClip(url: string, signal: AbortSignal) {
  const response = await fetch(url, {signal: AbortSignal.any([signal,AbortSignal.timeout(20000)]), credentials: 'omit'});
  const total = Number(response.headers.get('content-length'));
  if (!response.ok || total > MAX_CLIP_BYTES || !response.body) {
    await response.body?.cancel();
    throw new Error('영상 조각을 읽지 못했어요.');
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_CLIP_BYTES) throw new Error('이 영상 조각은 기기 용량 한도를 넘어요.');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.length; }
  return bytes;
}

function configuration(bytes: Uint8Array, type?: BrowserEdlStream['type']) {
  // Read only the initialization boxes, where the sample description lives.
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at,at+4));
  let avc: string | undefined, audio = false, fragment = false;
  for (let at = 0; at+8 <= bytes.length;) {
    const size = data.getUint32(at), box = tag(at+4);
    if (size < 8 || size > bytes.length-at) break;
    if (box === 'moof') { fragment = true; break; }
    if (box === 'moov') for (let i = at+8; i+8 <= at+size; i++) {
      if (bytes[i] === 97 && tag(i) === 'avcC' && bytes[i+4] === 1)
        avc = 'avc1.' + Array.from(bytes.subarray(i+5,i+8), v => v.toString(16).padStart(2,'0')).join('');
      if (bytes[i] === 109 && tag(i) === 'mp4a') audio = true;
    }
    at += size;
  }
  if (!fragment || type === 'audio' && avc || type === 'video' && audio || (!avc && !audio)) throw new Error('기기가 지원하는 분할 MP4 형식이 아니에요.');
  const mime = `${avc ? 'video' : 'audio'}/mp4; codecs="${[avc, audio && 'mp4a.40.2'].filter(Boolean).join(',')}"`;
  if (!MediaSource.isTypeSupported(mime)) throw new Error('이 기기에서 재생할 수 없는 코덱이에요.');
  return mime;
}

export function attachEdl(video: HTMLVideoElement, streams: BrowserEdlStream[], start: number, fail: (reason: string) => void) {
  if (typeof MediaSource === 'undefined') throw new Error('미디어 조합을 지원하지 않는 기기예요.');
  const source = new MediaSource(), url = URL.createObjectURL(source);
  const stop = new AbortController(), {signal} = stop;
  const timelines = streams.map(stream => {
    let end = 0;
    const parts = stream.segments.map(part => {
      const begin = end; end += part.length!;
      return {...part, begin, end};
    });
    return {type: stream.type, parts, end, buffer: undefined as SourceBuffer | undefined, mime: '', loaded: new Set<number>()};
  });
  const duration = Math.min(...timelines.map(t => t.end));
  const mutate = (sb: SourceBuffer, apply: () => void) => new Promise<void>((resolve,reject) => {
    signal.throwIfAborted();
    const done = () => { clear(); resolve(); };
    const error = () => { clear(); reject(new Error('영상 조각을 연결하지 못했어요.')); };
    const clear = () => {
      sb.removeEventListener('updateend',done); sb.removeEventListener('error',error); signal.removeEventListener('abort',error);
    };
    sb.addEventListener('updateend',done); sb.addEventListener('error',error); signal.addEventListener('abort',error);
    try { apply(); } catch (e) { clear(); reject(e); }
  });
  let busy = false, failed = false, first = true, rerun = false;
  async function fill() {
    if (failed || signal.aborted || source.readyState === 'closed') return;
    if (busy) { rerun = true; return; }
    busy = true;
    try {
      if (first) source.duration = duration;
      const position = Math.min(duration, Math.max(0, first ? start : video.currentTime));
      // At the exact end, initialize and append the final clip before seeking to the end.
      const lookupTime = position >= duration ? Math.max(0,duration - 0.001) : position;
      const pending = new Map<BrowserEdlStream['type'], {index: number; bytes: Uint8Array<ArrayBuffer>}>();
      // Register all tracks before appending the first initialization segment. Chromium
      // disallows adding another track after it has established the playback pipeline.
      if (first) {
        for (const track of timelines) {
          const index = track.parts.findIndex(part => part.end > lookupTime);
          const bytes = await fetchClip(track.parts[index].url,signal);
          signal.throwIfAborted();
          track.mime = configuration(bytes,track.type);
          track.buffer = source.addSourceBuffer(track.mime);
          pending.set(track.type,{index,bytes});
        }
      }
      for (const track of timelines) {
        const idx = track.parts.findIndex(part => part.end > lookupTime);
        if (idx < 0) continue;
        const buffer = track.buffer;
        if (buffer && buffer.buffered.length && track.loaded.size > 2) {
          // Keep the current clip and its neighbours. A later seek refetches evicted clips.
          for (const old of Array.from(track.loaded)) {
            if (Math.abs(old - idx) <= 1) continue;
            await mutate(buffer, () => buffer.remove(track.parts[old].begin,track.parts[old].end));
            track.loaded.delete(old);
          }
        }
        for (let i = idx; i < Math.min(track.parts.length,idx+2); i++) {
          const part = track.parts[i];
          if (track.loaded.has(i) || i > idx && part.begin > position+20) continue;
          const prepared = pending.get(track.type);
          const bytes = prepared?.index === i ? prepared.bytes : await fetchClip(part.url,signal);
          const mime = configuration(bytes,track.type);
          signal.throwIfAborted();
          const sb = track.buffer ??= source.addSourceBuffer(mime);
          if (track.mime && track.mime !== mime) sb.changeType(mime);
          track.mime = mime;
          sb.appendWindowStart = 0;
          sb.appendWindowEnd = part.end;
          sb.appendWindowStart = part.begin;
          sb.timestampOffset = part.begin - part.start;
          await mutate(sb, () => sb.appendBuffer(bytes));
          if (!Array.from({length: sb.buffered.length}, (_,i) => [sb.buffered.start(i),sb.buffered.end(i)])
            .some(([from,to]) => from <= part.begin+0.15 && to >= Math.min(duration,part.end)-0.15))
            throw new Error('지정 구간을 정확히 재생할 수 없는 영상이에요.');
          track.loaded.add(i);
        }
      }
      if (first) { first = false; video.currentTime = position; }
      if (timelines.every(t => t.loaded.has(t.parts.length-1)) && source.readyState === 'open') source.endOfStream();
    } catch (error) {
      if (!signal.aborted) { failed = true; fail(error instanceof Error ? error.message : '이 영상 조합을 재생할 수 없어요.'); }
    } finally {
      busy = false;
      if (rerun && !failed && !signal.aborted) { rerun = false; queueMicrotask(fill); }
    }
  }
  source.addEventListener('sourceopen',fill,{signal});
  for (const event of ['timeupdate','seeking','waiting']) video.addEventListener(event,fill,{signal});
  video.src = url;
  return () => { stop.abort(); if (video.src === url) { video.removeAttribute('src'); video.load(); } URL.revokeObjectURL(url); };
}

// A whole split MP4 can keep the native video's clock. Confirm that it is video-only
// before adding a second audio element, so the viewer never hears two soundtracks.
async function videoOnly(url: string, signal: AbortSignal) {
  const limit = 2*1024*1024;
  const response = await fetch(url,{headers:{Range:`bytes=0-${limit-1}`},credentials:'omit',signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])});
  const reader = response.body?.getReader();
  if (!response.ok || !reader) { await reader?.cancel(); return false; }
  const header = new Uint8Array(limit), view = new DataView(header.buffer);
  let size = 0, at = 0;
  try {
    while (size < limit) {
      const {done,value} = await reader.read();
      if (done) break;
      const n = Math.min(limit-size,value.length);
      header.set(value.subarray(0,n),size); size += n;
      while (at+8 <= size) {
        const bytes = view.getUint32(at);
        if (bytes < 8 || at+bytes > limit) return false;
        if (at+bytes > size) break;
        if (view.getUint32(at+4) === 0x6d6f6f76) { // moov → trak → mdia → hdlr
          const handlers: string[] = [];
          const scan = (from:number,end:number,depth:number) => {
            for (let i=from;i+8<=end;) {
              const length=view.getUint32(i), tag=view.getUint32(i+4);
              if (length<8 || i+length>end) return false;
              if (depth===0 && tag===0x7472616b || depth===1 && tag===0x6d646961) {
                if (!scan(i+8,i+length,depth+1)) return false;
              } else if (depth===2 && tag===0x68646c72 && length>=20)
                handlers.push(String.fromCharCode(...header.subarray(i+16,i+20)));
              i+=length;
            }
            return true;
          };
          return scan(at+8,at+bytes,0) && handlers.includes('vide') && !handlers.includes('soun');
        }
        at += bytes;
      }
    }
    return false;
  } finally { await reader.cancel().catch(()=>{}); }
}

export function attachSeparateMedia(video: HTMLVideoElement, streams: BrowserEdlStream[], start: number, fail: (reason:string)=>void) {
  const stop = new AbortController(), {signal} = stop;
  const videoUrl = streams[0].segments[0].url, audioUrl = streams[1].segments[0].url;
  const audio = document.createElement('audio');
  audio.hidden = true; audio.crossOrigin = 'anonymous'; audio.preload = 'auto';
  let failed = false;
  const error = () => {
    if (signal.aborted || failed) return;
    failed = true; video.pause(); audio.pause();
    fail('분리된 영상과 음성을 이 기기에서 재생할 수 없어요. 다른 재생 서버를 선택해 주세요.');
  };
  const align = () => {
    if (audio.readyState && Math.abs(audio.currentTime-video.currentTime)>.12) audio.currentTime=video.currentTime;
    audio.playbackRate=video.playbackRate; audio.volume=video.volume; audio.muted=video.muted;
  };
  const play = () => {
    align();
    if (!failed && !video.paused && !video.seeking) void audio.play().catch(reason => { if (reason?.name !== 'AbortError') error(); });
  };
  const loaded = () => {
    if (Number.isFinite(audio.duration) && Number.isFinite(video.duration) && Math.abs(audio.duration-video.duration)>.5) { error(); return; }
    align();
  };
  // Install the video URL synchronously so the main player can queue play() while it loads.
  video.addEventListener('error',error,{signal});
  video.src = start>0 ? videoUrl+'#t='+start : videoUrl;
  void videoOnly(videoUrl,signal).then(confirmed=>{
    if (signal.aborted) return;
    if (!confirmed) { error(); return; }
    video.after(audio);
    for (const name of ['loadedmetadata','volumechange','ratechange','timeupdate']) video.addEventListener(name,align,{signal});
    for (const name of ['playing','seeked']) video.addEventListener(name,play,{signal});
    for (const name of ['pause','seeking','waiting','ended']) video.addEventListener(name,()=>audio.pause(),{signal});
    video.addEventListener('loadedmetadata',loaded,{signal});
    audio.addEventListener('loadedmetadata',loaded,{signal});
    audio.addEventListener('error',error,{signal});
    audio.src=audioUrl;
    play();
  }).catch(error);
  return () => {
    stop.abort(); audio.pause(); audio.removeAttribute('src'); audio.load(); audio.remove();
    if (video.src.split('#')[0] === videoUrl) { video.removeAttribute('src'); video.load(); }
  };
}
