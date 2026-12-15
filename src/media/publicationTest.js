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
export function reconcileLegacyPublication(rows,creatorId){
  const start=Date.parse('2026-12-15T19:57:29Z'),end=Date.parse('2026-12-15T20:57:30Z');
  const matches=(Array.isArray(rows)?rows:[]).filter(c=>c?.broadcaster_id===OWNER&&c.creator_id===creatorId&&c.title==='SweatyClanker automated VOD clip test'&&Date.parse(c.created_at)>=start&&Date.parse(c.created_at)<=end&&/^[A-Za-z0-9_-]{1,160}$/.test(c.id||'')&&/^\d+$/.test(c.video_id||'')&&Math.abs(Number(c.duration)-15)<=1).map(c=>({clipId:c.id,vodId:c.video_id,createdAt:c.created_at,duration:c.duration}));
  return {sampledClips:Array.isArray(rows)?rows.length:0,matches,exactIntentAvailable:false,publicationVerified:false,retryAllowed:false};
}
// Check only possible keys from owned, currently visible VODs and the
// four offsets used by the historical test. Never scan unrelated Redis keys.
export async function recoverLegacyIntents(redis,vods){
  const candidates=[];
  for(const v of (Array.isArray(vods)?vods:[]).slice(0,10)){
    if(v?.user_id!==OWNER||v.type!=='archive'||!/^\d+$/.test(v.id||''))continue;
    for(const endSeconds of [75,105,135,195]){
      candidates.push({vodId:v.id,endSeconds,durationSeconds:15,createdAt:v.created_at||null,publishedAt:v.published_at||null,visibility:v.viewable||null});
    }
  }
  if(!candidates.length||typeof redis.mget!=='function')return {checked:0,matches:[],exactAttribution:false};
  const keys=candidates.map(c=>'sweatyclanker:vod-clip-intent:v1:'+OWNER+':'+c.vodId+':'+c.endSeconds+':15');
  const values=await redis.mget(...keys);
  const matches=candidates.flatMap((c,i)=>values[i]==='pending'?[{...c,reservation:'pending'}]:typeof values[i]==='string'&&/^created:[A-Za-z0-9_-]{1,160}$/.test(values[i])?[{...c,reservation:'created',clipId:values[i].slice(8)}]:[]);
  return {checked:keys.length,matches,exactAttribution:false};
}
// A distinct owner-authorized alternative test, not a retry of the failed
// interval. Requires the recovered original intent and an empty reconciliation.
export async function runAlternativePublication({state,redis,helix,create,log,enabled}){
  if(!enabled||state?.channel!=='saevond'||state.broadcasterId!==OWNER||state.live||state.ending||!redis)return;
  const originalKey='sweatyclanker:owner-requested-vod-publication-test:20261215';
  const key=originalKey+':alternative:v1';
  if(await redis.get(key)||await redis.get(originalKey)!=='reserved')return;
  const vods=await helix('/videos',{user_id:OWNER,type:'archive',sort:'time',first:10});
  const diagnostic=await recoverLegacyIntents(redis,vods);
  if(diagnostic.matches.length!==1||diagnostic.matches[0].vodId!=='2958264749'||diagnostic.matches[0].endSeconds!==75||diagnostic.matches[0].reservation!=='pending'){log.info('sweaty_alternative_blocked original_intent_unconfirmed');return;}
  const existing=await helix('/clips',{broadcaster_id:OWNER,first:100,started_at:'2026-12-15T19:57:29Z',ended_at:new Date().toISOString()});
  if(!Array.isArray(existing)||existing.length!==0){log.info('sweaty_alternative_blocked reconciliation_not_empty');return;}
  const eligible=vods.filter(v=>v?.id!=='2958264749'&&v?.viewable==='public'&&Date.parse(v.published_at)>0&&Date.now()-Date.parse(v.published_at)>=24*3600000);
  const plan=choosePublicationTest(eligible,OWNER);
  if(!plan){log.info('sweaty_alternative_blocked no_alternative_archive');return;}
  plan.title='SweatyClanker automated VOD publication test 2';
  if(await redis.set(key,JSON.stringify({state:'reserved',plan,requestedAt:new Date().toISOString()}),'NX')!=='OK')return;
  log.info('sweaty_alternative_intent '+JSON.stringify({vodId:plan.vodId,endSeconds:plan.endSeconds,duration:plan.durationSeconds,excludedVod:'2958264749'}));
  try{
    const row=await create(plan);
    const {verifiedClipRow}=await import('../clips/verifiedClip.js');
    if(!verifiedClipRow(row,{clipId:row?.id,broadcasterId:OWNER,vodId:plan.vodId}))throw Error('publication_readback_mismatch');
    const receipt={clipId:row.id,url:row.url,broadcasterId:OWNER,vodId:plan.vodId,independentReadback:true,publicationCreated:true,testOnly:true,semanticVerified:false,viralAccuracyVerified:false};
    if(await redis.set(key,JSON.stringify(receipt))!=='OK')throw Error('publication_receipt_persistence_failed');
    log.info('sweaty_alternative_publication_receipt '+JSON.stringify(receipt));
  }catch(e){
    const status=Number(e?.response?.status)||null;
    const body=e?.response?.data;
    // Only classify the provider error; never log free-form response, URLs,
    // credentials or request headers.
    const message=typeof body?.message==='string'?body.message:'';
    const category=/not authorized|forbidden/i.test(message)?'permission':/not found/i.test(message)?'not_found':/offset|duration|invalid/i.test(message)?'validation':/internal|server/i.test(message)?'server': 'unclassified';
    log.warn('sweaty_alternative_publication_error '+JSON.stringify({status,category,vodId:plan.vodId,ambiguous:true,retryAllowed:false}));
  }
}
export async function runPublicationTest({state,redis,helix,create,log,enabled,lookupCreator=async()=> (await import('../twitch/auth.js')).getAuthenticatedUserId()}) {
  if(!enabled||state?.channel!=='saevond'||state.broadcasterId!==OWNER||state.live||state.ending||!redis)return;
  const key='sweatyclanker:owner-requested-vod-publication-test:20261215';
  const prior=await redis.get(key);
  if(prior){
    // Recover evidence after the actual 2026-12-15 HTTP 500, without ever
    // repeating the creation request. Legacy reservation lacks the VOD plan.
    if(prior==='reserved'){
      const creatorId=await lookupCreator();
      if(!creatorId)return;
      const auditKey=key+':reconciliation:v2';
      if(await redis.set(auditKey,'checked','EX',3600,'NX')!=='OK')return;
      const rows=await helix('/clips',{broadcaster_id:OWNER,first:100,started_at:'2026-12-15T19:57:29Z',ended_at:'2026-12-15T20:57:30Z'});
      const report=reconcileLegacyPublication(rows,creatorId);
      log.info('sweaty_publication_reconciliation_receipt '+JSON.stringify(report));
      try{
        const vods=await helix('/videos',{user_id:OWNER,type:'archive',sort:'time',first:10});
        const intents=await recoverLegacyIntents(redis,vods);
        log.info('sweaty_vod_intent_diagnostic '+JSON.stringify(intents));
      }catch(e){log.warn('sweaty_vod_intent_diagnostic_unavailable '+(Number(e?.response?.status)||'read_failed'));}
    }
    return;
  }
  const vods=await helix('/videos',{user_id:OWNER,type:'archive',sort:'time',first:10});
  const plan=choosePublicationTest(vods,OWNER);
  if(!plan){log.info('sweaty_publication_test_blocked no_eligible_owned_archive');return;}
  // No expiry: this specific owner request can produce at most one attempt,
  // even after a process restart or ambiguous external failure.
  if(await redis.set(key,JSON.stringify({state:'reserved',plan,requestedAt:new Date().toISOString()}),'NX')!=='OK')return;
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
