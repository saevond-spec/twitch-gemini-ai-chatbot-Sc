import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaUrlAllowed, pickOwnedClip, measureVideo, measureAudio, analyzeExistingClip } from './twitchEvidence.js';

const frame=96*54;
const clip={id:'OwnedClip-1',broadcaster_id:'42',duration:5,view_count:5};
const url='https://production.assets.clips.twitchcdn.net/test.mp4';
test('strict CDN and HTTPS policy',()=>{
  assert.equal(mediaUrlAllowed(url),true);
  for(const value of ['http://production.assets.clips.twitchcdn.net/test.mp4','https://production.assets.clips.twitchcdn.net.evil.example/x','https://user@production.assets.clips.twitchcdn.net/x','https://production.assets.clips.twitchcdn.net:444/x','https://127.0.0.1/x']) assert.equal(mediaUrlAllowed(value),false);
});
test('only bounded owned clips',()=>{
  assert.equal(pickOwnedClip([{...clip,broadcaster_id:'99',view_count:900},{...clip,id:'bad/id'},{...clip,duration:61},clip],'42').id,clip.id);
  assert.equal(pickOwnedClip([{...clip,duration:0}], '42'),null);
});
test('motion measures actual byte differences',()=>{
  assert.deepEqual(measureVideo(Buffer.alloc(frame*2)),{frames:2,motion:0});
  assert.deepEqual(measureVideo(Buffer.concat([Buffer.alloc(frame),Buffer.alloc(frame,255)])),{frames:2,motion:1});
  assert.throws(()=>measureVideo(Buffer.alloc(frame)),/incomplete/);
});
test('PCM RMS distinguishes silence from sound',()=>{
  assert.deepEqual(measureAudio(Buffer.alloc(8)),{samples:4,rms:0});
  const data=Buffer.alloc(4);data.writeInt16LE(16384,0);data.writeInt16LE(-16384,2);
  assert.equal(measureAudio(data).rms,0.5);
  assert.throws(()=>measureAudio(Buffer.alloc(3)),/incomplete/);
});
test('verified receipt plus complete media evidence',async()=>{
  const r=await analyzeExistingClip(clip,{downloads:async()=>({clip_id:clip.id,landscape_download_url:url}),retrieve:async()=>1234,decoder:async(_file,args)=>args.includes('rawvideo')?Buffer.alloc(frame*10):Buffer.alloc(80000)});
  assert.equal(r.mediaDecoded,true);assert.equal(r.semanticVerified,false);assert.equal(r.publicationCreated,false);assert.equal(r.audio.samples,40000);
});
test('foreign receipt rejected before retrieval',async()=>{
  await assert.rejects(analyzeExistingClip(clip,{downloads:async()=>({clip_id:'other',landscape_download_url:url}),retrieve:async()=>{throw Error('unexpected')}}),/receipt_mismatch/);
});
test('unapproved CDN rejected',async()=>{
  await assert.rejects(analyzeExistingClip(clip,{downloads:async()=>({clip_id:clip.id,landscape_download_url:'https://example.com/x'}),retrieve:async()=>{throw Error('unexpected')}}),/host_rejected/);
});
test('partial video rejected',async()=>{
  await assert.rejects(analyzeExistingClip({...clip,duration:20},{downloads:async()=>({clip_id:clip.id,landscape_download_url:url}),retrieve:async()=>1234,decoder:async()=>Buffer.alloc(frame*2)}),/duration_mismatch/);
});
