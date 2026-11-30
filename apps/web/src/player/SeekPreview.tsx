import { useEffect, useRef, useState } from 'react';
import type { PlaybackSession } from '@moa/shared';
import type Hls from 'hls.js';
import { bufferedPreview } from './preview-fragments';
import { captureVideoStill } from './resume-scene';
import { sized } from '../lib/api';

/** Only mount while the seek rail is visible. No source URL is assigned to a native video. */
export function SeekPreview({session,seconds,poster}:{session:PlaybackSession;seconds:number;poster?:string}) {
  const sample = useRef<HTMLVideoElement>(null);
  const cache = useRef(new Map<number,string>());
  const [frame,setFrame] = useState<{at:number;image:string}>();
  useEffect(() => {
    const video = sample.current;
    if (!video || video.ownerDocument.hidden || !Number.isFinite(seconds) || seconds<0 || session.live) return;
    let stopped=false, decoder:Hls|undefined, timeout:number|undefined;
    const stop = () => {
      stopped=true; window.clearTimeout(timeout);
      video.removeEventListener('loadedmetadata',seek);
      video.removeEventListener('loadeddata',ready);
      video.removeEventListener('seeked',ready);
      decoder?.destroy(); decoder=undefined;
    };
    const seek = () => { if (Number.isFinite(video.duration) && seconds<video.duration) video.currentTime=seconds; };
    const ready = () => {
      if (stopped || video.seeking || Math.abs(video.currentTime-seconds)>.001) return;
      const still=captureVideoStill(video,seconds);
      if (still) {
        if (cache.current.size>=32) cache.current.delete(cache.current.keys().next().value!);
        cache.current.set(seconds,still.image); setFrame({at:seconds,image:still.image});
      }
      stop();
    };
    const timer = window.setTimeout(async () => {
      if (stopped || cache.current.has(seconds)) return;
      try {
        const {default:HlsClass}=await import('hls.js');
        if (stopped || !HlsClass.isSupported()) return;
        const saved=bufferedPreview(session.sessionId,seconds,HlsClass.DefaultConfig.loader);
        if (!saved) return;
        video.addEventListener('loadedmetadata',seek);
        video.addEventListener('loadeddata',ready);
        video.addEventListener('seeked',ready);
        decoder=new HlsClass({loader:saved.loader, startPosition:seconds,startLevel:saved.level,
          maxBufferLength:2,maxMaxBufferLength:4,backBufferLength:0,maxBufferSize:2*1024*1024,enableWorker:false,
          // Security-sensitive HLS metadata never executes in the secondary player.
          contentSteeringController:undefined,interstitialsController:undefined,emeEnabled:false});
        decoder.on(HlsClass.Events.ERROR,()=>stop());
        timeout=window.setTimeout(stop,3000);
        decoder.loadSource(session.url); decoder.attachMedia(video);
      } catch { stop(); }
    },180);
    return () => {window.clearTimeout(timer);stop();};
  },[session,seconds]);
  const image = cache.current.get(seconds) ?? (frame?.at===seconds ? frame.image : undefined);
  return <span className="seek-preview" aria-hidden="true" data-frame-time={image ? seconds : undefined}>
    {(image||poster) && <img src={image ?? sized(poster,342)} alt="" />}
    <video ref={sample} muted playsInline preload="none" hidden />
  </span>;
}
