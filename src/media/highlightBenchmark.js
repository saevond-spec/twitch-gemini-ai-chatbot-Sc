// Prospective Twitch-only evaluation. View gains are exposure-dependent,
 // not ground truth for semantic gameplay or an assurance of virality.
const HOUR=3600000;
const validId=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,160}$/.test(x);
const validViews=x=>Number.isSafeInteger(x)&&x>=0;
export function evaluateRanking(outcomes) {
  let concordant=0,discordant=0,scoreTies=0,outcomeTies=0;
  const rows=outcomes.filter(x=>Number.isFinite(x.score)&&Number.isFinite(x.viewsPerDay));
  for(let i=0;i<rows.length;i++)for(let j=i+1;j<rows.length;j++){
    const a=rows[i],b=rows[j],ds=Math.sign(a.score-b.score),dy=Math.sign(a.viewsPerDay-b.viewsPerDay);
    if(!dy)outcomeTies++;else if(!ds)scoreTies++;else if(ds===dy)concordant++;else discordant++;
  }
  const comparable=concordant+discordant+scoreTies;
  return {completed:rows.length,comparable,concordant,discordant,scoreTies,outcomeTies,
    concordance:comparable?(concordant+0.5*scoreTies)/comparable:null,
    exploratory:rows.length<20||comparable<30,viralAccuracyVerified:false,causalAttribution:false};
}
export function advanceBenchmark(previous,rows,broadcasterId,now) {
  const prior=previous?.broadcasterId===broadcasterId?previous:{};
  const observed=new Map(rows.filter(r=>r?.broadcaster_id===broadcasterId&&validId(r.id)&&validViews(r.view_count)).map(r=>[r.id,r.view_count]));
  const pending=[],outcomes=Array.isArray(prior.outcomes)?prior.outcomes.slice(-82):[];
  for(const p of Array.isArray(prior.pending)?prior.pending.slice(-82):[]){
    if(!validId(p.id)||!validViews(p.views)||!Number.isFinite(p.score)||!Number.isFinite(p.at))continue;
    const elapsed=now-p.at;
    if(elapsed<23*HOUR){pending.push(p);continue;}
    if(elapsed>49*HOUR)continue;
    if(!observed.has(p.id)){pending.push(p);continue;}
    const gain=observed.get(p.id)-p.views;
    if(gain<0)continue;
    outcomes.push({id:p.id,score:p.score,viewsPerDay:gain*24*HOUR/elapsed,elapsedHours:elapsed/HOUR});
  }
  return {broadcasterId,pending,outcomes:outcomes.slice(-82)};
}
export function chooseEvaluationClip(rows,broadcasterId,ledger) {
  const used=new Set([...ledger.pending,...ledger.outcomes].map(x=>x.id));
  // Prefer previously unscored clips; short clips conserve free compute.
  return rows.filter(c=>c?.broadcaster_id===broadcasterId&&validId(c.id)&&validViews(c.view_count)&&Number.isFinite(c.duration)&&c.duration>=5&&c.duration<=60&&!used.has(c.id))
    .sort((a,b)=>a.duration-b.duration||a.id.localeCompare(b.id))[0]||null;
}
export function addPrediction(ledger,clip,score,now) {
  if(!clip||clip.broadcaster_id!==ledger.broadcasterId||!validId(clip.id)||!validViews(clip.view_count)||!Number.isFinite(score)||score<0||score>100||!Number.isFinite(now)||[...ledger.pending,...ledger.outcomes].some(x=>x.id===clip.id))return ledger;
  return {...ledger,pending:[...ledger.pending,{id:clip.id,views:clip.view_count,score,at:now}].slice(-82)};
}
