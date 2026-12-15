import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaUrlAllowed, pickOwnedClip, measureVideo, measureAudio, analyzeExistingClip, discoverOwnedClip, describeMediaUrl, chooseMediaUrl, buildClipViewSample, compareClipViewSamples, rankActivityWindows, summarizeVodAvailability } from './twitchEvidence.js';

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

test('bounded recent discovery avoids unnecessary all-time call',async()=>{
  const calls=[];
  const result=await discoverOwnedClip(async(p,q)=>{calls.push([p,q]);return [clip];},'42',Date.parse('2026-12-15T00:00:00Z'));
  assert.equal(result.clip.id,clip.id);
  assert.equal(result.allTimeReturned,null);
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].first,100);
});
test('empty recent results fall back to bounded all-time owned clips',async()=>{
  const calls=[];
  const result=await discoverOwnedClip(async(p,q)=>{calls.push(q);return q.started_at?[]:[{...clip,broadcaster_id:'99'},clip];},'42');
  assert.equal(result.clip.id,clip.id);
  assert.equal(result.recentReturned,0);
  assert.equal(result.allTimeReturned,2);
  assert.equal(calls.length,2);
  assert.equal(calls[1].started_at,undefined);
});
test('no owned eligible clip remains explicit',async()=>{
  const result=await discoverOwnedClip(async()=>[{...clip,broadcaster_id:'99'}],'42');
  assert.equal(result.clip,null);
  assert.equal(result.allTimeReturned,1);
});

test('approved portrait fallback does not trust a rejected landscape host',()=>{
  assert.equal(chooseMediaUrl({landscape_download_url:'https://evil.example/clip.mp4',portrait_download_url:url}),url);
  assert.equal(chooseMediaUrl({landscape_download_url:'https://evil.example/clip.mp4'}),null);
});
test('URL diagnostics never retain signed query or credentials',()=>{
  const report=describeMediaUrl('https://user:secret@example.com/secret-path?token=secret-query#secret-fragment');
  assert.equal(report.host,'example.com');
  assert.equal(report.state,'rejected');
  assert.equal(report.hasCredentials,true);
  assert.equal(JSON.stringify(report).includes('secret'),false);
  assert.deepEqual(describeMediaUrl(null),{state:'missing'});
  assert.deepEqual(describeMediaUrl('not a URL'),{state:'malformed'});
});

test('growth measurement compares only identical owned clip IDs across observations',()=>{
  const first=buildClipViewSample([{...clip,view_count:5},{...clip,id:'departing',view_count:100},{...clip,id:'foreign',broadcaster_id:'99',view_count:200}], '42', 1000);
  const second=buildClipViewSample([{...clip,view_count:8},{...clip,id:'new',view_count:40},{...clip,id:'new',view_count:99}], '42', 2000);
  const report=compareClipViewSamples(first,second);
  assert.equal(report.sampledClips,2);
  assert.equal(report.sampledViews,48);
  assert.equal(report.matchedClips,1);
  assert.equal(report.matchedViewDelta,3);
  assert.equal(report.causalAttribution,false);
  assert.equal(report.completeInventory,false);
});
test('first observation and mismatched broadcasters never imply growth',()=>{
  const current=buildClipViewSample([clip],'42',2000);
  assert.equal(compareClipViewSamples(null,current).matchedViewDelta,null);
  assert.equal(compareClipViewSamples(buildClipViewSample([{...clip,broadcaster_id:'99'}],'99',1000),current).matchedViewDelta,null);
});

test('only the exact observed CloudFront distribution is permitted',()=>{
  assert.equal(mediaUrlAllowed('https://d1ndex63qxojbr.cloudfront.net/clip.mp4?signature=test'),true);
  for(const value of ['https://other.cloudfront.net/clip.mp4','https://d1ndex63qxojbr.cloudfront.net.evil.example/clip.mp4','http://d1ndex63qxojbr.cloudfront.net/clip.mp4','https://d1ndex63qxojbr.cloudfront.net:444/clip.mp4','https://user@d1ndex63qxojbr.cloudfront.net/clip.mp4'])assert.equal(mediaUrlAllowed(value),false);
});

test('long clip probe decodes bounded sample without claiming full coverage',async()=>{
  const requested=[];
  const result=await analyzeExistingClip({...clip,duration:40},{
    sampleSeconds:8,
    downloads:async()=>({clip_id:clip.id,landscape_download_url:url}),
    retrieve:async()=>1234,
    decoder:async(_file,args,_limit,seconds)=>{
      requested.push(seconds);
      return args.includes('rawvideo')?Buffer.alloc(frame*16):Buffer.alloc(128000);
    }
  });
  assert.deepEqual(requested,[8,8]);
  assert.equal(result.sampleSeconds,8);
  assert.equal(result.fullClipDecoded,false);
  assert.equal(result.mediaDecoded,true);
  assert.equal(result.semanticVerified,false);
});
test('bounded sample rejects incomplete audio coverage',async()=>{
  await assert.rejects(analyzeExistingClip({...clip,duration:40},{
    sampleSeconds:8,
    downloads:async()=>({clip_id:clip.id,landscape_download_url:url}),
    retrieve:async()=>1234,
    decoder:async(_file,args)=>args.includes('rawvideo')?Buffer.alloc(frame*16):Buffer.alloc(16000)
  }),/audio_duration_mismatch/);
});

test('silent static footage never earns an activity candidate',()=>{
  const report=rankActivityWindows(Buffer.alloc(frame*16),Buffer.alloc(128000),8);
  assert.equal(report.best,null);
  assert.equal(report.semanticVerified,false);
  assert.equal(report.viralAccuracyVerified,false);
});
test('localized audiovisual burst outranks quiet windows without claiming semantic events',()=>{
  const video=Buffer.alloc(frame*16);
  for(let f=6;f<=9;f++)video.fill(f%2?255:0,f*frame,(f+1)*frame);
  const audio=Buffer.alloc(128000);
  for(let i=3*16000;i<5*16000;i+=2)audio.writeInt16LE(12000,i);
  const report=rankActivityWindows(video,audio,8);
  assert.equal(report.best.startSeconds,3);
  assert.equal(report.best.classification,'activity_only');
  assert.ok(report.best.score>0);
  assert.equal(report.semanticVerified,false);
});
test('archived VOD discovery rejects foreign and nonarchive videos',()=>{
  const report=summarizeVodAvailability([{id:'99',user_id:'42',type:'archive'},{id:'100',user_id:'43',type:'archive'},{id:'101',user_id:'42',type:'upload'}],'42');
  assert.deepEqual(report.eligibleArchiveIds,['99']);
  assert.equal(report.publicationCreated,false);
});
