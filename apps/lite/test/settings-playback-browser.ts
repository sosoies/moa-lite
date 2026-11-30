import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createCipheriv } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
const root=resolve(import.meta.dirname,'../../..');
const bundle=await build({stdin:{resolveDir:resolve(root,'apps/web'),loader:'tsx',contents:`
 import {useEffect,useState} from 'react';
 import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
 import {useSettings,useSaveSettings} from './src/api/queries';
 import {createRoot} from 'react-dom/client';
 import {SubtitleStyleControls} from './src/components/SubtitleStyleControls';
 import {devicePrefs,useDevicePrefs,loadDevicePrefs,saveDevicePrefs} from './src/lib/device-prefs';
 import {subtitleOffsetForEpisode,rememberSubtitleOffset,subtitlePreference,restoreSubtitle} from './src/player/subtitle-preference';
 import {importedTrack,cacheSelectedUpload,cachedUpload,forgetSubtitleFiles} from './src/player/subtitle-file-cache';
 import {materializeInline,releaseAllInline} from '../lite/client/inline-playback';
 import Hls from 'hls.js';
 localStorage.setItem('moa-lite.account','a');localStorage.setItem('moa.profile','p');
 localStorage.setItem('moa.subtitleAppearance',JSON.stringify({size:'large',background:'soft'}));
 await loadDevicePrefs({subtitleSize:'medium'},new AbortController().signal);
 const client=new QueryClient({defaultOptions:{queries:{staleTime:Infinity}}});client.setQueryData(['settings'],{subtitleSize:'medium'});
 function Screen(){const settings=useSettings().data;const save=useSaveSettings();window.initialSave??=save;const [updates,setUpdates]=useState(0);useEffect(()=>setUpdates(n=>n+1),[settings]);return <><output id='updates'>{updates}</output><SubtitleStyleControls settings={settings} save={save}/></>;}
 createRoot(document.getElementById('app')).render(<QueryClientProvider client={client}><Screen/></QueryClientProvider>);
 window.harness={subtitlePreference,restoreSubtitle,file:async(id,bytes=20)=>{const track=importedTrack('선택.vtt','vtt',id,new Blob([new Uint8Array(bytes)]));await cacheSelectedUpload(track);URL.revokeObjectURL(track.url);},
 hasFile:async id=>{const track=await cachedUpload(id,new AbortController().signal);if(track)URL.revokeObjectURL(track.url);return !!track;},forgetSubtitleFiles,prefs:devicePrefs,save:saveDevicePrefs,offset:subtitleOffsetForEpisode,remember:rememberSubtitleOffset,
 profile:async(account,id)=>{localStorage.setItem('moa-lite.account',account);localStorage.setItem('moa.profile',id);await loadDevicePrefs({subtitleSize:'medium'},new AbortController().signal);window.dispatchEvent(new Event('moa:device-prefs'));},
 play:async url=>{const session={sessionId:'fixture',url,mime:'video/mp4'};materializeInline(session);const hls=new Hls();window.hls=hls;window.session=session;
 hls.on(Hls.Events.ERROR,(_e,d)=>{if(d.fatal)window.playbackError=d.details});hls.loadSource(session.url);hls.attachMedia(document.querySelector('video'));},
 release:()=>{window.hls.destroy();releaseAllInline();}};
 `},bundle:true,write:false,format:'esm',target:'es2022',jsx:'automatic',define:{'import.meta.env.VITE_MOA_LITE':'"0"','import.meta.env.VITE_MOCK':'"0"'}});
