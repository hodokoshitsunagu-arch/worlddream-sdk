import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { startTemporaryPostgres } from './postgres-helper.mjs';
import { createExample } from '../server.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const reserve = createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const pg = await startTemporaryPostgres('sdk-handoff-consumer');
let app, browser;
try {
  app = await createExample({ env: { DATABASE_URL: pg.connectionString, SDK_MIGRATE: '1', NODE_ENV: 'test', SDK_TEST_FIXTURE: '1' }, port });
  await new Promise(resolve => app.server.listen(port, '127.0.0.1', resolve));
  browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE, headless: true });
  const sourceContext = await browser.newContext();
  const targetContext = await browser.newContext();
  const source = await sourceContext.newPage(); const target = await targetContext.newPage();
  const errors = []; const sourceEvents = []; const targetEvents = [];
  for (const [page, events] of [[source, sourceEvents], [target, targetEvents]]) {
    page.setDefaultTimeout(12000); page.on('pageerror', e => errors.push(e.message));
    page.on('websocket', socket => {
      socket.on('framereceived', frame => { try { const message = JSON.parse(frame.payload); events.push({ direction: 'receive', type: message.type, code: message.code }); } catch {} });
      socket.on('framesent', frame => { try { const message = JSON.parse(frame.payload); events.push({ direction: 'send', type: message.type }); } catch {} });
    });
  }
  // Controlled Telegram container SDK invokes the actual app handoff button path.
  // The one-use URL stays in this test closure, never a window property or log.
  let handoffUrl;
  await source.exposeBinding('testOpenExternal', (_source, url) => { handoffUrl = url; });
  await source.addInitScript(() => { window.Telegram = { WebApp: { ready() {}, expand() {}, openLink(url) { window.testOpenExternal(url); } } }; });
  // Fault injection owns sockets in a closure; it cannot inspect/export credentials.
  await target.addInitScript(() => {
    const sockets = new Set(); const Native = window.WebSocket;
    window.WebSocket = class extends Native { constructor(...args) { super(...args); sockets.add(this); this.addEventListener('close', () => sockets.delete(this)); } };
    window.testDisconnectRoomTransport = () => { for (const socket of sockets) socket.close(); };
  });
  await source.goto(`${origin}/?tgWebAppStartParam=controlled`);
  await source.evaluate(() => sessionStorage.setItem('fixtureName', 'Handoff Alice'));
  await source.getByRole('button', { name: 'telegram', exact: true }).click();
  await source.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Signed in:'));
  await source.getByRole('button', { name: 'Create private room' }).click();
  await source.waitForFunction(() => document.querySelector('#code').value.length === 4);
  const code = await source.locator('#code').inputValue();
  await source.getByRole('button', { name: 'Open voice in browser', exact: true }).click();
  await new Promise((resolve, reject) => { const deadline = Date.now() + 10000; const poll = () => handoffUrl ? resolve() : Date.now() > deadline ? reject(new Error('handoff URL not issued')) : setTimeout(poll, 25); poll(); });
  assert(new URL(handoffUrl).hash.startsWith('#handoff='));
  await target.goto(handoffUrl);
  await target.getByRole('button', { name: 'Confirm browser takeover', exact: true }).waitFor();
  assert.equal(new URL(target.url()).hash, '', 'remove token fragment before confirmation');
  assert.equal((await targetContext.cookies()).some(cookie => cookie.name === 'sdk_example_session'), false, 'target starts without account cookie');
  assert(!targetEvents.some(event => event.type === 'room.handoff.join'), 'no automatic takeover before confirmation');
  await target.getByRole('button', { name: 'Confirm browser takeover', exact: true }).click();
  await target.waitForFunction(expected => document.querySelector('#code').value === expected && document.querySelector('#status').textContent === 'connected', code);
  await source.waitForFunction(() => ['closed', 'revoked'].includes(document.querySelector('#status').textContent));
  assert(sourceEvents.some(event => event.type === 'room.control.revoked'), 'source loses room control');
  assert(targetEvents.some(event => event.type === 'room.handoff.join' && event.direction === 'send'));
  await target.locator('.room-chat-text').fill('handoff-text'); await target.locator('.room-chat-send').click();
  await target.waitForFunction(() => document.querySelector('.room-messages').textContent.includes('handoff-text'));
  // A new browser attempt cannot consume the original single-use handoff again.
  const replay = await targetContext.newPage();
  const replayRejected = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('handoff replay not rejected')), 10000);
    replay.on('websocket', socket => socket.on('framereceived', frame => {
      try { const message = JSON.parse(frame.payload); if (message.type === 'room.error') { clearTimeout(timeout); resolve(message.code); } } catch {}
    }));
  });
  await replay.goto(handoffUrl);
  await replay.getByRole('button', { name: 'Confirm browser takeover', exact: true }).click();
  assert.equal(await replayRejected, 'HANDOFF_INVALID');
  assert.equal(await replay.locator('.room-speaker').count(), 0, 'replay acquires no member view');
  await replay.close();
  const readyBefore = targetEvents.filter(event => event.type === 'room.ready').length;
  await target.evaluate(() => window.testDisconnectRoomTransport());
  await target.waitForFunction(() => document.querySelector('#status').textContent === 'connected');
  await new Promise((resolve, reject) => { const deadline = Date.now() + 10000; const poll = () => targetEvents.filter(event => event.type === 'room.ready').length > readyBefore ? resolve() : Date.now() > deadline ? reject(new Error('continuation did not recover')) : setTimeout(poll, 25); poll(); });
  assert(targetEvents.some(event => event.type === 'room.handoff.resume' && event.direction === 'send'), 'reconnect uses continuation, not original token');
  await target.locator('.room-chat-text').fill('after-continuation'); await target.locator('.room-chat-send').click();
  await target.waitForFunction(() => document.querySelector('.room-messages').textContent.includes('after-continuation'));
  assert.deepEqual(errors, []);
  console.log('PASS packaged handoff: container UI issue, fragment scrub, explicit takeover without cookie, source revocation, replay rejection, continuation reconnect, text after media-unavailable');
} finally {
  await browser?.close(); await app?.close(); pg.stop();
}
