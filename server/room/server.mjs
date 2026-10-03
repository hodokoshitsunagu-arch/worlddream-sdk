import { openRoomStore } from './room-store.mjs';
import { openRoomDirectory } from './room.mjs';
import { createRoomTransport } from './room-transport.mjs';

/** Mountable Node server adapter. Call migrations explicitly before creating it. */
export async function createRoomServer({ pool, accountStore, readSession, origin,
  path = '/room-ws', mediaService, controlConnections, directoryOptions = {},
  transportOptions = {}, allowLocalHttp = false }) {
  const base = new URL(origin);
  if (base.protocol !== 'https:' && !(allowLocalHttp && base.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) throw new Error('HTTPS origin required');
  if (typeof readSession !== 'function') throw new Error('server session verifier required');
  const store = await openRoomStore({ pool });
  const directory = await openRoomDirectory({ ...directoryOptions, store, accountStore,
    mediaService, controlConnections });
  const transport = createRoomTransport({ ...transportOptions, directory, sessionForRequest: readSession });
  return {
    directory,
    handleUpgrade(req, socket) {
      const url = new URL(req.url, base);
      if (url.pathname !== path) return false;
      // Exact origin prevents cross-application cookie-bearing websocket admission.
      if (req.headers.host !== base.host || req.headers.origin !== base.origin) {
        socket.destroy(); return true;
      }
      transport.handleUpgrade(req, socket);
      return true;
    },
    async close() { transport.close(); await directory.close(); },
  };
}
