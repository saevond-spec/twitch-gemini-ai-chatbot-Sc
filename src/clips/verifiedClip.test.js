import test from 'node:test';
import assert from 'node:assert/strict';
import { verifiedClipRow,coordinateVodClip } from './verifiedClip.js';
const row={id:'clip-1',broadcaster_id:'42',video_id:'99',url:'https://clips.twitch.tv/clip-1'};
const expected={clipId:'clip-1',broadcasterId:'42',vodId:'99'};
test('readback must match clip, broadcaster, VOD and Twitch URL',()=>{
  assert.equal(verifiedClipRow(row,expected),true);
  for(const wrong of [{id:'other'},{broadcaster_id:'43'},{video_id:'100'},{video_id:''},{url:'https://evil.example/clip-1'},{url:'https://clips.twitch.tv/other'}])assert.equal(verifiedClipRow({...row,...wrong},expected),false);
});
function store(){
  const values=new Map();
  return {async set(key,value,...args){if(args.includes('NX')&&values.has(key))return null;values.set(key,value);return 'OK';},async get(key){return values.get(key)||null;}};
}
test('successful creation survives a readback retry without another POST',async()=>{
  let posts=0,reads=0;
  const args={redis:store(),broadcasterId:'42',vodId:'99',endSeconds:30,duration:20,create:async()=>{posts++;return {id:row.id};},readback:async()=>{if(++reads===1)throw Error('temporary outage');return row;}};
  await assert.rejects(coordinateVodClip(args),/temporary outage/);
  assert.equal((await coordinateVodClip(args)).id,row.id);
  assert.equal(posts,1);
});
test('ambiguous POST cannot be repeated',async()=>{
  let posts=0;
  const args={redis:store(),broadcasterId:'42',vodId:'99',endSeconds:30,duration:20,create:async()=>{posts++;throw Error('timeout');},readback:async()=>row};
  await assert.rejects(coordinateVodClip(args),/timeout/);
  await assert.rejects(coordinateVodClip(args),/reserved or uncertain/);
  assert.equal(posts,1);
});
test('missing durable reservation never creates a clip',async()=>{
  await assert.rejects(coordinateVodClip({redis:null,broadcasterId:'42',vodId:'99',endSeconds:30,duration:20,create:async()=>{throw Error('unexpected');}}),/reservation unavailable/);
});
