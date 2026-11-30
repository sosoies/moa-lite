import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { createLiteApplication } from '../server/app.js';
import { authDatabase } from '../server/auth.js';
import { MemoryDocuments, type DocumentChange } from '../server/documents.js';
import { synchronize } from '../server/sync.js';

const profileKey = (id: string) => JSON.stringify(['profiles',id]);
const slot = (account: string, profile: string) => JSON.stringify([account,profile]);
const createProfile = (account: string, id: string) => ({
  key:profileKey(id), base:0, value:{id, name:id, color:'blue', kids:0, avatar:null, created_at:'2026-01-01', account_id:account},
});

async function fixture(t: TestContext, store = new MemoryDocuments()) {
  const tokens: Record<string,string> = {};
  const db = await authDatabase();
  for (const id of ['admin','member','sibling']) {
    const token = tokens[id] = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO accounts(id,username,salt,hash,role,created_at) VALUES(?,?,?,?,?,?)')
      .run(id,id,'00','00',id === 'admin' ? 'admin' : 'member',Date.now());
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?)')
      .run(createHash('sha256').update(token).digest('hex'),id,Date.now()+3600_000,Date.now(),0);
  }
  await store.compareSet('auth',0,Buffer.from(db.export()).toString('base64')); db.close();

  await synchronize(store,'member',{since:0,changes:['one','two'].map(id=>createProfile('member',id))});
  await synchronize(store,'sibling',{since:0,changes:[createProfile('sibling','one')]});
  await store.compareSet('shared',0,{sources:[],repositories:[],plugins:[{id:'fixture',generation:'active'},{id:'fixture-two',generation:'other'}]});
  for (const generation of ['active','other']) {
    await store.compareSet('plugin-data:'+generation,0,Object.fromEntries(
      [['member','one'],['member','two'],['sibling','one']].map(([owner,id])=>[slot(owner,id),{profileId:id,value:{marker:owner+'-'+id}}])
    ));
  }
  await store.compareSet('recommendation-feedback:member',0,{one:['movie:1'],two:['tv:2']});
  await store.compareSet('recommendation-feedback:sibling',0,{one:['tv:3']});

  // The second instance keeps an independently populated session cache.
  const servers = await Promise.all([0,1].map(async()=>{
    let app: ReturnType<typeof createLiteApplication>;
    const server = createServer((req,res)=>app.handle(req,res));
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin = 'http://127.0.0.1:'+(server.address() as {port:number}).port;
    app=createLiteApplication({store,origin,secret:'account-cleanup-synthetic-secret-123456',setupCode:'LITE-TEST-SETU-P001'});
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    return origin;
  }));
  const request=(id:string,instance:number,path:string,method='GET',body?:unknown)=>fetch(servers[instance]+path,{
    method,headers:{Origin:servers[instance],Cookie:'moa_session='+tokens[id],'X-Moa-Request':'1','Content-Type':'application/json'},
    body:body===undefined ? undefined : JSON.stringify(body),
  });
  return {store,request};
}

test('deleting the account through auth atomically removes its profiles, plugin storage and recommendations before the legacy cleanup request',async t=>{
  const {store,request}=await fixture(t);
  const sync='/api/lite/sync';
  const initial=await request('member',1,sync,'POST',{since:0,changes:[]});
  assert.equal(initial.status,200);
  const before=await initial.json();
  await request('member',1,'/api/me');
  assert.equal((await request('member',0,'/api/lite/profile-pins/set','POST',{profile:'one',pin:'1234'})).status,200);
  assert.equal((await request('admin',0,'/__moa/api/accounts/member','DELETE',{})).status,204);
  const auth=await authDatabase((await store.get('auth')).value);
  try { assert.equal(auth.prepare('SELECT count(*) AS n FROM profile_access WHERE account_id=?').get('member').n,0); }
  finally { auth.close(); }
  const deleted=await store.get('sync:member');
  assert.equal(deleted.value.deleted,true);
  assert.deepEqual(deleted.value.rows,{});
  assert.equal((await store.get('recommendation-feedback:member')).value,null);
  for (const generation of ['active','other']) {
    const record=await store.get('plugin-data:'+generation);
    assert.deepEqual(Object.keys(record.value),[slot('sibling','one')]);
    assert.equal(record.value[slot('sibling','one')].value.marker,'sibling-one');
  }
  assert.equal((await request('admin',0,'/api/admin/accounts/member/data','DELETE')).status,204);
  assert.deepEqual(await store.get('sync:member'),deleted);
  for (const changes of [[],[createProfile('member','pending-offline')]]) {
    assert.equal((await request('member',1,sync,'POST',{since:before.revision,changes})).status,401);
  }
  assert.deepEqual(await store.get('sync:member'),deleted);
  assert.deepEqual((await store.get('recommendation-feedback:sibling')).value,{one:['tv:3']});
  assert.equal((await request('sibling',1,sync,'POST',{since:0,changes:[]})).status,200);
});

