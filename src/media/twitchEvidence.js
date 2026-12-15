// SweatyClanker only: evidence from an existing, broadcaster-owned Twitch clip.
// No clip creation, social delivery, provider calls or persistent media storage.
import axios from 'axios';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import ffmpegPath from 'ffmpeg-static';
import {advanceBenchmark,chooseEvaluationClip,addPrediction,evaluateRanking} from './highlightBenchmark.js';
const getClipDownloads = async args => (await import('../clips/twitchClipService.js')).getClipDownloads(args);
import { createLogger } from '../logger/index.js';

const log = createLogger('TWITCH_MEDIA');
const MAX_BYTES = 48 * 1024 * 1024;
const FRAME = 96 * 54;
// Exact distribution observed in the authenticated Helix clip-download response
// on 2026-12-15. Never allow arbitrary CloudFront distributions or redirects.
const HOSTS = new Set(['production.assets.clips.twitchcdn.net','clips-media-assets2.twitch.tv','d1ndex63qxojbr.cloudfront.net']);
export function mediaUrlAllowed(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && HOSTS.has(u.hostname) && !u.username && !u.password && !u.port && !u.hash;
  } catch { return false; }
}
// Never log signed paths, query parameters, credentials, or full URLs.
export function describeMediaUrl(value) {
  if(value===null||value===undefined||value==='')return {state:'missing'};
  try{
    const u=new URL(value);
    return {state:mediaUrlAllowed(value)?'allowed':'rejected',host:/^[a-z0-9.-]{1,253}$/.test(u.hostname)?u.hostname:'invalid',https:u.protocol==='https:',hasCredentials:Boolean(u.username||u.password),hasPort:Boolean(u.port),hasFragment:Boolean(u.hash)};
  }catch{return {state:'malformed'};}
}
export function chooseMediaUrl(receipt) {
  return [receipt?.landscape_download_url,receipt?.portrait_download_url].find(mediaUrlAllowed)||null;
}
export function pickOwnedClip(rows, broadcasterId) {
  return (Array.isArray(rows) ? rows : []).filter(c => c &&
    c.broadcaster_id === broadcasterId && /^[A-Za-z0-9_-]{1,160}$/.test(c.id || '') &&
    typeof c.duration === 'number' && Number.isFinite(c.duration) && c.duration >= 5 && c.duration <= 60)
    .sort((a,b) => (Number(b.view_count)||0) - (Number(a.view_count)||0) || a.id.localeCompare(b.id))[0] || null;
}
export function measureVideo(bytes) {
  const frames = bytes.length / FRAME;
  if (!Number.isInteger(frames) || frames < 2 || frames > 122) throw new Error('video_evidence_incomplete');
  let total = 0;
  for (let i=FRAME;i<bytes.length;i++) total += Math.abs(bytes[i]-bytes[i-FRAME]);
  return { frames, motion: Number((total / ((frames-1)*FRAME*255)).toFixed(6)) };
}
export function measureAudio(bytes) {
  if (bytes.length < 2 || bytes.length % 2 || bytes.length > 976000) throw new Error('audio_evidence_incomplete');
  let square = 0;
  for (let i=0;i<bytes.length;i+=2) square += (bytes.readInt16LE(i)/32768)**2;
  return { samples: bytes.length/2, rms: Number(Math.sqrt(square/(bytes.length/2)).toFixed(6)) };
}
// Rank observable activity, never infer a specific kill, victory or game event
// from motion/audio alone. Half-second motion bins, one-second audio bins.
export function rankActivityWindows(videoBytes,audioBytes,seconds) {
  const {frames}=measureVideo(videoBytes);
  const motion=[];
  for(let f=1;f<frames;f++){
    let delta=0;
    for(let j=0;j<FRAME;j++)delta+=Math.abs(videoBytes[f*FRAME+j]-videoBytes[(f-1)*FRAME+j]);
    motion.push(delta/(FRAME*255));
  }
  const audio=[];
  if(audioBytes){
    measureAudio(audioBytes);
    for(let i=0;i+16000<=audioBytes.length;i+=16000)audio.push(measureAudio(audioBytes.subarray(i,i+16000)).rms);
  }
  const median=xs=>{const v=[...xs].sort((a,b)=>a-b);return v.length?(v[Math.floor((v.length-1)/2)]+v[Math.ceil((v.length-1)/2)])/2:0;};
  const baselineMotion=median(motion),baselineAudio=median(audio);
  const windows=[];
  for(let start=0;start+2<=seconds;start++){
    const m=motion.slice(start*2,Math.min(motion.length,(start+2)*2-1));
    const a=audio.slice(start,start+2);
    if(m.length<3)continue;
    const mean=xs=>xs.reduce((n,x)=>n+x,0)/xs.length;
    const visual=mean(m),sound=a.length===2?mean(a):null;
    const motionLift=Math.max(0,visual-baselineMotion),audioLift=sound===null?0:Math.max(0,sound-baselineAudio);
    // Bounded heuristic, not a probability or validated virality predictor.
    // Smooth saturation preserves ordering among strong signals instead of
    // giving every loud/high-motion window the same maximum score.
    const rawScore=100*(0.65*motionLift/(motionLift+0.12)+0.35*audioLift/(audioLift+0.08));
    const score=Math.round(rawScore);
    windows.push({startSeconds:start,endSeconds:start+2,score,rawScore,meanMotion:Number(visual.toFixed(6)),meanAudioRms:sound===null?null:Number(sound.toFixed(6)),classification:'activity_only'});
  }
  const best=windows.sort((x,y)=>y.rawScore-x.rawScore||x.startSeconds-y.startSeconds)[0]||null;
  return {best:best?.score>0?best:null,windowsCompared:windows.length,semanticVerified:false,viralAccuracyVerified:false};
}
export function summarizeVodAvailability(rows,broadcasterId) {
  const owned=(Array.isArray(rows)?rows:[]).filter(v=>v?.user_id===broadcasterId&&/^\d+$/.test(v.id||'')&&v.type==='archive');
  return {ownedArchives:owned.length,eligibleArchiveIds:owned.map(v=>v.id).slice(0,10),completeInventory:false,publicationCreated:false};
}
async function fetchMedia(url, file) {
  if (!mediaUrlAllowed(url)) throw new Error('media_host_rejected');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 35000);
  try {
    const response = await axios.get(url, { responseType:'stream', maxRedirects:0, timeout:15000, signal:controller.signal, proxy:false });
    const size = Number(response.headers['content-length'] || 0);
    if (size > MAX_BYTES) { response.data.destroy(); throw new Error('media_size_limit'); }
    let count = 0;
    const limit = new Transform({ transform(chunk, enc, cb) {
      count += chunk.length;
      if (count > MAX_BYTES) cb(new Error('media_size_limit')); else cb(null,chunk);
    }});
    await pipeline(response.data,limit,createWriteStream(file,{flags:'wx',mode:0o600}),{signal:controller.signal});
    if (!count) throw new Error('empty_media');
    return count;
  } finally { clearTimeout(timeout); }
}
function decode(file, outputArgs, maxOutput, seconds=60) {
  return new Promise((resolve,reject) => {
    if (!ffmpegPath) { reject(new Error('ffmpeg_unavailable')); return; }
    const child = spawn(ffmpegPath,['-nostdin','-hide_banner','-loglevel','error','-protocol_whitelist','file,pipe','-max_alloc','33554432','-threads','1','-filter_threads','1','-f','mov','-i',file,'-t',String(seconds),...outputArgs,'pipe:1'], {stdio:['ignore','pipe','pipe']});
    let chunks=[], n=0, stderr='', aborted=false;
    const timer=setTimeout(()=>{aborted='decode_time_limit'; child.kill('SIGKILL');},20000);
    child.stdout.on('data',chunk=>{ n+=chunk.length; if(n>maxOutput&&!aborted){aborted='decode_output_limit';child.kill('SIGKILL');}else if(!aborted) chunks.push(chunk); });
    child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-1000);});
    child.on('error',()=>{clearTimeout(timer);reject(new Error('ffmpeg_unavailable'));});
    child.on('close',code=>{
      clearTimeout(timer);
      if(aborted) reject(new Error(aborted));
      else if(code!==0) reject(new Error(/matches no streams|does not contain any stream/i.test(stderr)?'missing_stream':'decode_failed'));
      else resolve(Buffer.concat(chunks));
    });
  });
}
export async function analyzeExistingClip(clip, { downloads = getClipDownloads, retrieve = fetchMedia, decoder = decode, sampleSeconds = null } = {}) {
  if(!Number.isFinite(clip?.duration)||clip.duration<5||clip.duration>60)throw Error('invalid_clip_duration');
  const seconds=sampleSeconds===null?clip.duration:Math.min(clip.duration,sampleSeconds);
  if(!Number.isFinite(seconds)||seconds<5||seconds>60)throw Error('invalid_sample_duration');
  const receipt=await downloads({broadcasterId:clip.broadcaster_id,clipId:clip.id});
  if(receipt?.clip_id!==clip.id) throw new Error('clip_receipt_mismatch');
  const url=chooseMediaUrl(receipt);
  if(!url){
    log.info('sweaty_clip_url_diagnostic '+JSON.stringify({landscape:describeMediaUrl(receipt.landscape_download_url),portrait:describeMediaUrl(receipt.portrait_download_url)}));
    throw new Error('media_host_rejected');
  }
  const dir=await mkdtemp(join(tmpdir(),'sweaty-evidence-'));
  try {
    const file=join(dir,'clip.mp4');
    const bytes=await retrieve(url,file);
    const videoBytes=await decoder(file,['-map','0:v:0','-an','-vf','fps=2,scale=96:54,format=gray','-f','rawvideo'],FRAME*(Math.ceil(seconds*2)+2),seconds);
    const video=measureVideo(videoBytes);
    // Require coverage consistent with Twitch's duration, not just two decoded frames.
    if(Math.abs(video.frames/2-seconds)>1) throw new Error('video_duration_mismatch');
    let audio=null,audioBytes=null;
    try { audioBytes=await decoder(file,['-map','0:a:0','-vn','-ac','1','-ar','8000','-f','s16le'],Math.ceil(seconds*16000)+16000,seconds);
      audio=measureAudio(audioBytes);
      if(Math.abs(audio.samples/8000-seconds)>1)throw Error('audio_duration_mismatch'); }
    catch(e){if(e.message!=='missing_stream') throw e;}
    return {sourcePlatform:'twitch',clipId:clip.id,broadcasterId:clip.broadcaster_id,mediaBytes:bytes,duration:clip.duration,sampleSeconds:seconds,fullClipDecoded:seconds===clip.duration,...video,audio,activity:rankActivityWindows(videoBytes,audioBytes,seconds),mediaDecoded:true,semanticVerified:false,publicationCreated:false};
  } finally { await rm(dir,{recursive:true,force:true}); }
}
// Bounded discovery: recent first, then all-time if the recent sample is ineligible.
export function buildClipViewSample(rows,broadcasterId,now) {
  const clips=Object.create(null);
  for(const c of Array.isArray(rows)?rows.slice(0,100):[]){
    if(c?.broadcaster_id!==broadcasterId||!(/^[A-Za-z0-9_-]{1,160}$/).test(c.id||'')||!Number.isSafeInteger(c.view_count)||c.view_count<0)continue;
    if(Object.hasOwn(clips,c.id))continue;
    clips[c.id]=c.view_count;
  }
  return {at:new Date(now).toISOString(),broadcasterId,clips};
}
export function compareClipViewSamples(previous,current) {
  const ids=Object.keys(current.clips);
  const prior=previous?.broadcasterId===current.broadcasterId&&Date.parse(previous.at)<Date.parse(current.at)?previous.clips:null;
  const shared=prior?ids.filter(id=>Object.hasOwn(prior,id)&&Number.isSafeInteger(prior[id])&&prior[id]>=0):[];
  return {sampleAt:current.at,sampledClips:ids.length,sampledViews:ids.reduce((n,id)=>n+current.clips[id],0),
    priorAt:shared.length?previous.at:null,matchedClips:shared.length,matchedViewDelta:shared.length?shared.reduce((n,id)=>n+current.clips[id]-prior[id],0):null,completeInventory:false,causalAttribution:false};
}
async function recordClipViewSample(redis,rows,broadcasterId,now) {
  const current=buildClipViewSample(rows,broadcasterId,now);
  if(!Object.keys(current.clips).length)return;
  const key='sweatyclanker:owned-clip-view-sample:v1:'+broadcasterId;
  let previous=null;
  try{previous=JSON.parse(await redis.get(key)||'null');}catch{}
  const report=compareClipViewSamples(previous,current);
  // An hourly retry must not replace the daily baseline.
  if(!previous||!Number.isFinite(Date.parse(previous.at))||now-Date.parse(previous.at)>=23*3600000){
    await redis.set(key,JSON.stringify(current),'EX',90*86400);
    log.info('sweaty_clip_growth_receipt '+JSON.stringify(report));
  }
}
export async function discoverOwnedClip(helix,broadcasterId,now=Date.now()) {
  const recent=await helix('/clips',{broadcaster_id:broadcasterId,first:100,started_at:new Date(now-30*86400000).toISOString(),ended_at:new Date(now).toISOString()});
  const candidate=pickOwnedClip(recent,broadcasterId);
  if(candidate)return {clip:candidate,recentReturned:recent.length,allTimeReturned:null,rows:recent};
  const all=await helix('/clips',{broadcaster_id:broadcasterId,first:100});
  return {clip:pickOwnedClip(all,broadcasterId),recentReturned:recent.length,allTimeReturned:all.length,rows:all};
}
let nextAttemptAt=0;
export async function probeExistingTwitchClip(state,helix) {
  if(process.env.SWEATY_TWITCH_MEDIA_PROBE!=='true' || state.channel!=='saevond' || state.live || state.ending || !/^\d+$/.test(state.broadcasterId || '')) return;
  if(Date.now()<nextAttemptAt) return;
  nextAttemptAt=Date.now()+3600000;
  const {getAuthPersistenceStatus}=await import('../twitch/auth.js');
  const {getRedis}=await import('../storage/redis.js');
  const auth=getAuthPersistenceStatus();
  log.info('sweaty_clip_scope_receipt '+JSON.stringify({authorized:auth.authorized,liveClipAuthorization:auth.liveClipAuthorization,vodClipAuthorization:auth.vodClipAuthorization}));
  if(!auth.vodClipAuthorization){log.info('Twitch media probe deferred: clip scope unavailable');return;}
  const redis=getRedis();
  if(!redis){log.info('Twitch media probe deferred: durable reservation unavailable');return;}
  if(process.env.SWEATY_VOD_PUBLICATION_TEST==='true'){
    try{
      const {runPublicationTest}=await import('./publicationTest.js');
      const {createClipFromVod}=await import('../clips/twitchClipService.js');
      await runPublicationTest({state,redis,helix,create:createClipFromVod,log,enabled:true});
    }catch(e){log.warn('sweaty_publication_test_blocked '+(Number(e?.response?.status)||'preflight_failed'));}
  }
  if(process.env.SWEATY_ALTERNATIVE_VOD_TEST==='true'){
    try{
      const {runAlternativePublication}=await import('./publicationTest.js');
      const {createClipFromVod}=await import('../clips/twitchClipService.js');
      await runAlternativePublication({state,redis,helix,create:createClipFromVod,log,enabled:true});
    }catch(e){log.warn('sweaty_alternative_blocked '+(Number(e?.response?.status)||'preflight_failed'));}
  }
  try {
    // At most one bounded decode attempt per eight hours across restarts.
    const reserved=await redis.set('sweatyclanker:twitch-media-probe-v8:'+state.broadcasterId,'reserved','EX',28800,'NX');
    if(reserved!=='OK') return;
    const now=Date.now();
    try {
      const vods=await helix('/videos',{user_id:state.broadcasterId,type:'archive',sort:'time',first:10});
      log.info('sweaty_vod_availability_receipt '+JSON.stringify(summarizeVodAvailability(vods,state.broadcasterId)));
    }catch(e){log.warn('VOD availability check failed: '+(Number(e?.response?.status)||'unknown'));}
    const {clip,recentReturned,allTimeReturned,rows}=await discoverOwnedClip(helix,state.broadcasterId,now);
    try{await recordClipViewSample(redis,rows,state.broadcasterId,now);}catch{log.warn('Clip growth baseline unavailable');}
    log.info('sweaty_clip_discovery_receipt '+JSON.stringify({recentReturned,allTimeReturned,eligible:Boolean(clip),completeInventory:false}));
    if(!clip){log.info('Twitch media probe: no eligible existing clip');return;}
    const benchmarkKey='sweatyclanker:highlight-benchmark:v1:'+state.broadcasterId;
    let prior=null;
    try{prior=JSON.parse(await redis.get(benchmarkKey)||'null');}catch{}
    let ledger=advanceBenchmark(prior,rows,state.broadcasterId,now);
    if(await redis.set(benchmarkKey,JSON.stringify(ledger),'EX',90*86400)!=='OK')throw Error('benchmark_persistence_failed');
    log.info('sweaty_highlight_outcome_receipt '+JSON.stringify({pending:ledger.pending.length,...evaluateRanking(ledger.outcomes),source:'historical_owned_clip_sample'}));
    const selected=chooseEvaluationClip(rows,state.broadcasterId,ledger);
    if(!selected){log.info('Highlight benchmark: no unscored eligible clip');return;}
    const result=await analyzeExistingClip(selected,{sampleSeconds:8});
    log.info('sweaty_twitch_media_receipt '+JSON.stringify(result));
    const before=ledger.pending.length;
    ledger=addPrediction(ledger,selected,result.activity.best?.rawScore||0,now);
    if(ledger.pending.length!==before+1)throw Error('benchmark_prediction_rejected');
    if(await redis.set(benchmarkKey,JSON.stringify(ledger),'EX',90*86400)!=='OK')throw Error('benchmark_persistence_failed');
    log.info('sweaty_highlight_benchmark_receipt '+JSON.stringify({pending:ledger.pending.length,...evaluateRanking(ledger.outcomes),predictionRecorded:true,prediction:{clipId:selected.id,initialViews:selected.view_count,score:result.activity.best?.rawScore||0,observedAt:new Date(now).toISOString()},source:'historical_owned_clip_sample'}));
  } catch(e) {
    const status=Number(e?.response?.status || 0);
    const safe=/^[a-z_]{1,64}$/.test(e?.message || '')?e.message:'operation_failed';
    log.warn('Twitch media probe failed: '+(status?'http_'+status:safe));
  }
}
