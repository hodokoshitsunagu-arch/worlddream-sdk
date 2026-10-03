import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {Pool} from 'pg';
import {migrateAccounts,openAccountStore,createControlConnections} from '../server/auth/index.mjs';
import {migrateRoomStore,createRoomServer} from '../server/room/index.js';
import {startTemporaryPostgres} from './room-postgres-helper.mjs';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const consumer=resolve(process.env.SDK_EXAMPLE||'examples/independent-app','node_modules/@worlddream/sdk');
const postgres=await startTemporaryPostgres('sdk-room-browser');
const pool=new Pool({connectionString:postgres.connectionString});
let mount,browser;
const revoked=[];
const server=createServer(async(req,res)=>{try{
 const pathname=new URL(req.url,'http://localhost').pathname;
 const path=pathname==='/'?resolve(dirname(fileURLToPath(import.meta.url)),'room-media-browser.html'):resolve(consumer,pathname.slice('/sdk/'.length));
 if(pathname!=='/'&&(!pathname.startsWith('/sdk/')||!path.startsWith(consumer+'/'))){res.writeHead(404);res.end();return;}
 res.setHeader('content-type',pathname.endsWith('.js')?'text/javascript':pathname.endsWith('.css')?'text/css':'text/html');res.end(await readFile(path));
}catch{res.writeHead(404);res.end();}});
try {
 await migrateAccounts(pool);await migrateRoomStore(pool);
 const store=await openAccountStore({pool});
 const sessions=[];
 for(const name of ['Host','Listener']) {const identity=await store.resolveVerifiedIdentity({provider:'test',subject:name,name});const login=await store.createSession(identity.accountId);sessions.push(login);}
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin='http://127.0.0.1:'+server.address().port;
 mount=await createRoomServer({pool,accountStore:store,origin,allowLocalHttp:true,controlConnections:createControlConnections(),readSession:req=>store.readSession((req.headers.cookie||'').split('session=')[1]?.split(';')[0]||''),
 mediaService:{available:true,provider:'livekit',issue:async({member})=>({provider:'livekit',serverUrl:'wss://fixture.invalid',participantToken:'controlled-token',canPublish:member.micRole===true,expiresAt:Date.now()+60000}),revoke:async({member})=>{revoked.push(member.id);return{revoked:true};}}});
 server.on('upgrade',(req,socket)=>{if(!mount.handleUpgrade(req,socket))socket.destroy();});
 browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE,headless:true});
 const pages=[];
 for(const session of sessions){const context=await browser.newContext();await context.addCookies([{name:'session',value:session.token,url:origin}]);const page=await context.newPage();page.on('pageerror',e=>{throw e;});await page.goto(origin);await page.waitForFunction(()=>window.ready);pages.push(page);}
 const [host,listener]=pages;
 await host.evaluate(()=>fixture.enter({type:'room.create',name:'Browser room'}));
 const code=await host.evaluate(()=>fixture.client.snapshot.room.code);
 await listener.evaluate(code=>fixture.enter({type:'room.join',code}),code);
 await listener.waitForFunction(()=>voiceState.connection==='connected'&&!voiceState.canPublish);
 const denied=await listener.evaluate(async()=>{try{await fixture.voice.setMicrophoneIntent(true);return null;}catch(e){return e.code;}});
 assert.equal(denied,'MIC_ROLE_REQUIRED');
 assert.equal(await listener.evaluate(()=>fakeRooms.some(r=>r.mic)),false);
 const member=await listener.evaluate(()=>fixture.client.snapshot.you.memberId);
 await host.locator(`button[data-member-id="${member}"][data-enabled="true"]`).click();
 await listener.waitForFunction(()=>voiceState.connection==='connected'&&voiceState.canPublish);
 assert.equal(await listener.evaluate(()=>fakeRooms.some(r=>r.mic)),false,'grant does not auto-capture');
 await listener.locator('button[data-action="playback"]').click();
 await listener.locator('button[data-action="microphone-on"]').click();
 await listener.waitForFunction(()=>voiceState.microphone==='on');
 assert.equal(await listener.evaluate(()=>fakeRooms.filter(r=>r.connected).length),1);
 await host.locator(`button[data-member-id="${member}"][data-enabled="false"]`).click();
 await listener.waitForFunction(()=>voiceState.connection==='connected'&&!voiceState.canPublish&&voiceState.microphone==='off');
 assert.ok(revoked.includes(member));
 for(const viewport of [{width:1280,height:800},{width:390,height:844}]) {
   await listener.setViewportSize(viewport);
   await listener.emulateMedia({reducedMotion:'reduce'});
   await listener.evaluate(()=>{document.documentElement.style.fontSize='100%';});
   const normal=await listener.locator('.room-speaker-name').first().evaluate(el=>({font:parseFloat(getComputedStyle(el).fontSize),line:parseFloat(getComputedStyle(el).lineHeight)}));
   assert.equal(normal.font,9);assert.equal(normal.line,12);
   await listener.evaluate(()=>{document.documentElement.style.fontSize='200%';});
   const enlarged=await listener.locator('.room-speaker-name').first().evaluate(el=>({font:parseFloat(getComputedStyle(el).fontSize),line:parseFloat(getComputedStyle(el).lineHeight)}));
   assert.equal(enlarged.font,18,'speaker label genuinely scales with root font');
   assert.equal(enlarged.line,24,'speaker label line box scales with text');
   assert.ok(await listener.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`no horizontal page overflow at ${viewport.width} with 200% root font`);
   const control=listener.locator('.room-voice-primary');
   await control.scrollIntoViewIfNeeded();
   assert.ok(await control.isVisible());assert.ok(await control.isEnabled());
   const bounds=await control.boundingBox();
   assert.ok(bounds&&bounds.x>=0&&bounds.x+bounds.width<=viewport.width&&bounds.y>=0&&bounds.y+bounds.height<=viewport.height,'voice control is reachable within viewport');
 }
 await listener.evaluate(()=>fixture.close());
 assert.equal(await listener.locator('audio').count(),0);
 assert.equal(await listener.locator('.wd-room-chrome').count(),0);
 assert.equal(await listener.evaluate(()=>fakeRooms.some(r=>r.connected||r.mic||r.listeners.size)),false);
 // Close backend while another upgraded browser socket remains live. No client close masks this.
 await mount.close();mount=null;
 await host.waitForFunction(()=>fixture.client.socket===null||fixture.client.socket.readyState!==WebSocket.OPEN);
 await host.evaluate(()=>fixture.close());
 console.log('PASS packaged browser RoomClient/VoiceSession/UI through real PG+WS: listener grants, explicit capture, demotion, destroy and backend close (LiveKit transport stub only)');
} finally {
 await browser?.close();await mount?.close();await new Promise(r=>server.close(r));await pool.end();await postgres.stop();
}
