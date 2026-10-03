import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {startTemporaryPostgres} from './postgres-helper.mjs';
import {createExample} from '../server.mjs';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const reserve=createServer();await new Promise(r=>reserve.listen(0,'127.0.0.1',r));const port=reserve.address().port;await new Promise(r=>reserve.close(r));
const origin=`http://127.0.0.1:${port}`;
const pg=await startTemporaryPostgres('sdk-platform-consumer');let app,browser;
const response=data=>new Response(JSON.stringify(data));
try {
  app=await createExample({port,env:{DATABASE_URL:pg.connectionString,SDK_MIGRATE:'1',SDK_ENABLED_AUTH:'line,discord',LINE_CHANNEL_ID:'line-app',LINE_CHANNEL_SECRET:'test',LIFF_ID:'liff-app',DISCORD_CLIENT_ID:'discord-app',DISCORD_CLIENT_SECRET:'test',DISCORD_BOT_TOKEN:'test'},
    providerFetch:async url=>{
      if(String(url).includes('oauth2/v2.1/verify'))return response({sub:'line-user',name:'LINE User',iss:'https://access.line.me',aud:'line-app',exp:Date.now()/1000+60});
      if(String(url).endsWith('/oauth2/token'))return response({access_token:'test-provider-token'});
      if(String(url).endsWith('/users/@me'))return response({id:'discord-user',username:'Discord User'});
      if(String(url).includes('/activity-instances/'))return response({application_id:'discord-app',instance_id:'instance',users:['discord-user']});
      throw new Error('Unexpected provider endpoint');
    }});
  await new Promise(r=>app.server.listen(port,'127.0.0.1',r));
  browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE,headless:true});
  for(const id of ['line','discord']) {
    const context=await browser.newContext();const page=await context.newPage();page.setDefaultTimeout(12000);
    const errors=[],requests=[],sockets=[];page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>requests.push(r.url()));page.on('websocket',socket=>sockets.push(socket.url()));
    await page.addInitScript(()=>{const Native=window.WebSocket;const live=new Set();window.WebSocket=class extends Native{constructor(...args){super(...args);live.add(this);this.addEventListener('close',()=>live.delete(this));}};window.testActiveSockets=()=>live.size;});
    await page.route('https://static.line-scdn.net/**',route=>route.fulfill({contentType:'text/javascript',body:"window.liff={init:async({liffId})=>{if(liffId!=='liff-app')throw Error('wrong LIFF config')},isLoggedIn:()=>true,getIDToken:()=>'test-line-id-token'}"}));
    await page.route('**/vendor/discord-sdk.mjs',route=>route.fulfill({contentType:'text/javascript',body:"export class DiscordSDK{constructor(id){if(id!=='discord-app')throw Error('wrong Discord config');this.instanceId='instance';this.commands={authorize:async()=>({code:'test-code'})};}async ready(){}}"}));
    await page.goto(origin+(id==='line'?'/?liff.state=test':'/?frame_id=frame&platform=desktop'));
    await page.getByRole('button',{name:id,exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#status').textContent.startsWith('Signed in:'));
    assert(requests.some(url=>url===`${origin}${id==='discord'?'/.proxy':''}/auth/${id}/login`));
    assert(!requests.some(url=>url.includes(`/auth/${id}/start`)),'embedded login must prefer evidence over OAuth navigation');
    await page.evaluate(()=>{const form=document.querySelector('#entry');form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
    await page.waitForFunction(()=>document.querySelector('#code').value.length===4);
    assert.equal(await page.locator('.wd-room-chrome').count(),1);
    assert.equal(await page.evaluate(()=>window.testActiveSockets()),1,'double enter keeps one live socket');
    await page.evaluate(()=>{
      document.querySelector('#entry').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
      document.querySelector('#join').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
    });
    await page.waitForFunction(()=>window.testActiveSockets()===1 && document.querySelector('#status').textContent==='connected');
    assert.equal(await page.locator('.wd-room-chrome').count(),1,'interleaved create/join keeps one UI owner');
    assert(sockets.every(url=>new URL(url).pathname===(id==='discord'?'/.proxy/room-ws':'/room-ws')));
    assert.equal(await page.getByRole('button',{name:'Open voice in browser',exact:true}).count(),1,'embedded voice remains downgraded');
    await page.getByRole('button',{name:'Sign out',exact:true}).click();await page.waitForFunction(()=>window.testActiveSockets()===0);
    assert.equal(await page.locator('.wd-room-chrome').count(),0);assert.deepEqual(errors,[]);
    console.log(`PASS example ${id}: configured loader, embedded evidence login, proxy routing, double-entry isolation, text fallback, logout cleanup`);
    await context.close();
  }
} finally {await browser?.close();await app?.close();await pg.stop();}
