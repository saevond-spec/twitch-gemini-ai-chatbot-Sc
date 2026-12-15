// Twitch-only clip identity and durable VOD creation coordination.
const idPattern=/^[A-Za-z0-9_-]{1,160}$/;
export function verifiedClipRow(row,{clipId,broadcasterId,vodId}) {
  if(!row||!idPattern.test(clipId)||row.id!==clipId||row.broadcaster_id!==broadcasterId)return false;
  if(vodId&&row.video_id!==vodId)return false;
  try{
    const u=new URL(row.url);
    return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&!u.search&&!u.hash&&
      ((u.hostname==='clips.twitch.tv'&&u.pathname==='/'+clipId)||
      (u.hostname==='www.twitch.tv'&&u.pathname.endsWith('/clip/'+clipId)));
  }catch{return false;}
}
export async function coordinateVodClip({redis,broadcasterId,vodId,endSeconds,duration,create,readback}) {
  if(!redis||!/^\d+$/.test(broadcasterId)||!/^\d+$/.test(vodId)||!Number.isSafeInteger(endSeconds)||endSeconds<duration||!Number.isFinite(duration)||duration<5||duration>60)throw Error('VOD clip reservation unavailable');
  const key='sweatyclanker:vod-clip-intent:v1:'+broadcasterId+':'+vodId+':'+endSeconds+':'+duration;
  const ttl=90*86400;
  const claimed=await redis.set(key,'pending','EX',ttl,'NX');
  let clipId;
  if(claimed==='OK'){
    // Ambiguous failures leave the reservation in place. Never blindly retry a POST.
    const created=await create();
    clipId=created?.id;
    if(typeof clipId!=='string'||!idPattern.test(clipId))throw Error('VOD clip creation outcome uncertain');
    if(await redis.set(key,'created:'+clipId,'EX',ttl)!=='OK')throw Error('VOD clip receipt persistence uncertain');
  }else{
    const saved=await redis.get(key);
    if(typeof saved!=='string'||!saved.startsWith('created:')||!idPattern.test(saved.slice(8)))throw Error('VOD clip creation already reserved or uncertain');
    clipId=saved.slice(8);
  }
  const row=await readback(clipId);
  if(!verifiedClipRow(row,{clipId,broadcasterId,vodId}))throw Error('VOD clip identity not verified');
  return row;
}
