import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { TranslationClient } from '../../server/src/translation/client.js';
import { authDatabase } from '../server/auth.js';
import { MemoryDocuments } from '../server/documents.js';
import { profilePins } from '../server/profile-pins.js';
import { createLiteApplication } from '../server/app.js';
import { endpointId, patchTranslation, readTranslation, storeTranslation, translationView } from '../server/translation-settings.js';

test('profile entry PIN is account-specific, rate-limited and bound to one login; rotating locks the other device', async () => {
  const store = new MemoryDocuments();
  const auth = await authDatabase();
  for (const id of ['one','two']) auth.prepare('INSERT INTO accounts(id,username,salt,hash,role,created_at) VALUES(?,?,?,?,?,?)').run(id,id,'00','00','member',Date.now());
  for (const [token,id] of [['first','one'],['second','one'],['other','two']]) auth.prepare('INSERT INTO sessions VALUES(?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'),id,Date.now()+3600000,Date.now(),0);
  await store.compareSet('auth',0,Buffer.from(auth.export()).toString('base64'));auth.close();
  await store.compareSet('sync:one',0,{rows:{'["profiles","p"]':{value:{id:'p'}}}});
  const run = (token:string, action:string, pin?:string|null) => profilePins(store,'one',token,action,{profile:'p',pin});
  await run('first','set','1234');
  assert.deepEqual((await run('second','status')).protectedProfiles,['p']);
  assert.equal((await run('second','status')).unlocked,null);
  await assert.rejects(run('second','set',null),/profile-locked/);
  await run('second','unlock','1234');
  await run('first','set','5678');
  assert.equal((await run('second','status')).unlocked,null);
  assert.deepEqual((await profilePins(store,'two','other','status',{})).protectedProfiles,[]);
  for (let i=0;i<5;i++) await assert.rejects(run('second','unlock','1234'),/profile-pin-invalid/);
  await assert.rejects(run('second','unlock','5678'),/profile-pin-rate-limit/);
  await run('first','set','4567'); await run('first','lock');
  assert.equal((await run('first','status')).unlocked,null);
  await run('second','unlock','4567'); await run('second','set',null);
  assert.deepEqual((await run('first','status')).protectedProfiles,[]);
  await run('first','set','6789');
  await assert.rejects(run('first','forget'),/profile-not-found/);
  await store.compareSet('sync:one',1,{rows:{'["profiles","p"]':{value:null}}});
  await run('first','forget');
  assert.deepEqual((await run('second','status')).protectedProfiles,[]);
});

test('translation credentials migrate from Gemini and remain attached to their exact endpoint', () => {
  const keys = Array.from({length:20},(_,i)=>'test-synthetic-key-'+i);
  const gemini = patchTranslation({apiKeys:keys.slice(0,8)}, {addKeys:keys});
  assert.equal(translationView(gemini).keys.length,20);
  assert.throws(()=>patchTranslation(gemini,{apiKey:'test-synthetic-key-extra'}),/too-many-keys/);
  for (const baseUrl of ['http://example.test','https://localhost/v1','https://user:password@example.test/api','https://example.test/api?token=x','https://[::1]/v1','https://169.254.169.254/v1','https://0.0.0.0/v1','https://[::ffff:127.0.0.1]/v1'])
    assert.throws(()=>patchTranslation(gemini,{baseUrl}),/endpoint-invalid/);
  const target = patchTranslation(gemini,{provider:'openai',baseUrl:'https://compatible.example/v1'});
  assert.deepEqual(target.apiKeys,[]);
  assert.throws(()=>patchTranslation(target,{apiKey:keys[0]}),/config-changed/);
  const custom = patchTranslation(target,{expectedEndpoint:endpointId(target),apiKey:'fixture-secret-for-custom-api',model:'vendor/custom-model'});
  const old = patchTranslation(custom,{provider:'gemini'});
  assert.deepEqual(old.apiKeys,keys);
  const restored = patchTranslation(old,{provider:'openai',baseUrl:custom.baseUrl});
  assert.equal(restored.model,'vendor/custom-model');
  assert.deepEqual(restored.apiKeys,['fixture-secret-for-custom-api']);
  assert.deepEqual(translationView(restored).keys.map(key=>key.label),['키 1']);
  const storage: Parameters<typeof storeTranslation>[0] = {};
  storeTranslation(storage,restored);
  assert.deepEqual(storage.translation!.apiKeys,[]);
  assert.equal(storage.translation!.enabled,false);
  const {apiKeys,...legacyPublicView} = storage.translation!;
  assert(!JSON.stringify(legacyPublicView).includes('fixture-secret'));
  assert(!Object.hasOwn(legacyPublicView,'saved'));
  assert.deepEqual(readTranslation(storage).apiKeys,restored.apiKeys);
  assert(!JSON.stringify(translationView(restored)).includes('fixture-secret-for-custom-api'));
});

