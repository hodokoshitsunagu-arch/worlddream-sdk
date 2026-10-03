import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startTemporaryPostgres } from './postgres-helper.mjs';
import { createExample } from '../server.mjs';
const require=createRequire(import.meta.url);const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const pg=await startTemporaryPostgres('sdk-consumer');let app,browser;
try {
app=await createExample({env:{DATABASE_URL:pg.connectionString,SDK_MIGRATE:'1',NODE_ENV:'test',SDK_TEST_FIXTURE:'1'},port:8793});await new Promise(r=>app.server.listen(8793,'127.0.0.1',r));
browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE,headless:true});
console.log('server ready');const pageErrors=[];const a=await browser.newContext(),b=await browser.newContext();const pa=await a.newPage(),pb=await b.newPage();
for(const [page,name]of [[pa,'Alice'],[pb,'Bob']]) {page.setDefaultTimeout(10000);page.on('pageerror',e=>pageErrors.push(e.message));await page.goto('http://127.0.0.1:8793');await page.evaluate(n=>sessionStorage.setItem('fixtureName',n),name);await page.getByRole('button',{name:'telegram',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#status').textContent.startsWith('Signed in:'));}
const conflict=await pa.evaluate(async()=>{const r=await fetch('/auth/telegram/link',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({kind:'dev',name:'Bob'})});return {status:r.status,body:await r.json()};});assert.equal(conflict.status,400);assert.equal(conflict.body.error,'IDENTITY_CONFLICT');console.log('both logged in; conflicting binding rejected');await pa.reload();await pa.waitForFunction(()=>document.querySelector('#status').textContent.includes('Alice'));await pa.getByRole('button',{name:'Create private room'}).click();await pa.waitForFunction(()=>document.querySelector('#code').value.length===4);console.log('created');const code=await pa.locator('#code').inputValue();await pb.locator('#code').fill(code);await pb.getByRole('button',{name:'Join',exact:true}).click();await pb.waitForSelector('.room-speaker');
console.log('joined');await pa.locator('.room-chat-text').fill('hello SDK');await pa.locator('.room-chat-send').click();await pb.waitForFunction(()=>document.querySelector('.room-messages').textContent.includes('hello SDK'));
await pa.getByRole('button',{name:'Sign out',exact:true}).click();await pa.waitForFunction(()=>document.querySelector('#status').textContent.includes('Sign in'));assert.equal(await pa.locator('.wd-room-chrome').count(),0);
assert.deepEqual(pageErrors,[]);console.log('PASS packaged consumer: picker login, cookie refresh, private create/join, realtime chat, logout destroy');
} finally {await browser?.close();await app?.close();await pg.stop();}
