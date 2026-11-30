import { verifyAnime4kResources } from '../../web/scripts/verify-anime4k-resources.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const root = resolve(import.meta.dirname,'../../..');
const bundle = await build({stdin:{contents:`
import {attachEdl,attachSeparateMedia} from './src/player/edl-playback';
import {attachAnime4k} from './src/player/anime4k';
import {loadCastMedia} from './src/player/cast';
import {CastButton} from './src/player/CastButton';
import {createRoot} from 'react-dom/client';
import {createElement} from 'react';
import {checkSubtitleAlignment} from './src/player/subtitle-sync';
const video = document.querySelector('video');
const source = (type, path) => ({type,segments:[{url:location.origin+path,start:1,length:1},{url:location.origin+path,start:0,length:1}]});
window.separate = () => window.stopSplit = attachSeparateMedia(video,[source('video','/color'),source('audio','/tone')],0,msg=>window.failure=msg);
window.start = (start=0) => window.stopEdl = attachEdl(video,[source('video','/color'),source('audio','/tone')],start,msg=>window.failure=msg);
window.color = () => { const ctx=document.createElement('canvas').getContext('2d'); ctx.drawImage(video,0,0); return Array.from(ctx.getImageData(0,0,1,1).data); };
window.align = async () => {
 let r=12,t=12;
 const starts=Array.from({length:240},()=>{r=(1664525*r+1013904223)>>>0; t+=2+r/2**32*5; return t;});
 const file=(delta)=>'WEBVTT\\n\\n'+starts.map(x=>{const stamp=v=>new Date(v*1000).toISOString().slice(11,23);return stamp(x+delta)+' --> '+stamp(x+delta+1)+'\\nDialogue';}).join('\\n\\n');
 const urls=[-3,0].map(delta=>URL.createObjectURL(new Blob([file(delta)],{type:'text/vtt'})));
 const candidate={source:'online',lang:'ko',label:'한국어',url:urls[0],id:'candidate',format:'vtt'};
 const reference={source:'extension',lang:'en',label:'English dialogue',url:urls[1],id:'reference',format:'vtt'};
 try {return await checkSubtitleAlignment(candidate,{subtitles:[reference]},new AbortController().signal,false);}
 finally {urls.forEach(url=>URL.revokeObjectURL(url));}
};
window.receiver = (sessionOverrides) => {
 const slot=document.createElement('div'); document.body.append(slot);
 const root=createRoot(slot);
 window.airplay=[];
 video.webkitShowPlaybackTargetPicker = () => {video.webkitCurrentPlaybackTargetIsWireless=true;video.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));};
 root.render(createElement(CastButton,{
   session:{sessionId:'receiver',episodeId:'one',url:'https://video.invalid/clip.mp4',mime:'video/mp4',transport:'connector',headers:{},...sessionOverrides},
   subtitle:{id:'local',format:'vtt',label:'한국어',url:'blob:'+location.origin+'/local'},offset:0,
   video:{current:video},onProgress:()=>{},onAirPlay:async media=>window.airplay.push(media)
 }));
 window.closeReceiver=()=>{root.unmount();slot.remove();delete video.webkitShowPlaybackTargetPicker;delete video.webkitCurrentPlaybackTargetIsWireless;};
};
window.attachAnime4k = attachAnime4k;
window.gpu = () => attachAnime4k(video,location.origin+'/color',s=>(window.states??=[]).push(s));
window.send = async () => {
 let request; const base = class { constructor(...args) {this.args=args;} };
 await loadCastMedia({context:{getCurrentSession:()=>({loadMedia:req=>request=req})},media:{MediaInfo:base,LoadRequest:base,GenericMediaMetadata:base,Track:base,TrackType:{TEXT:'text'},TextTrackType:{SUBTITLES:'subtitles'}}},
 {url:'https://video.invalid/clip.mp4',mime:'video/mp4',subtitle:{url:'https://video.invalid/captions.vtt',label:'한국어'}},'영상',17,false);
 return {position:request.currentTime,tracks:request.activeTrackIds,url:request.args[0].tracks[0].trackContentId};
};
`,resolveDir:resolve(root,'apps/web')},bundle:true,write:false,format:'esm',target:'es2022',jsx:'automatic',define:{'import.meta.env.VITE_MOA_LITE':'"0"','import.meta.env.VITE_MOCK':'"0"'}});
const worker = await build({entryPoints:[resolve(root,'apps/web/src/player/subtitle-sync-worker.ts')],bundle:true,write:false,format:'esm',target:'es2022'});
const requests: string[] = [];
const server = createServer(async(req,res)=>{
  requests.push(req.url!);
  if (req.url === '/subtitle-sync-worker.ts') { res.setHeader('Content-Type','text/javascript'); res.end(worker.outputFiles[0].text); return; }
  if (req.url === '/app.js') {res.setHeader('Content-Type','text/javascript'); res.end(bundle.outputFiles[0].text); return;}
  if (req.url === '/color' || req.url === '/tone') {
    res.setHeader('Content-Type',req.url === '/color' ? 'video/mp4' : 'audio/mp4');
    res.end(await readFile(resolve(import.meta.dirname,'assets',req.url === '/color' ? 'edl-colors.mp4' : 'edl-tone.m4a'))); return;
  }
  res.setHeader('Content-Type','text/html');res.end('<video muted></video><script type="module" src="/app.js"></script>');
});
await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH ?? chromium.executablePath(),headless:true,args:['--no-sandbox','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
try {
  const context=await browser.newContext();
  const page=await context.newPage();
  page.on('pageerror',error=>console.error(error));
  await page.goto('http://127.0.0.1:'+ (server.address() as {port:number}).port);
  const alignment = await page.evaluate(()=> (window as any).align());
  assert.equal(alignment.offsetSeconds,3);
  assert.equal(alignment.status,'aligned');
  assert(requests.includes('/subtitle-sync-worker.ts'));
  await page.evaluate(()=>{(window as any).start();});
  await page.waitForFunction(()=> (window as any).failure || (document.querySelector('video')?.readyState??0)>=2);
  assert.equal(await page.evaluate(()=>(window as any).failure),undefined);
  const video=page.locator('video');
  const state = await video.evaluate((v:HTMLVideoElement)=>({duration:v.duration,audio:(v as any).webkitAudioDecodedByteCount,buffered:v.buffered.end(0)}));
  assert.equal(state.duration,2); assert(state.buffered>=1.9);
  const seek = async (at:number) => {
    await video.evaluate((v:HTMLVideoElement,t)=>new Promise<void>(done=>{v.addEventListener('seeked',()=>done(),{once:true});v.currentTime=t;}),at);
    return page.evaluate(()=> (window as any).color() as number[]);
  };
  const blue = await seek(.2); assert(blue[2]>150 && blue[0]<80,'first clip starts one second into the source');
  const red = await seek(1.2); assert(red[0]>150 && red[2]<80,'second clip starts at zero on the source clock');
  const back = await seek(.4); assert(back[2]>150,'backwards boundary seek');
  await video.evaluate(async(v:HTMLVideoElement)=>{await v.play();});
  await page.waitForFunction(()=> (document.querySelector('video')?.currentTime??0)>1.35);
  await video.evaluate((v:HTMLVideoElement)=>v.pause());
  const audio=await video.evaluate((v:HTMLVideoElement)=>(v as any).webkitAudioDecodedByteCount); assert(audio>0);
  assert.deepEqual(await page.evaluate(()=> (window as any).send()),{position:17,tracks:[1],url:'https://video.invalid/captions.vtt'});
  await page.evaluate(()=>{const v=document.querySelector('video')!;const track=v.addTextTrack('subtitles');track.mode='showing'; (window as any).gpu();});
  await page.waitForFunction(()=> (window as any).states?.some((s:string)=>s==='captions'||s==='unsupported'));
  assert.equal(requests.some(path=>path.startsWith('/api')),false);
  await page.evaluate(()=> (window as any).stopEdl());
  for (const start of [2,200]) {
    await page.evaluate(t=> (window as any).start(t),start);
    await page.waitForFunction(()=> (window as any).failure || (document.querySelector('video')?.readyState??0)>=2);
    assert.equal(await page.evaluate(()=> (window as any).failure),undefined);
    assert.equal(await video.evaluate((v:HTMLVideoElement)=>v.currentTime),2);
    await page.evaluate(()=> (window as any).stopEdl());
  }
  await page.evaluate(()=>{ (window as any).separate(); });
  await page.waitForFunction(()=> !!(window as any).failure || (document.querySelector('audio')?.readyState??0)>=2);
  assert.equal(await page.evaluate(()=>(window as any).failure),undefined);
  await video.evaluate(async(v:HTMLVideoElement)=>{v.currentTime=.8; v.playbackRate=1.25; await v.play();});
  await page.waitForFunction(()=> !document.querySelector('audio')!.paused && document.querySelector('video')!.currentTime>1.3);
  assert(await page.evaluate(()=>Math.abs(document.querySelector('video')!.currentTime-document.querySelector('audio')!.currentTime)<.2));
  await video.evaluate((v:HTMLVideoElement)=>v.pause());
  await page.waitForFunction(()=>document.querySelector('audio')!.paused);
  await page.evaluate(()=> (window as any).stopSplit());
  for (const restricted of [
    {headers:{Referer:'https://fixture.invalid/'}}, {headers:{Cookie:'synthetic=1'}}, {runtimeDependent:true},
    {url:'blob:https://fixture.invalid/synthetic'}, {edl:{kind:'separate',streams:[]}},
  ]) {
    await page.evaluate(session=>(window as any).receiver(session),restricted);
    await page.getByRole('button',{name:'TV 스트리밍'}).click();
    assert(await page.getByRole('button',{name:'AirPlay 준비'}).isDisabled());
    await page.evaluate(()=> (window as any).closeReceiver());
  }
  await page.evaluate(()=> (window as any).receiver({}));
  await page.getByRole('button',{name:'TV 스트리밍'}).click();
  await page.getByRole('button',{name:'AirPlay 준비'}).click();
  assert.deepEqual(await page.evaluate(()=> (window as any).airplay),[{url:'https://video.invalid/clip.mp4',mime:'video/mp4'}]);
  await page.getByRole('button',{name:'AirPlay 기기 선택'}).click();
  await page.getByText('AirPlay로 재생 중').waitFor();
  await page.getByRole('button',{name:'연결 종료'}).click();
  assert.equal(await page.evaluate(()=> (window as any).airplay.at(-1)),null);
  await page.evaluate(()=> (window as any).closeReceiver());
  await verifyAnime4kResources(page.context(),new URL(page.url()).origin);
  console.log('Device EDL trim, boundary seek, alternate audio decode, GPU caption fallback and direct Cast media passed.');
} finally { await browser.close(); server.close(); }