test('a compatible endpoint receives only its bound key and redirect responses never move credentials to another origin', async () => {
  const requests:string[] = [];
  const client = new TranslationClient(async(url,init) => {
    requests.push(String(url)); assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic-custom-key');
    return new Response(null,{status:307,headers:{Location:'https://redirect.example.net/v1/models'}});
  });
  const endpoint = {provider:'openai' as const,baseUrl:'https://compatible.example.org/v1'};
  await assert.rejects(client.models('synthetic-custom-key',new AbortController().signal,endpoint),/translation-unavailable/);
  assert.deepEqual(requests,['https://compatible.example.org/v1/models']);
});

test('a member permission change is enforced by another instance before a paid request; explicit test uses the selected key only', async t => {
  const store = new MemoryDocuments(), db = await authDatabase();
  const tokens = ['admin','member'].map(id => {
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO accounts(id,username,salt,hash,role,created_at) VALUES(?,?,?,?,?,?)').run(id,id,'00','00',id,Date.now());
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'),id,Date.now()+3600000,Date.now(),0);
    return token;
  });
  await store.compareSet('auth',0,Buffer.from(db.export()).toString('base64')); db.close();
  const keys:string[] = [];
  const transport: typeof fetch = async (url, init) => {
    assert.equal(String(url),'https://api.openai.com/v1/chat/completions'); assert.equal(init?.redirect,'error');
    keys.push(new Headers(init?.headers).get('authorization')!);
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({lines:[{id:0,text:'안녕'}]})}}]});
  };
  let route = 0, apps: ReturnType<typeof createLiteApplication>[] = [];
  const server = createServer((req,res)=>apps[route].handle(req,res));
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const origin = 'http://127.0.0.1:' + (server.address() as {port:number}).port;
  apps = [0,1].map(()=>createLiteApplication({origin,store,secret:'test-only-012345678901234567890123456789',setupCode:'LITE-TEST-SETU-P001',translationFetch:transport}));
  const request = (n:number, path:string, method='GET', body?:unknown) => fetch(origin+path,{method,headers:{Origin:origin,Cookie:'moa_session='+tokens[n],'X-Moa-Request':'1','Content-Type':'application/json'},body:body===undefined ? undefined : JSON.stringify(body)});
  const cfgPath = '/api/admin/translation/config';
  const endpoint = JSON.stringify(['openai','https://api.openai.com/v1']);
  assert.equal((await request(0,cfgPath,'PATCH',{provider:'openai'})).status,200);
  const cfg = await (await request(0,cfgPath,'PATCH',{expectedEndpoint:endpoint,addKeys:['mock-key-one','mock-key-two'],requestIntervalMs:0})).json();
  assert.equal(keys.length,0);
  const selected = '/api/admin/translation/keys/'+cfg.keys[1].id+'/test';
  assert.equal((await request(0,selected,'POST',{expectedEndpoint:'previous-form',model:cfg.model})).status,409);
  assert.equal((await request(0,selected,'POST',{expectedEndpoint:endpoint,model:'previous-model'})).status,409);
  assert.equal(keys.length,0);
  const explicit = await request(0,selected,'POST',{expectedEndpoint:endpoint,model:cfg.model});
  assert.equal((await explicit.json()).keys[1].test.ok,true);
  assert.deepEqual(keys,['Bearer mock-key-two']);
  route=1;
  const payload={lines:[{id:0,text:'Hello'}],model:'gpt-4o-mini',endpoint};
  assert.equal((await request(1,'/api/lite/translate','POST',payload)).status,200);
  route=0;assert.equal((await request(0,'/__moa/api/accounts/member','PATCH',{permissions:['subtitles.add']})).status,204);
  route=1;
  assert.equal((await request(1,'/api/lite/access','POST',{permission:'video.watch'})).status,403);
  assert.equal((await request(1,'/api/lite/translate','POST',payload)).status,403);
  assert.equal((await request(1,'/api/lite/access','POST',{permission:'subtitles.add'})).status,200);
  assert.equal((await request(1,'/api/lite/config')).status,403,'old clients stop using a cached configuration when a permission is revoked');
  assert.equal(keys.length,2);
  route=1; assert.equal((await request(0,'/api/translation/config')).status,200);
  route=0; assert.equal((await request(0,'/__moa/api/logout','POST',{})).status,204);
  route=1; assert.equal((await request(0,cfgPath,'PATCH',{enabled:false})).status,401);
});
