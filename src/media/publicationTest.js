// One owner-requested Twitch-only publication test. This verifies transport,
// not gameplay semantics or viral quality. Never automatically retry a POST.
const OWNER='63722174';
export function choosePublicationTest(vods,broadcasterId) {
  if(broadcasterId!==OWNER||!Array.isArray(vods))return null;
  for(const v of vods){
    if(v?.user_id!==OWNER||v.type!=='archive'||!/^\d+$/.test(v.id||''))continue;
    const m=String(v.duration||'').match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
    if(!m)continue;
    const total=Number(m[1]||0)*3600+Number(m[2]||0)*60+Number(m[3]||0);
    if(!Number.isSafeInteger(total)||total<90)continue;
    // Avoid the initial minute and known muted intervals; don't claim this
    // is a verified highlight. One fifteen-second transport sample.
    for(const start of [60,90,120,180]){
      const end=start+15;
      if(end>total)continue;
      if((v.muted_segments||[]).some(m=>!Number.isFinite(m.offset)||!Number.isFinite(m.duration)||(m.offset<end&&m.offset+m.duration>start)))continue;
      return {broadcasterId:OWNER,vodId:v.id,endSeconds:end,durationSeconds:15,title:'SweatyClanker automated VOD clip test'};
    }
  }
  return null;
}
export async function runPublicationTest({state,redis,helix,create,log,enabled}) {
  if(!enabled||state?.channel!=='saevond'||state.broadcasterId!==OWNER||state.live||state.ending||!redis)return;
  const key='sweatyclanker:owner-requested-vod-publication-test:20261215';
  if(await redis.get(key))return;
  const vods=await helix('/videos',{user_id:OWNER,type:'archive',sort:'time',first:10});
  const plan=choosePublicationTest(vods,OWNER);
  if(!plan){log.info('sweaty_publication_test_blocked no_eligible_owned_archive');return;}
  // No expiry: this specific owner request can produce at most one attempt,
  // even after a process restart or ambiguous external failure.
  if(await redis.set(key,'reserved','NX')!=='OK')return;
  try{
    const row=await create(plan);
    const {verifiedClipRow}=await import('../clips/verifiedClip.js');
    if(!verifiedClipRow(row,{clipId:row?.id,broadcasterId:OWNER,vodId:plan.vodId}))throw Error('publication_readback_mismatch');
    const receipt={clipId:row.id,url:row.url,broadcasterId:OWNER,vodId:plan.vodId,duration:row.duration,independentReadback:true,publicationCreated:true,semanticVerified:false,viralAccuracyVerified:false,testOnly:true};
    if(await redis.set(key,JSON.stringify(receipt))!=='OK')throw Error('publication_receipt_persistence_failed');
    log.info('sweaty_autonomous_publication_receipt '+JSON.stringify(receipt));
  }catch(e){
    log.warn('sweaty_publication_test_blocked '+(Number(e?.response?.status)||(/^[a-z_]{1,64}$/.test(e?.message||'')?e.message:'outcome_uncertain')));
  }
}
