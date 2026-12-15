import test from 'node:test';
import assert from 'node:assert/strict';
import {choosePublicationTest,runPublicationTest} from './publicationTest.js';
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
