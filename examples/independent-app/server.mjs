import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, extname, sep } from 'node:path';
import { Pool } from 'pg';
import { createAuthFlow, createAuthHttp, createControlConnections, openAccountStore, migrateAccounts,
  createConfiguredProviders, createTelegramProvider } from '@worlddream/sdk/server/auth';
import { createRoomServer, migrateRoomStore } from '@worlddream/sdk/server/room';
import { createMediaServiceFromEnv } from '@worlddream/sdk/server/voice';

const root = fileURLToPath(new URL('.', import.meta.url));
export async function createExample({ env = process.env, port = Number(env.PORT || 8791), providerFetch = globalThis.fetch } = {}) {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const origin = env.APP_ORIGIN || `http://127.0.0.1:${port}`;
  const local = ['localhost', '127.0.0.1'].includes(new URL(origin).hostname);
  const pool = new Pool({ connectionString: env.DATABASE_URL });
  // Provisioning is explicit; ordinary startup never changes schema.
  if (env.SDK_MIGRATE === '1') { await migrateAccounts(pool); await migrateRoomStore(pool); }
  const store = await openAccountStore({ pool });
  const providers = createConfiguredProviders({ env, fetchImpl:providerFetch });
  const fixture = env.NODE_ENV === 'test' && env.SDK_TEST_FIXTURE === '1' && local;
  if (env.SDK_TEST_FIXTURE === '1' && !fixture) throw new Error('Fixture requires NODE_ENV=test and loopback');
  if (fixture) providers.set('telegram', createTelegramProvider({ enabled: () => true, allowDevEvidence: true }));
  const controlConnections = createControlConnections();
  const flow = createAuthFlow({ store, providers });
  const auth = createAuthHttp({ flow, providers, origin, cookieName: env.SESSION_COOKIE || 'sdk_example_session',
    allowLocalHttp: local, onSessionRevoked: session => controlConnections.revokeSession(session.sessionId) });
  const room = await createRoomServer({ pool, accountStore: store, readSession: auth.readSession, origin,
    allowLocalHttp: local, controlConnections, mediaService: createMediaServiceFromEnv(env) });
  const server = http.createServer(async (req, res) => {
    try {
      if(req.url.startsWith('/.proxy/')) req.url=req.url.slice('/.proxy'.length);
      if (await auth.handle(req, res)) return;
      const url = new URL(req.url, origin);
      if (url.pathname === '/example-config') {
        res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ fixture, telegramBotUsername: env.TELEGRAM_BOT_USERNAME || '',liffId:env.LIFF_ID||'',discordClientId:env.DISCORD_CLIENT_ID||'' })); return;
      }
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/') pathname = '/app.html';
      // Serve only public example files and SDK browser distribution; never server modules.
      if (!['/app.html','/app.js','/index.html'].includes(pathname)
          && !/^\/node_modules\/@worlddream\/sdk\/(auth|room|voice|ui)\/.+\.(js|css)$/.test(pathname)
          && pathname !== '/node_modules/livekit-client/dist/livekit-client.esm.mjs') {
        if(pathname === '/vendor/discord-sdk.mjs') {
          res.setHeader('content-type','text/javascript');res.end(await readFile(resolve(root,'vendor/discord-sdk.mjs')));return;
        }
        res.writeHead(404); res.end(); return;
      }
      const filename = resolve(root, `.${pathname}`);
      if (!filename.startsWith(root.endsWith(sep) ? root : root + sep)) throw new Error('Invalid path');
      const body = await readFile(filename);
      res.setHeader('content-type', ({ '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css' })[extname(filename)]);
      res.end(body);
    } catch { res.writeHead(500, { 'content-type':'application/json' }); res.end('{"error":"REQUEST_FAILED"}'); }
  });
  server.on('upgrade', (req, socket) => { if(req.url.startsWith('/.proxy/')) req.url=req.url.slice('/.proxy'.length); if (!room.handleUpgrade(req, socket)) socket.destroy(); });
  return { server, room, async close() { await room.close(); await new Promise(r => server.close(r)); await pool.end(); } };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await createExample();
  app.server.listen(Number(process.env.PORT || 8791), '127.0.0.1', () => console.log('SDK example ready'));
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal, async () => { await app.close(); process.exit(0); });
}
