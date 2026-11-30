import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {extname,resolve} from 'node:path';
import {chromium} from 'playwright-core';
import {createLiteApplication} from '../server/app.js';
import {MemoryDocuments} from '../server/documents.js';
import {pluginRoute} from '../server/plugins.js';
import {synchronize} from '../server/sync.js';

const root=resolve(import.meta.dirname,'../../..'), dist=resolve(root,'apps/web/dist');
const store=new MemoryDocuments();
const ids=['anime-schedule','trending-titles','title-people','release-calendar','watchlist-news','korean-boxoffice','title-reviews'];
const names:Record<string,string>={};
const packages:Record<string,any>={};
for (const id of ids) {
  const directory=resolve(root,'plugins',id), manifest=JSON.parse(await readFile(directory+'/manifest.json','utf8'));
  names[id]=manifest.name;
  packages[id]={...manifest,script:await readFile(directory+'/plugin.js','utf8')};
}
let failWeekly=false;
const outgoing:string[]=[], payloads:{path:string;bytes:number}[]=[];
const date=new Date(Date.now()+9*3600_000).toISOString().slice(0,10);
const tmdbFetch:typeof fetch=async url=>{
  const path=new URL(String(url)).pathname; outgoing.push(path);
  if(failWeekly && path.endsWith('/week')) return new Response(null,{status:503});
  if (path.includes('/trending/')) return Response.json({results:[{id:42,adult:false,title:'Trending fixture',media_type:'movie'}]});
  if (path.endsWith('/discover/movie')) return Response.json({results:[{id:42,title:'Calendar fixture',adult:false}],total_pages:1});
  if (path.endsWith('/release_dates')) return Response.json({results:[{iso_3166_1:'KR',release_dates:[{type:3,release_date:date}]}]});
  if (path.endsWith('/credits')) return Response.json({cast:[{id:7,name:'Fixture actor',character:'Synthetic',order:0}],crew:[]});
  if (path.endsWith('/combined_credits')) return Response.json({cast:[{id:43,title:'Person filmography fixture',media_type:'movie',adult:false}],crew:[]});
  if (path.endsWith('/reviews')) return Response.json({results:[{url:'https://www.themoviedb.org/review/fixture',content:'Review fixture',author:'Fixture reviewer',created_at:date}]});
  if (path.endsWith('/movie/42')) return Response.json({id:42,title:'Title fixture',release_date:date,adult:false,genres:[],runtime:100,credits:{cast:[{id:7,name:'Fixture actor'}]},videos:{results:[]},recommendations:{results:[]}});
  if (path.endsWith('/search/multi')) return Response.json({results:[]});
  throw Error('Unexpected synthetic TMDB operation '+path);
};
const mime:Record<string,string>={'.js':'text/javascript','.html':'text/html','.css':'text/css','.wasm':'application/wasm','.svg':'image/svg+xml','.woff2':'font/woff2'};
let origin='',app:ReturnType<typeof createLiteApplication>;
const server=createServer(async(req,res)=>{
  const path=new URL(req.url!,'http://localhost').pathname;
  if(path.startsWith('/api/')||path.startsWith('/__moa/')){
    const end=res.end.bind(res);
    res.end=((...args:any[])=>{if(path.startsWith('/api/lite/'))payloads.push({path,bytes:typeof args[0]==='string'||Buffer.isBuffer(args[0])?Buffer.byteLength(args[0]):0});return (end as any)(...args);}) as any;
    await app.handle(req,res);return;
  }
  if(path==='/fixture-blank'){res.setHeader('Content-Type','text/html');res.end('<body></body>');return;}
  const filename=resolve(dist,'.'+path);
  if(!filename.startsWith(dist)){res.writeHead(404);res.end();return;}
  try{
    const bytes=await readFile(filename);
    res.setHeader('Content-Type',mime[extname(filename)]||'application/octet-stream');
    if(path.startsWith('/runtime/'))res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'");
    res.end(bytes);
  }catch{res.setHeader('Content-Type','text/html');res.end(await readFile(dist+'/index.html'));}
});
await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
origin='http://127.0.0.1:'+(server.address() as {port:number}).port;
const catalogFetch:typeof fetch=async raw=>{
  const url=new URL(String(raw)); outgoing.push(url.pathname);
  assert.equal(url.hostname,'www.kobis.or.kr');
  const day=url.searchParams.get('targetDt');
  return Response.json({boxOfficeResult:{showRange:day+'~'+day,dailyBoxOfficeList:[{rank:'1',movieCd:'42',movieNm:'Box office fixture',audiCnt:'100',audiAcc:'100',rankInten:'0',rankOldAndNew:'NEW'}]}});
};
app=createLiteApplication({store,origin,catalogFetch,secret:'local-synthetic-browser-test-123456789',setupCode:'LITE-TEST-SETU-P001',tmdbFetch});
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH ?? chromium.executablePath(),args:['--no-sandbox']});
const context=await browser.newContext(),page=await context.newPage();
page.setDefaultTimeout(15_000);
const errors:string[]=[];
page.on('pageerror',e=>errors.push(e.message));
const direct:string[]=[];
const timetable=Array.from({length:24},(_,i)=>({subject: i ? 'Unrated schedule '+i : 'Schedule fixture', time:'12:00'}));
await context.route(/^https:\/\//,async route=>{
  const url=new URL(route.request().url());
  direct.push(url.host+url.pathname);
  const options={status:200,headers:{'Access-Control-Allow-Origin':'*','Content-Type':'application/json'}};
  if(url.hostname==='api.anissia.net') return route.fulfill({...options,body:JSON.stringify({code:'ok',data:timetable})});
  if(url.hostname==='api.tvmaze.com') return route.fulfill({...options,body:JSON.stringify([{id:100,show:{type:'Scripted',name:'TV schedule fixture',network:{country:{code:'KR'}}},airdate:date}])});
  if(url.hostname==='graphql.anilist.co') {
    if(route.request().method()==='OPTIONS') return route.fulfill({status:204,headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'content-type'}});
    const query=route.request().postDataJSON().query;
    const data=query.includes('Page(')?{Page:{media:[{id:123,isAdult:false,title:{native:'Anime candidate fixture'},startDate:{year:2020},format:'TV'}]}}:
      {Media:{id:123,isAdult:false,reviews:{nodes:[{mediaId:123,siteUrl:'https://anilist.co/review/124',summary:'AniList review fixture',body:'Snippet',user:{name:'User'}}]}}};
    return route.fulfill({...options,body:JSON.stringify({data})});
  }
  return route.abort();
});
const frame=(id:string)=>page.frameLocator('iframe[title="'+names[id]+'"]');
const filter=(rows:typeof payloads)=>rows.filter(r=>['/api/lite/tmdb','/api/lite/boxoffice','/api/lite/recommendation-feedback','/api/lite/trailer-check'].includes(r.path));
try {
  await page.goto(origin+'/__moa/setup');
  await page.locator('[name=code]').fill('LITE-TEST-SETU-P001');
  await page.locator('[name=username]').fill('admin');
  for(const field of ['password','confirm'])await page.locator('[name='+field+']').fill('synthetic-test-password');
  await Promise.all([page.waitForURL(url=>!url.pathname.startsWith('/__moa/')),page.locator('button[type=submit]').click()]);
  const actor=await page.evaluate(async()=>await (await fetch('/api/me')).json());
  const prof='browser-profile',title='browser-title',stamp=new Date().toISOString();
  const changes=[
    {key:['profiles',prof],value:{id:prof,name:'Catalog profile',color:'blue',kids:0,created_at:stamp,account_id:actor.id,avatar:null}},
    {key:['media',title],value:{id:title,folder_id:null,title:'Title fixture',type:'movie',metadata:'{}',added_at:stamp}},
    {key:['tmdb_links',title],value:{media_id:title,kind:'movie',tmdb_id:42,season:null,status:'manual',score:1,checked_at:Date.now()}},
    {key:['watchlist',prof,title],value:{profile_id:prof,media_id:title,added_at:stamp}},
  ].map(r=>({...r,key:JSON.stringify(r.key),base:0}));
  await synchronize(store,actor.id,{since:0,protocol:2,changes});
  for(const id of ids)await pluginRoute(store,actor,'POST','/install/'+id,{package:packages[id]});
  await page.goto(origin+'/fixture-blank');
  await page.evaluate(async()=>{for(const {name} of await indexedDB.databases())if(name)await new Promise<void>((done,fail)=>{const r=indexedDB.deleteDatabase(name);r.onsuccess=()=>done();r.onerror=()=>fail(r.error);});});
  await page.evaluate(({prof,actor})=>{localStorage.setItem('moa-lite.account',actor.id);localStorage.setItem('moa.profile',prof);localStorage.setItem('moa-lite.profile.'+actor.id,prof);},{prof,actor});
  await page.goto(origin+'/');
  await frame('anime-schedule').getByText('Schedule fixture',{exact:true}).waitFor();
  await frame('trending-titles').getByText(/TMDB를 연결/).waitFor();
  await frame('korean-boxoffice').getByText(/관리자 설정 후/).waitFor();
  const update=await context.request.patch(origin+'/api/admin/tmdb/config',{data:{token:'synthetic-tmdb-test-token'},headers:{origin}});
  assert.equal(update.status(),200);
  assert.equal((await context.request.patch(origin+'/api/admin/catalog-providers/config',{data:{provider:'kobis',key:'synthetic-kobis-test-key'},headers:{origin}})).status(),200);
  const startReq=payloads.length,startOut=outgoing.length,startDirect=direct.length;
  await page.reload();
  await frame('korean-boxoffice').getByText('Box office fixture',{exact:true}).waitFor();
  await frame('trending-titles').getByText('Trending fixture',{exact:true}).first().waitFor();
  await frame('release-calendar').getByText('Calendar fixture',{exact:true}).waitFor();
  await frame('watchlist-news').getByText('Title fixture',{exact:true}).waitFor();
  await frame('anime-schedule').getByText('Schedule fixture',{exact:true}).waitFor();
  const anime=frame('anime-schedule');
  assert.equal(await anime.locator('button.anime').count(),24);
  await anime.locator('button.anime').first().scrollIntoViewIfNeeded();
  await anime.getByText('이미지 없음',{exact:true}).first().waitFor();
  await anime.locator('button.anime').last().scrollIntoViewIfNeeded();
  await anime.locator('#schedule-list').evaluate(() => new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  await anime.locator('.poster[data-loading]').first().waitFor({state:'hidden'});
  const automaticSearches=outgoing.slice(startOut).filter(path=>path.endsWith('/search/multi')).length;
  assert.ok(automaticSearches>0 && automaticSearches<=6, '24 timetable entries should load at most 6 automatic posters: '+automaticSearches);
  const cold=filter(payloads.slice(startReq));
  console.log('catalog provider home (synthetic)',JSON.stringify({requests:cold.length,replyBytes:cold.reduce((s,r)=>s+r.bytes,0),tmdb:outgoing.slice(startOut),device:direct.slice(startDirect)}));
  const warmStart=payloads.length;
  await frame('trending-titles').locator('#refresh').evaluate((button:HTMLButtonElement)=>button.click());
  await frame('trending-titles').getByText('Trending fixture',{exact:true}).first().waitFor();
  assert.equal(filter(payloads.slice(warmStart)).filter(r=>r.path==='/api/lite/tmdb').length,0);
  await frame('release-calendar').getByRole('button',{name:'드라마 방영'}).evaluate((button:HTMLButtonElement)=>button.click());
  await frame('release-calendar').getByText('TV schedule fixture',{exact:true}).waitFor();
  failWeekly=true;
  const weekly=frame('trending-titles').locator('button[data-window=week]');
  await weekly.evaluate((button:HTMLButtonElement)=>button.click());
  await frame('trending-titles').getByText(/TMDB에서 목록을 가져올 수 없음/).waitFor();
  await page.goto(origin+'/title/'+title);
  await page.getByRole('button',{name:/출연·제작진 전체|목록 보기/}).first().click();
  await page.getByRole('dialog').getByText('Fixture actor',{exact:true}).first().waitFor();
  await page.getByRole('button',{name:'닫기',exact:true}).last().click();
  await page.locator('.review-heading').click();
  await page.getByText('Fixture reviewer',{exact:false}).waitFor();
  await page.getByRole('button',{name:/AniList · 애니/}).click();
  await page.getByRole('button',{name:/Anime candidate fixture/}).click();
  await page.getByText('AniList review fixture',{exact:false}).first().waitFor();
  const shared=await store.get('shared');
  await pluginRoute(store,actor,'POST','/toggle/trending-titles',{revision:shared.value.plugins.find((p:any)=>p.id==='trending-titles').revision,enabled:false});
  // Old installed packages used to request every title immediately. Exercise their host limits
  // without duplicating the original script in a fixture.
  const timetableId='anime-schedule', previous=shared.value.plugins.find((p:any)=>p.id===timetableId);
  const legacy={...packages[timetableId],version:'1.3.6',script:`moa.on('ready',async()=>{
    await moa.ui.open();
    const result=await(await moa.fetch('https://api.anissia.net/anime/schedule/1')).json();
    for(const row of result.data) await moa.metadata.lookup({title:row.subject,type:'anime'});
    document.body.textContent='Legacy timetable finished';
  });`};
  await pluginRoute(store,actor,'POST','/install/'+timetableId,{revision:previous.revision,package:legacy});
  const coldProfile=async(profile:string)=>{
    await page.goto(origin+'/fixture-blank');
    await page.evaluate(async profile=>{
      for(const {name} of await indexedDB.databases())if(name)await new Promise<void>((done,fail)=>{const r=indexedDB.deleteDatabase(name);r.onsuccess=()=>done();r.onerror=()=>fail(r.error);});
      localStorage.setItem('moa.profile',profile);
    },profile);
  };
  await coldProfile(prof);
  const beforeLegacy=outgoing.length;
  await page.goto(origin+'/');
  await anime.getByText('Legacy timetable finished').waitFor();
  assert.equal(outgoing.slice(beforeLegacy).filter(path=>path.endsWith('/search/multi')).length,6);

  const kids='catalog-kids';
  await synchronize(store,actor.id,{since:0,protocol:2,changes:[{key:JSON.stringify(['profiles',kids]),base:0,
    value:{id:kids,name:'Kids fixture',color:'red',kids:1,created_at:stamp,account_id:actor.id,avatar:null}}]});
  await coldProfile(kids);
  const restrictedStart=outgoing.length, restrictedDirect=direct.length;
  await page.goto(origin+'/');
  await frame('korean-boxoffice').getByText(/이 프로필에서는 박스오피스를 표시하지 않아요/).waitFor();
  await frame('watchlist-news').getByText(/이 프로필에서는 작품 소식을 표시하지 않아요/).waitFor();
  await frame('release-calendar').getByText(/이 프로필에서는 외부 일정을 표시하지 않아요/).waitFor();
  assert.equal(await page.locator('iframe[title="'+names['trending-titles']+'"]').count(),0);
  assert.equal(await page.locator('iframe[title="'+names[timetableId]+'"]').count(),0);
  assert.equal(direct.slice(restrictedDirect).filter(x=>x.startsWith('api.anissia.net/')).length,0);
  assert.deepEqual(outgoing.slice(restrictedStart),[]);
  assert.deepEqual(errors,[]);
  console.log('PASS seven official packages including native credits/reviews; cached trending provider calls 0');
} catch(error) {
  console.error('catalog browser diagnostics',page.url(),errors,outgoing,direct,await page.locator('body').innerText().catch(()=>''),await Promise.all(page.frames().slice(1).map(async f=>(await f.locator('body').innerText().catch(()=>'')).slice(0,190))));
  throw error;
} finally {await browser.close();await new Promise<void>((done,reject)=>server.close(e=>e?reject(e):done()));}
