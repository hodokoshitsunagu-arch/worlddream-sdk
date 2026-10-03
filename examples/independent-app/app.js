import { createAuthClient, mountLoginPicker, mountTelegramLoginWidget, createBrowserPlatform, detectBrowserPlatform } from '@worlddream/sdk/auth';
import { RoomClient } from '@worlddream/sdk/room';
import { VoiceSession } from '@worlddream/sdk/voice';
import { RoomChrome } from '@worlddream/sdk/ui';
const $ = s => document.querySelector(s);
let handoffToken = new URLSearchParams(location.hash.slice(1)).get('handoff');
if (handoffToken) history.replaceState(null, '', location.pathname + location.search);
const surface = detectBrowserPlatform();
const baseUrl = surface === 'discord' ? '/.proxy' : '';
const auth = createAuthClient({baseUrl});
const config = await fetch(`${baseUrl}/example-config`).then(r=>r.json());
let terminalError = false;
const showError = error => { terminalError = true; $('#status').textContent = error.code || error.message; };
let chrome, voice, client, disposing = Promise.resolve();
let connectionGeneration = 0;
async function session() { const { session } = await auth.session(); $('#status').textContent = session ? `Signed in: ${session.name}` : 'Sign in to create or join'; return session; }
async function loadScript(url, existing) {
  if(existing()) return existing();
  await new Promise((resolve,reject)=>{const script=document.createElement('script');script.src=url;script.onload=resolve;script.onerror=()=>reject(new Error('Platform SDK failed to load'));document.head.append(script);});
  return existing();
}
const platform = createBrowserPlatform({platform:surface,liffId:config.liffId,discordClientId:config.discordClientId,
  loadLine:()=>loadScript('https://static.line-scdn.net/liff/edge/2/sdk.js',()=>globalThis.liff),
  loadDiscord:()=>import(`${baseUrl}/vendor/discord-sdk.mjs`),
});
const pickerClient = {...auth,providers:async()=>{const result=await auth.providers();return {...result,providers:result.providers.map(provider=>
  provider.id===surface && ['line','discord'].includes(surface) ? {...provider,mode:'evidence'} : provider)};}};
let widget;
mountLoginPicker({ container: $('#login'), client: pickerClient, onEvidence: async id => {
  if (config.fixture) return { kind:'dev', name: sessionStorage.getItem('fixtureName') || 'SDK fixture' };
  if (platform.id === id) return platform.evidence();
  if (id === 'telegram' && config.telegramBotUsername) return new Promise((resolve,reject) => {
    widget?.destroy(); widget = mountTelegramLoginWidget({ container: $('#login'), botUsername: config.telegramBotUsername,
      onEvidence: value => { widget.destroy(); resolve(value); }, onError: reject });
  });
  throw new Error('This provider requires a configured platform surface');
}, onLogin: session, onError: showError });
async function dispose(invalidate = true) { if(invalidate) ++connectionGeneration;
  const oldVoice=voice, oldClient=client, oldChrome=chrome; voice=client=chrome=null;
  disposing = disposing.then(async()=>{ await oldVoice?.close(); oldClient?.close(); oldChrome?.destroy(); }); await disposing; }
async function enter(intent) {
  const generation = ++connectionGeneration;
  await dispose(false);
  if(generation !== connectionGeneration) return;
  terminalError = false;
  chrome = new RoomChrome({ container: $('#room'), mode: platform.voiceMode, onError: showError,
    onChat: text => client.sendChat(text), onMicRole: (id,enabled)=>client.setMicRole(id,enabled),
    onVoiceAction: async action => { if(action==='retry') await voice.retry(); if(action==='playback') await voice.activatePlayback();
      if(action==='microphone-on') await voice.setMicrophoneIntent(true); if(action==='microphone-off') await voice.setMicrophoneIntent(false);
      if(action==='handoff') { const grant=await client.issueBrowserHandoff(); await platform.openExternal(`${location.origin}/#handoff=${encodeURIComponent(grant.token)}`); } } });
  client = new RoomClient({ url:()=>`${location.protocol==='https:'?'wss':'ws'}://${location.host}${baseUrl}/room-ws`,storagePrefix:'sdk-example.room.', reauthenticateUrl: ()=>'/', onEvent: event => {
    if(generation !== connectionGeneration) return;
    if(event.type==='room.snapshot') { chrome.update(event, voice?.state); $('#code').value=event.room.code; if(platform.voiceMode==='webrtc') voice?.sync(event); }
    if(event.type==='room.chat') chrome.appendMessage({name:event.message.from,text:event.message.text});
  }, onState: state=>{ if(generation === connectionGeneration && !terminalError) $('#status').textContent=state; } });
  voice = new VoiceSession({ client, onState: state=>{ if(generation === connectionGeneration && client?.snapshot) chrome.update(client.snapshot,state); } });
  try { await client.enter(intent); } catch(error) { if(generation === connectionGeneration) throw error; }
}
$('#entry').onsubmit=e=>{ e.preventDefault(); enter({type:'room.create',name:$('#name').value,visibility:'private'}).catch(showError); };
$('#join').onsubmit=e=>{ e.preventDefault(); enter({type:'room.join',code:$('#code').value.toUpperCase()}).catch(showError); };
$('#leave').onclick=async()=>{ client?.leave(); await dispose(); await session(); };
$('#logout').onclick=async()=>{ await auth.logout(); await dispose(); await session(); };
await session();
if (handoffToken) {
  const confirm = document.createElement('button'); confirm.textContent = 'Confirm browser takeover';
  $('#room').before(confirm);
  confirm.onclick = async () => { const token=handoffToken; handoffToken=null; confirm.remove();
    try { await enter({type:'room.handoff.join',handoffToken:token,takeover:true}); } catch(error) { showError(error); } };
}
window.addEventListener('pagehide',()=>{ widget?.destroy(); platform.destroy(); void dispose(); });
