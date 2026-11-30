import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryDocuments } from '../server/documents.js';
import { recommendationFeedback } from '../server/recommendation-feedback.js';
import { CatalogProviderBroker, catalogKeyView, changeCatalogKey } from '../server/catalog-keys.js';
import { trailerCandidates } from '../../server/src/metadata/tmdb-trailers.js';

test('concurrent devices restore their own profile feedback, undo one dismissal, reset and reject foreign profiles',async()=>{
  const store=new MemoryDocuments();
  for(const account of ['one','two']) await store.compareSet('sync:'+account,0,{rows:{
    [JSON.stringify(['profiles',account])]:{value:{id:account}}
  }});
  const call=(action:string,key?:string)=>recommendationFeedback(store,'one',{profile:'one',action,key});
  await Promise.all([call('dismiss','tv:10'),call('dismiss','movie:10')]);
  assert.deepEqual((await call('read')).sort(),['movie:10','tv:10']);
  await call('undo','tv:10');assert.deepEqual(await call('read'),['movie:10']);
  await call('reset');assert.deepEqual(await call('read'),[]);
  await assert.rejects(recommendationFeedback(store,'two',{profile:'one',action:'read'}),/profile-not-found/);
});
test('trailer candidates are unique, validated and capped; failed optional checks keep the original order',async()=>{
  const videos=Array.from({length:9},(_,index)=>({key:String(index).repeat(11),site:'YouTube',type:'Trailer',official:true,iso_639_1:index===6?'ko':'en'}));
  const trailers=trailerCandidates([null,{},...videos,...videos]);
  assert.equal(trailers.length,5);assert.equal(trailers[0],'66666666666');
  const key='synthetic-key-not-used-123456';
  const keys=changeCatalogKey({}, {provider:'youtube',key});
  assert.equal(JSON.stringify(catalogKeyView(keys)).includes(key),false);
  let calls=0;
  const broker=new CatalogProviderBroker(async()=>{calls++;return new Response(null,{status:429});});
  assert.deepEqual(await broker.trailers({trailers},keys),{trailers,checked:false});
  await broker.trailers({trailers},keys);assert.equal(calls,1);
});
