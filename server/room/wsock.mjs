// 手書きWebSocket / a dependency-free WebSocket server in one file. The
// account layer now has a PostgreSQL driver; this protocol boundary does not.
//
// RFC 6455, the parts a game lobby needs: the Upgrade handshake, masked client
// frames, text messages (fragmented or not), ping/pong, close. Binary frames
// are answered with a close — every message in this protocol is JSON text.
// Payloads use the 7-bit, 16-bit and 64-bit length forms; outgoing frames are
// unmasked as the RFC requires of servers.

import { createHash } from 'node:crypto';

const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MSG = 512 * 1024; // a snapshot is ~50 KB; anything near this is abuse

/** encode one unmasked server->client frame */
export function encodeFrame(data, opcode = 0x1) {
  const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const n = payload.length;
  let head;
  if (n < 126) {
    head = Buffer.from([0x80 | opcode, n]);
  } else if (n < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(n, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, payload]);
}

/**
 * Wrap an upgraded socket. Callbacks: onMessage(str), onClose().
 * Returned handle: send(str), close(), plus `alive` for reaping.
 */
export function wrapSocket(socket, { onMessage, onClose }) {
  let buf = Buffer.alloc(0);
  let fragments = null; // accumulating a fragmented text message
  let closed = false;
  let delivery = Promise.resolve();

  function deliver(message) {
    delivery = delivery.then(() => {
      if (!closed) return onMessage(message);
    }).catch(finish);
  }

  const handle = {
    alive: true,
    lastSeen: Date.now(),
    ping() {
      if (closed) return;
      try { socket.write(encodeFrame(Buffer.alloc(0), 0x9)); } catch (e) { finish(); }
    },
    send(str) {
      if (closed) return;
      try {
        socket.write(encodeFrame(str));
      } catch (e) {
        finish();
      }
    },
    close() {
      if (closed) return;
      try { socket.write(encodeFrame(Buffer.alloc(0), 0x8)); } catch (e) { /* going down anyway */ }
      finish();
    },
  };

  function finish() {
    if (closed) return;
    closed = true;
    handle.alive = false;
    try { socket.destroy(); } catch (e) { /* already gone */ }
    onClose();
  }

  socket.on('data', (chunk) => {
    handle.lastSeen = Date.now();
    buf = Buffer.concat([buf, chunk]);
    // frames can arrive glued together or split anywhere; loop until starved
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MSG)) return finish();
        len = Number(big);
        off = 10;
      }
      if (len > MAX_MSG) return finish();
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        payload = Buffer.from(payload); // unmask a copy, not the shared buffer
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(need);

      switch (opcode) {
        case 0x1: // text
          if (fin) deliver(payload.toString('utf8'));
          else fragments = [payload];
          break;
        case 0x0: // continuation
          if (!fragments) return finish();
          fragments.push(payload);
          if (fin) {
            const whole = Buffer.concat(fragments);
            fragments = null;
            if (whole.length > MAX_MSG) return finish();
            deliver(whole.toString('utf8'));
          }
          break;
        case 0x8: // close
          return finish();
        case 0x9: // ping -> pong
          try { socket.write(encodeFrame(payload, 0xa)); } catch (e) { return finish(); }
          break;
        case 0xa: // pong: noted, nothing to do
          break;
        default: // binary or reserved: not in this protocol
          return finish();
      }
    }
  });
  socket.on('error', finish);
  socket.on('close', finish);
  return handle;
}

/** the Upgrade handshake; returns false if the request is not a websocket */
export function upgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || !/websocket/i.test(req.headers.upgrade || '')) return false;
  const accept = createHash('sha1').update(key + MAGIC).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  return true;
}
