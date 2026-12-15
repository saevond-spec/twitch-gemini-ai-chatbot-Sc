import test from 'node:test';
import assert from 'node:assert/strict';
import {choosePublicationTest,runPublicationTest,reconcileLegacyPublication,recoverLegacyIntents,runAlternativePublication} from './publicationTest.js';
const owner='63722174', vod={id:'123',user_id:owner,type:'archive',duration:'5m',muted_segments:[]}, state={channel:'saevond',broadcasterId:owner,live:false,ending:false};
test('test selects owned archive and avoids muted interval',()=>{
  assert.equal(choosePublicationTest([{...vod,user_id:'99'}],owner),null);
  assert.equal(choosePublicationTest([{...vod,type:'upload'}],owner),null);
  assert.equal(choosePublicationTest([{...vod,duration:'50s'}],owner),null);
  assert.equal(choosePublicationTest([{...vod,muted_segments:[{offset:60,duration:15}]}],owner).endSeconds,105);
});
const storage=()=>{const m=new Map();return {get:async k=>m.get(k)||null,set:async(k,v,...args)=>{if(args.includes('NX')&&m.has(k))return null;m.set(k,v);return 'OK';}};};
test('one-time actual create call only after opt-in and valid ownership; readback receipt',async()=>{
  let calls=0;const messages=[];const redis=storage();
  const args={state,redis,helix:async()=>[vod],create:async p=>{calls++;return {id:'clip-test',url:'https://clips.twitch.tv/clip-test',broadcaster_id:owner,video_id:p.vodId,duration:15};},log:{info:x=>messages.push(x),warn:x=>messages.push(x)}};
  await runPublicationTest({...args,enabled:false});assert.equal(calls,0);
  await runPublicationTest({...args,enabled:true});await runPublicationTest({...args,enabled:true});
  assert.equal(calls,1);assert.ok(messages.some(x=>x.includes('sweaty_autonomous_publication_receipt')));
});
test('ambiguous failure is never retried',async()=>{
  let calls=0;const redis=storage();
  const args={state,redis,helix:async()=>[vod],create:async()=>{calls++;throw Error('network_failure');},log:{info(){},warn(){}},enabled:true};
  await runPublicationTest(args);await runPublicationTest(args);assert.equal(calls,1);
});

test('legacy ambiguous publication identifies matching candidates without claiming verification',()=>{
  const candidate={id:'matching-clip',broadcaster_id:owner,creator_id:'1234',title:'SweatyClanker automated VOD clip test',video_id:'567',duration:15,created_at:'2026-12-15T19:57:31Z'};
  const report=reconcileLegacyPublication([candidate,{...candidate,id:'foreign',creator_id:'other'},{...candidate,id:'old',created_at:'2026-12-14T19:57:31Z'}],'1234');
  assert.equal(report.matches.length,1);
  assert.equal(report.matches[0].clipId,'matching-clip');
  assert.equal(report.publicationVerified,false);
  assert.equal(report.retryAllowed,false);
});
test('legacy reservation reconciliation does not call creation',async()=>{
  let posts=0,reads=0;const redis=storage();
  await redis.set('sweatyclanker:owner-requested-vod-publication-test:20261215','reserved');
  await runPublicationTest({state,redis,enabled:true,lookupCreator:async()=> '1234',helix:async p=>{assert.ok(['/clips','/videos'].includes(p));reads++;return [];},create:async()=>{posts++;},log:{info(){},warn(){}}});
  assert.equal(posts,0);assert.equal(reads,2);
});

test('legacy intent recovery checks only owned archive candidate keys',async()=>{
  const report=await recoverLegacyIntents({mget:async(...keys)=>{
    assert.equal(keys.length,4);
    assert.ok(keys.every(k=>k.startsWith('sweatyclanker:vod-clip-intent:v1:'+owner+':123:')));
    return ['pending',null,null,null];
  }},[vod,{...vod,user_id:'99',id:'456'}]);
  assert.equal(report.checked,4);
  assert.equal(report.matches.length,1);
  assert.equal(report.matches[0].endSeconds,75);
  assert.equal(report.exactAttribution,false);
});

test('alternative publication excludes original VOD and never repeats an ambiguous POST',async()=>{
 const redis=storage();
 await redis.set('sweatyclanker:owner-requested-vod-publication-test:20261215','reserved');
 const original={...vod,id:'2958264749',viewable:'public',published_at:'2026-12-10T00:00:00Z'};
 const other={...original,id:'2958127655'};
 redis.mget=async(...keys)=>keys.map(k=>k.endsWith(':2958264749:75:15')?'pending':null);
 let posts=0;
 const args={state,redis,enabled:true,helix:async p=>p==='/videos'?[original,other]:[],create:async plan=>{
   posts++;assert.equal(plan.vodId,other.id);throw Error('network_failure');
 },log:{info(){},warn(){}}};
 await runAlternativePublication({...args,enabled:false});assert.equal(posts,0);
 await runAlternativePublication(args);await runAlternativePublication(args);assert.equal(posts,1);
});
test('alternative publication abstains if reconciliation contains a clip',async()=>{
 const redis=storage();
 await redis.set('sweatyclanker:owner-requested-vod-publication-test:20261215','reserved');
 redis.mget=async(...keys)=>keys.map(k=>k.endsWith(':2958264749:75:15')?'pending':null);
 let posts=0;
 await runAlternativePublication({state,redis,enabled:true,helix:async p=>p==='/videos'?[{...vod,id:'2958264749'}]:[{id:'existing'}],create:async()=>{posts++;},log:{info(){},warn(){}}});
 assert.equal(posts,0);
});
