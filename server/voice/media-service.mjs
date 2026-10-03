import { createHmac } from 'node:crypto';
import {
  AccessToken, RoomServiceClient, TrackSource,
} from 'livekit-server-sdk';

export const LIVEKIT_CLIENT_VERSION = '2.22.3';
export const LIVEKIT_SERVER_VERSION = '2.19.0';
export const MEDIA_TOKEN_TTL_SECONDS = 60;

function domainError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function isProviderNotFound(error) {
  return error?.code === 'not_found' || error?.status === 404;
}

function usableServerUrl(value) {
  try {
    const url = new URL(String(value || ''));
    const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    if (url.protocol !== 'wss:' && !(local && url.protocol === 'ws:')) return null;
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function opaque(secret, purpose, value) {
  return createHmac('sha256', secret)
    .update(`${purpose}\0${value}`)
    .digest('base64url')
    .slice(0, 32);
}

export function createUnavailableMediaService(reason = 'not-configured') {
  return Object.freeze({
    available: false,
    provider: 'unavailable',
    reason,
    async issue() {
      throw domainError('MEDIA_UNAVAILABLE', 'room voice is not configured');
    },
    async revoke() { return { skipped: true, reason }; },
  });
}

export function createLiveKitMediaService({
  serverUrl,
  apiKey,
  apiSecret,
  tokenTtlSeconds = MEDIA_TOKEN_TTL_SECONDS,
  roomService: suppliedRoomService = null,
  clock = { now: () => Date.now() },
} = {}) {
  const normalizedUrl = usableServerUrl(serverUrl);
  if (!normalizedUrl || !apiKey || !apiSecret) {
    throw new TypeError('valid LiveKit URL, API key, and API secret are required');
  }
  const ttl = Math.max(15, Math.min(300, Number(tokenTtlSeconds) || MEDIA_TOKEN_TTL_SECONDS));
  const roomService = suppliedRoomService || new RoomServiceClient(
    normalizedUrl, apiKey, apiSecret, { requestTimeout: 5 },
  );

  function providerRoom(room) {
    if (!room?.id) throw new TypeError('Room identity is required for media authorization');
    return `wr_${opaque(apiSecret, 'room', room.id)}`;
  }

  function providerIdentity(room, member) {
    if (!member?.id) throw new TypeError('RoomMember identity is required for media authorization');
    return `wm_${opaque(apiSecret, 'member', `${room.id}:${member.id}:${member.mediaEpoch || 'initial'}`)}`;
  }

  return Object.freeze({
    available: true,
    provider: 'livekit',
    serverUrl: normalizedUrl,

    async issue({ room, member }) {
      const canPublish = member?.micRole === true;
      const token = new AccessToken(apiKey, apiSecret, {
        identity: providerIdentity(room, member),
        ttl,
      });
      token.addGrant({
        room: providerRoom(room),
        roomJoin: true,
        canSubscribe: true,
        canPublish,
        ...(canPublish ? { canPublishSources: [TrackSource.MICROPHONE] } : {}),
        canPublishData: false,
        canUpdateOwnMetadata: false,
      });
      return {
        provider: 'livekit',
        serverUrl: normalizedUrl,
        participantToken: await token.toJwt(),
        canPublish,
        expiresAt: clock.now() + ttl * 1_000,
      };
    },

    async revoke({ room, member }) {
      try {
        await roomService.removeParticipant(
          providerRoom(room),
          providerIdentity(room, member),
          { revokeTokenTs: BigInt(Math.floor(clock.now() / 1_000) + 1) },
        );
        return { revoked: true };
      } catch (error) {
        const wrapped = domainError(
          'MEDIA_REVOKE_FAILED',
          'media authority could not be revoked safely',
        );
        wrapped.providerNotFound = isProviderNotFound(error);
        wrapped.cause = error;
        throw wrapped;
      }
    },
  });
}

export function createMediaServiceFromEnv(env = process.env, options = {}) {
  const configured = [env.LIVEKIT_URL, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET]
    .filter(Boolean).length;
  if (!configured) return createUnavailableMediaService();
  if (configured !== 3) return createUnavailableMediaService('incomplete-configuration');
  try {
    return createLiveKitMediaService({
      serverUrl: env.LIVEKIT_URL,
      apiKey: env.LIVEKIT_API_KEY,
      apiSecret: env.LIVEKIT_API_SECRET,
      tokenTtlSeconds: env.LIVEKIT_TOKEN_TTL_SECONDS ?? env.MOMO_LIVEKIT_TOKEN_TTL_SECONDS,
      ...options,
    });
  } catch {
    return createUnavailableMediaService('invalid-configuration');
  }
}