// Pause one ordinary feedback request after it has read the live profile. Its next
// document read will see the deletion committed by a different request.
class PausedFeedbackStore extends MemoryDocuments {
  private pause?: {entered:()=>void; resume:Promise<void>; afterRead:boolean};
  pauseNextFeedbackRead(afterRead=false) {
    let entered!:()=>void, resume!:()=>void;
    const reading=new Promise<void>(resolve=>{entered=resolve;});
    this.pause={entered,afterRead,resume:new Promise<void>(resolve=>{resume=resolve;})};
    return {reading,resume};
  }
  override async get(key:string) {
    if (key==='recommendation-feedback:member' && this.pause) {
      const gate=this.pause;this.pause=undefined;
      const snapshot=gate.afterRead ? await super.get(key) : undefined;
      gate.entered();await gate.resume;
      if (snapshot) return snapshot;
    }
    return super.get(key);
  }
}

test('a synced profile deletion preserves sibling data and fences a recommendation dismissal that started on the other device',async t=>{
  const store=new PausedFeedbackStore();
  const {request}=await fixture(t,store);
  const path='/api/lite/recommendation-feedback', sync='/api/lite/sync';
  // The device that deletes has recently used the account before the new PINs existed.
  for (let i=0;i<2;i++) assert.equal((await request('member',1,'/api/me')).status,200);
  for (const id of ['one','two']) {
    const pin=await request('member',0,'/api/lite/profile-pins/set','POST',{profile:id,pin:'1234'});
    assert.equal(pin.status,200);
  }
  const initial=await (await request('member',0,sync,'POST',{since:0,changes:[]})).json();
  const key=profileKey('one');
  const gate=store.pauseNextFeedbackRead();
  const late=request('member',0,path,'POST',{profile:'one',action:'dismiss',key:'movie:17'});
  try {
    await gate.reading;
    const change={key,base:initial.rows[key].version,value:null};
    const deletion=await request('member',1,sync,'POST',{since:initial.revision,changes:[change]});
    assert.equal(deletion.status,200);
    assert.equal((await deletion.json()).rows[key].value,null);
  } finally {gate.resume();}
  assert.equal((await late).status,404);
  const status=await (await request('member',1,'/api/lite/profile-pins/status')).json();
  assert.deepEqual(status.protectedProfiles,['two']);
  assert.deepEqual((await store.get('recommendation-feedback:member')).value,{two:['tv:2']});
  assert.deepEqual((await store.get('recommendation-feedback:sibling')).value,{one:['tv:3']});
  for (const generation of ['active','other']) {
    const record=await store.get('plugin-data:'+generation);
    assert.deepEqual(Object.keys(record.value).sort(),[slot('member','two'),slot('sibling','one')].sort());
  }
  const other=await request('member',1,path,'POST',{profile:'two',action:'read'});
  assert.equal(other.status,200);assert.deepEqual(await other.json(),['tv:2']);
});


test('simultaneous dismissals from two devices preserve both edits when the first request has read the older feedback revision',async t=>{
  const store=new PausedFeedbackStore();
  const {request}=await fixture(t,store);
  const path='/api/lite/recommendation-feedback', profile='one';
  const gate=store.pauseNextFeedbackRead(true);
  const first=request('member',0,path,'POST',{profile,action:'dismiss',key:'tv:4'});
  try {
    await gate.reading;
    const second=await request('member',1,path,'POST',{profile,action:'dismiss',key:'movie:5'});
    assert.equal(second.status,200);
  } finally {gate.resume();}
  assert.equal((await first).status,200);
  const response=await request('member',1,path,'POST',{profile,action:'read'});
  assert.deepEqual((await response.json()).sort(),['movie:1','movie:5','tv:4']);
});


test('a delayed PIN creation cannot recreate a deleted profile lock, and retrying a tombstone cleans legacy PIN state',async t=>{
  let commitStarted!:()=>void, continueCommit!:()=>void;
  const waiting=new Promise<void>(resolve=>{commitStarted=resolve;});
  const release=new Promise<void>(resolve=>{continueCommit=resolve;});
  class PausedPinCommit extends MemoryDocuments {
    hold=false;
    override async transact(changes: DocumentChange[]) {
      if (this.hold && changes.some(c=>c.key==='auth' && c.write)) {
        this.hold=false;commitStarted();await release;
      }
      return super.transact(changes);
    }
  }
  const store=new PausedPinCommit();
  const {request}=await fixture(t,store);
  const sync='/api/lite/sync', pins='/api/lite/profile-pins/';
  const initial=await (await request('member',1,sync,'POST',{since:0,changes:[]})).json();
  const remove=(id:string)=>({key:profileKey(id),base:initial.rows[profileKey(id)].version,value:null});
  assert.equal((await request('member',0,pins+'set','POST',{profile:'two',pin:'1234'})).status,200);
  store.hold=true;
  const creation=request('member',0,pins+'set','POST',{profile:'one',pin:'5678'});
  try {
    await waiting;
    const deletion=await request('member',1,sync,'POST',{since:initial.revision,changes:[remove('one')]});
    assert.equal(deletion.status,200);
  } finally {continueCommit();}
  assert.equal((await creation).status,404);
  assert.deepEqual((await (await request('member',0,pins+'status')).json()).protectedProfiles,['two']);

  // Previous releases could commit the sync tombstone and be interrupted before removing its PIN.
  const existing=await store.get('sync:member');
  const key=profileKey('two');
  existing.value.rows[key]={version:++existing.value.revision,value:null};
  assert(await store.compareSet('sync:member',existing.revision,existing.value));
  const retry=await request('member',1,sync,'POST',{since:initial.revision,changes:[remove('two')]});
  assert.equal(retry.status,200);
  assert.deepEqual((await (await request('member',0,pins+'status')).json()).protectedProfiles,[]);
});