const css=(await Promise.all(['base','components','player'].map(name=>readFile(resolve(root,`apps/web/src/styles/${name}.css`),'utf8')))).join('\n');
const requests:string[]=[];
const server=createServer((req,res)=>{requests.push(req.url!);res.setHeader('Content-Type',req.url==='/app.js'?'text/javascript':req.url==='/style.css'?'text/css':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:req.url==='/style.css'?css:'<link rel="stylesheet" href="/style.css"><div id="app" style="max-width:550px"></div><video muted></video><script type="module" src="/app.js"></script>');});
await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH??chromium.executablePath(),headless:true,args:['--no-sandbox']});
try {
 const page=await browser.newPage({viewport:{width:390,height:844}}); const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`http://127.0.0.1:${(server.address() as any).port}`);await page.waitForFunction(()=>!!(window as any).harness);
 assert.equal(await page.evaluate(()=>(window as any).harness.prefs().subtitleSize),'large');
 assert.equal(await page.locator('#updates').textContent(),'1','settings object stays stable across unrelated rerenders');
 await page.getByRole('spinbutton',{name:'자막 크기',exact:true}).fill('175');await page.getByRole('spinbutton',{name:'자막 크기',exact:true}).press('Enter');
 assert.equal(await page.evaluate(()=>(window as any).harness.prefs().subtitleScale),175);
 await page.getByRole('radio',{name:'진하게',exact:true}).click();await page.getByText('상세 조절',{exact:true}).click();
 await page.getByRole('spinbutton',{name:'자막 윤곽선',exact:true}).fill('2.5');await page.getByRole('spinbutton',{name:'자막 윤곽선',exact:true}).press('Enter');
 assert.equal(await page.locator('.subtitle-preview-cue span').evaluate(el=>getComputedStyle(el).webkitTextStrokeWidth),'2.5px');
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await page.evaluate(async()=>{(window as any).harness.remember('e1',1.5);await (window as any).harness.profile('a','other');});
 assert.equal(await page.evaluate(()=>(window as any).harness.prefs().subtitleScale),null);
 assert.equal(await page.evaluate(()=>(window as any).harness.offset('e1')),0);
 await page.evaluate(()=>(window as any).harness.profile('a','p'));
 assert.equal(await page.evaluate(()=>(window as any).harness.prefs().subtitleScale),175);
 assert.equal(await page.evaluate(()=>(window as any).harness.offset('e1')),1.5);
 assert.equal(await page.evaluate(()=>(window as any).harness.offset('e2')),0);
 await page.evaluate(()=>(window as any).harness.profile('b','p'));
 await page.evaluate(()=>(window as any).initialSave({subtitleScale:200}));
 assert.equal(await page.evaluate(()=>(window as any).harness.prefs().subtitleScale),null);
 assert.equal(await page.evaluate(()=>(window as any).harness.offset('e1')),0);
 console.log('PASS original subtitle sliders/preview on mobile, legacy migration, profile/account isolation and episode-only timing');
 const migration=await page.evaluate(async()=>{
   const h=(window as any).harness;await h.profile('a','p');localStorage.setItem('moa-lite.profile.a','p');
   const legacy='moa.subtitleChoice:'+JSON.stringify(['p','legacy']);
   localStorage.setItem(legacy,JSON.stringify({id:'extension-1',episodeId:'legacy',label:'Korean',lang:'ko',format:'vtt',source:'extension'}));
   const selected=h.subtitlePreference('legacy');
   const reindexed={...selected,id:'extension-0',choiceId:'extension:'+'f'.repeat(64),url:'blob:synthetic'};
   const restored=await h.restoreSubtitle('legacy',[reindexed],selected,new AbortController().signal);
   await h.profile('b','p');const otherAccount=h.subtitlePreference('legacy');await h.profile('a','q');const otherProfile=h.subtitlePreference('legacy');
   return {restored:restored?.choiceId,removed:localStorage.getItem(legacy)===null,isolated:otherAccount===undefined&&otherProfile===undefined};
 });
 assert.deepEqual(migration,{restored:'extension:'+'f'.repeat(64),removed:true,isolated:true});
 console.log('PASS legacy track selection follows an unambiguous reordered track and migrates only to its account/profile');
 const cacheChecks=await page.evaluate(async()=>{
   const h=(window as any).harness,first='upload:'+'1'.repeat(64),second='upload:'+'2'.repeat(64);
   await h.profile('a','p');await h.file(first,9*1024*1024);const own=await h.hasFile(first);
   await h.profile('a','q');const otherProfile=await h.hasFile(first);
   await h.profile('b','p');const otherAccount=await h.hasFile(first);
   await h.profile('a','p');await h.file(second,9*1024*1024);const evicted=await h.hasFile(first),newest=await h.hasFile(second);
   await h.forgetSubtitleFiles('a');const afterLogout=await h.hasFile(second);
   return {own,otherProfile,otherAccount,evicted,newest,afterLogout};
 });
 assert.deepEqual(cacheChecks,{own:true,otherProfile:false,otherAccount:false,evicted:false,newest:true,afterLogout:false});
 console.log('PASS selected-upload device cache isolates profiles/accounts, enforces the byte cap and clears on logout');
 const key=Buffer.alloc(16,7),iv=Buffer.alloc(16,0);
 const seen:string[]=[];
 await page.route('https://media.example.org/**',async route=>{const path=new URL(route.request().url()).pathname;seen.push(path);const bytes=await readFile(resolve(root,'apps/lite/test/assets',path.slice(1)));const cipher=createCipheriv('aes-128-cbc',key,iv);await route.fulfill({body:Buffer.concat([cipher.update(bytes),cipher.final()]),contentType:'video/mp2t',headers:{'Access-Control-Allow-Origin':'*'}});});
 const body=(await readFile(resolve(root,'apps/lite/test/assets/high.m3u8'),'utf8')).replace('#EXT-X-MEDIA-SEQUENCE:0','#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI="data:application/octet-stream;base64,'+key.toString('base64')+'",IV=0x'+iv.toString('hex')).replace(/^(high-\d+\.ts)$/gm,'https://media.example.org/$1');
 await page.evaluate(url=>(window as any).harness.play(url),'data:application/vnd.apple.mpegurl;base64,'+Buffer.from(body).toString('base64'));
 await page.waitForFunction(()=>document.querySelector('video')!.readyState>=2 || !!(window as any).playbackError);
 assert.equal(await page.evaluate(()=>(window as any).playbackError),undefined);
 await page.evaluate(()=>document.querySelector('video')!.play());await page.waitForFunction(()=>document.querySelector('video')!.currentTime>1);
 await page.evaluate(()=>{document.querySelector('video')!.currentTime=5;});await page.waitForFunction(()=>document.querySelector('video')!.currentTime>5);
 assert(seen.length>=2);assert(!requests.some(url=>url.startsWith('/api/')));
 await page.evaluate(()=>(window as any).harness.release());assert.deepEqual(errors,[]);
 console.log('PASS encrypted inline HLS plays/seeks with Blob keys and direct segments, without any server API request');
}finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
