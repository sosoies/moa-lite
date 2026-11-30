import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const {chromium}=createRequire(new URL('../../lite/package.json',import.meta.url))('playwright-core');
const assets=new URL('../../lite/test/assets/',import.meta.url);
const picture='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
process.env.VITE_MOCK='0';
const server=await createServer({root:fileURLToPath(new URL('..',import.meta.url)),logLevel:'error',server:{host:'127.0.0.1',port:0,hmr:false}});
let browser;
try {
  await server.listen();
  const base=new URL(server.resolvedUrls.local[0]).origin;
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH ?? chromium.executablePath(),args:['--autoplay-policy=no-user-gesture-required']});
  const unit=await readFile(new URL('resume-cut.mp4',assets)), context=await browser.newContext(), page=await context.newPage();
  const errors=[], network=[];
  let hls=true, owner='a', progress={position:28,duration:210,completed:false,updatedAt:'2026-01-01T00:00:00.000Z'};
  await context.addInitScript(()=>{
    localStorage.setItem('moa.profile','p');
    localStorage.setItem('moa-lite.account','a');
    localStorage.setItem('moa.deviceSettings:["a","p"]',JSON.stringify({seekPreview:true,showResumeScene:true}));
  });
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/fixture/**',async route=>{
    const name=new URL(route.request().url()).pathname.split('/').pop();
    network.push(name);
    if (name==='cut.mp4') {
      const range=route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/), start=Number(range?.[1] || 0), end=Number(range?.[2] || unit.length-1);
      return route.fulfill({status:range?206:200,contentType:'video/mp4',body:unit.subarray(start,end+1),headers:{'accept-ranges':'bytes',...(range && {'content-range':`bytes ${start}-${end}/${unit.length}`})}});
    }
    return route.fulfill({contentType:name.endsWith('.m3u8')?'application/vnd.apple.mpegurl':'video/mp2t',body:await readFile(new URL(name,assets))});
  });
  const card={id:'edition',title:'Fixture',type:'series',provider:{id:'local',kind:'local',name:'Local'},poster:picture,backdrop:picture};
  await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
    const path=new URL(route.request().url()).pathname, method=route.request().method();
    if (path.includes('/preview')) errors.push('server preview requested');
    if (method!=='GET') assert(!String(route.request().postData()).includes('data:image/'),'device image in a server request');
    let json=[];
    if (path==='/api/playback' && method==='POST') json={sessionId:'session'+Number(hls),episodeId:'ep',mediaId:'edition',mediaTitle:'Fixture',mediaType:'series',episodeTitle:'One',duration:hls?8:210,startPosition:hls?0:28,mode:'direct',url:base+'/fixture/'+(hls?'master.m3u8':'cut.mp4'),mime:hls?'application/vnd.apple.mpegurl':'video/mp4',streams:[],audioTracks:[],subtitles:[],markers:[]};
    else if(path==='/api/progress'){const {position,duration}=route.request().postDataJSON();progress={position,duration,completed:false,updatedAt:new Date().toISOString()};json=progress;}
    else if(path==='/api/home') json={hero:[],rows:[{id:'continue',kind:'continue',layout:'landscape',title:'이어보기',items:[{...card,id:'representative',resumeMediaId:'edition',resume:{kind:'resume',label:'이어보기',episodeId:'ep',position:progress.position,updatedAt:progress.updatedAt}}]}]};
    else if(path==='/api/media/edition')json={...card,seasons:[]};
    else if(path==='/api/settings')json={autoplayNext:false,autoFetchSubtitles:false,navigation:[{id:"home",name:"홈",sourceIds:[],includeLocal:true}]};
    else if(path==='/api/me')json={id:owner,role:'member'};
    else if(path==='/api/profiles')json=[{id:'p',name:'Fixture'}];
    else if(path.endsWith('/context'))json={mediaId:'edition',season:1,number:1};
    else if(path.endsWith('/markers'))json={status:'unavailable'};
    return route.fulfill({json});
  });
  await page.goto(base+'/watch/ep');
  const video=page.locator('.player-video');
  await page.waitForFunction(()=>{const v=document.querySelector('.player-video');return v?.buffered.length && v.buffered.end(v.buffered.length-1)>6;}, null,{timeout:6000}).catch(async error=>{throw new Error(error.message + JSON.stringify({errors,network,body:(await page.locator('body').innerText()).slice(0,300),video:await video.evaluateAll(list=>list.map(v=>[v.currentTime,v.duration,v.readyState,v.error?.message]))}));});
  await video.evaluate(v=>v.pause());
  console.log('Loaded synthetic HLS playback');
  const before=network.length, current=await video.evaluate(v=>v.currentTime), rail=await page.locator('.seek').boundingBox();
  await page.mouse.move(rail.x+rail.width*.46,rail.y+rail.height/2);
  await page.waitForFunction(()=>document.querySelector('.seek-preview img')?.src.startsWith('data:image/jpeg'),null,{timeout:8000}).catch(async error=>{
    throw new Error(error.message + ' ' + JSON.stringify({network,errors,preview:await page.locator('.seek-tip').allTextContents(),
      sample:await page.locator('.seek-preview video').evaluateAll(list=>list.map(v=>[v.currentTime,v.duration,v.readyState]))}));
  });
  assert.equal(network.length,before,'seek decoding uses previously downloaded HLS bytes only');
  assert.equal(await video.evaluate(v=>v.currentTime),current);
  await page.mouse.move(4,4);await page.locator('.seek-preview').waitFor({state:'detached'});
  console.log('Decoded seek frame from cached HLS');
  hls=false; await page.goto(base); await page.locator('.landscape-card .card-frame').click();
  await page.waitForFunction(()=>document.querySelector('.player-video')?.currentTime>=29);
  await video.evaluate(v=>new Promise(resolve=>{const sample=(_,frame)=>{if(frame.mediaTime>=30.5){v.pause();resolve();}else v.requestVideoFrameCallback(sample);};v.requestVideoFrameCallback(sample);}));
  await page.waitForFunction(()=>Object.keys(localStorage).some(k=>k.startsWith('moa.resumeScene:')));
  console.log('Stored acknowledged resume frame');
  const scene=await page.evaluate(()=>JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k=>k.startsWith('moa.resumeScene:')))));
  assert.equal(scene.second,30);
  const color=await page.evaluate(async data=>{const image=new Image();image.src=data;await image.decode();const canvas=document.createElement('canvas'),c=canvas.getContext('2d');c.drawImage(image,0,0);return [...c.getImageData(0,0,1,1).data];},scene.image);
  assert(color[0]>color[2],'saved integer second precedes blue cut at the fractional pause');
  const fallbackRequests=network.length;
  const nativeRail=await page.locator('.seek').boundingBox();
  await page.mouse.move(nativeRail.x+nativeRail.width*.8,nativeRail.y+nativeRail.height/2);
  await page.locator('.seek-preview img').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.seek-preview img').getAttribute('src'),picture);
  assert.equal(network.length,fallbackRequests,'uncached native source falls back without fetching media');
  await page.mouse.move(4,4);
  await page.getByRole('button',{name:'뒤로',exact:true}).click();
  const home=page.locator('.landscape-card img');
  await page.waitForFunction(()=>document.querySelector('.landscape-card img')?.src.startsWith('data:image/jpeg'),null,{timeout:8000}).catch(async error=>{
    throw new Error(error.message+JSON.stringify({errors,progress,records:await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('moa.resumeScene:'))),page:(await page.locator('body').innerText()).slice(0,220)}));
  });
  owner='other';await page.reload();await home.waitFor();assert.equal(await home.getAttribute('src'),picture);
  owner='a';progress={...progress,position:progress.position-1};await page.reload();await home.waitFor();assert.equal(await home.getAttribute('src'),picture);
  await page.evaluate(async ({scene,revision})=>{
    const {storeResumeScene,readResumeScene}=await import('/src/player/resume-scene.ts');
    const target={kind:'resume',episodeId:'ep',position:scene.position ?? 30,updatedAt:revision};
    // Stored scene JSON contains the integer second; the key carries the fractional position.
    const key=Object.keys(localStorage).find(k=>k.startsWith('moa.resumeScene:'));
    const [updatedAt,,,,position]=JSON.parse(key.slice('moa.resumeScene:'.length));
    Object.assign(target,{position,updatedAt});
    if(readResumeScene('a','wrong-profile',target,'edition') || readResumeScene('a','p',target,'other-edition')) throw Error('scene owner mismatch');
    for(let i=0;i<30;i++) storeResumeScene('a','p','edition','limit-'+i,revision,position,{...scene,position});
    if(Object.keys(localStorage).filter(k=>k.startsWith('moa.resumeScene:')).length!==24)throw Error('scene cache count limit');
    window.dispatchEvent(new CustomEvent('moa:session-ended',{detail:{accountId:'a'}}));
    storeResumeScene('a','p','edition','late',revision,position,{...scene,position});
  },{scene,revision:progress.updatedAt});
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('moa.resumeScene:')).length),0);
  assert.deepEqual(errors,[]);
  console.log('PASS direct HLS cache-only seek, independent main playback, exact integer resume frame, account and progress isolation, logout and zero image uploads');
} finally {await browser?.close();await server.close();}
