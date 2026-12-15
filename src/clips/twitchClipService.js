import axios from 'axios';
import { config } from '../config/index.js';
import { getAccessToken, getAuthenticatedUserId } from '../twitch/auth.js';
import { createLogger } from '../logger/index.js';
import { verifiedClipRow, coordinateVodClip } from './verifiedClip.js';

const log = createLogger('CLIP');
const HELIX = 'https://api.twitch.tv/helix';

function headers() {
  const token = getAccessToken();
  if (!token) throw new Error('Twitch authorization required');
  return { Authorization: `Bearer ${token}`, 'Client-Id': config.twitch.clientId };
}

async function helixPost(path, params) {
  const response = await axios.post(`${HELIX}${path}`, null, { params, headers: headers(), timeout: 15000, maxRedirects: 0 });
  return response.data?.data || [];
}

async function helixGet(path, params) {
  const response = await axios.get(`${HELIX}${path}`, { params, headers: headers(), timeout: 15000, maxRedirects: 0 });
  return response.data?.data || [];
}

export async function createLiveClip({ broadcasterId, durationSeconds = 35, title }) {
  const duration = Math.max(5, Math.min(60, Number(durationSeconds) || 35));
  const [clip] = await helixPost('/clips', {
    broadcaster_id: broadcasterId,
    duration,
    title: String(title || 'SweatyClanker live highlight').slice(0, 100),
  });
  if (!clip?.id) throw new Error('Twitch did not return a live clip id');

  for (let i = 0; i < 12; i += 1) {
    if (i) await new Promise(r => setTimeout(r, 5000));
    const [ready] = await helixGet('/clips', { id: clip.id });
    if (verifiedClipRow(ready,{clipId:clip.id,broadcasterId})) {
      log.info(`Live Twitch clip ready: ${clip.id}`);
      return { ...ready, edit_url: clip.edit_url };
    }
  }

  throw new Error(`Live Twitch clip ${clip.id} was not ready after 60 seconds`);
}

export async function createClipFromVod({ broadcasterId, vodId, endSeconds, durationSeconds, title }) {
  const duration = Math.max(5, Math.min(60, Number(durationSeconds) || 30));
  const editorId = getAuthenticatedUserId();
  if (!editorId) throw new Error('Authenticated Twitch editor id is unavailable; reconnect Twitch');
  const {getRedis}=await import('../storage/redis.js');
  const offset=Math.max(Math.ceil(duration),Math.round(endSeconds));
  const ready=await coordinateVodClip({
    redis:getRedis(),broadcasterId,vodId,endSeconds:offset,duration,
    create:async()=>{
      const [clip]=await helixPost('/videos/clips',{
        editor_id:editorId,broadcaster_id:broadcasterId,vod_id:vodId,vod_offset:offset,duration,
        title:String(title||'SweatyClanker highlight').slice(0,100),
      });
      return clip;
    },
    readback:async clipId=>{
      for(let i=0;i<12;i++){
        if(i)await new Promise(r=>setTimeout(r,5000));
        const [row]=await helixGet('/clips',{id:clipId});
        if(verifiedClipRow(row,{clipId,broadcasterId,vodId}))return row;
      }
      throw Error('VOD clip readback not ready; creation will not be repeated');
    },
  });
  log.info('sweaty_vod_clip_verified '+JSON.stringify({clipId:ready.id,broadcasterId,vodId,independentReadback:true}));
  return ready;
}

export async function getClipDownloads({ broadcasterId, clipId }) {
  const editorId = getAuthenticatedUserId();
  if (!editorId) throw new Error('Authenticated Twitch editor id is unavailable; reconnect Twitch');
  const [download] = await helixGet('/clips/downloads', {
    editor_id: editorId,
    broadcaster_id: broadcasterId,
    clip_id: clipId,
  });
  if (!download) throw new Error(`No Twitch download URL returned for clip ${clipId}`);
  return download;
}
