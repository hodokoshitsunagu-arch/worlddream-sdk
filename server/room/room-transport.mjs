import { randomUUID } from 'node:crypto';
import { upgrade, wrapSocket } from './wsock.mjs';

export const ROOM_MEDIA_COMMAND_LIMIT = 12;
export const ROOM_MEDIA_COMMAND_WINDOW_MS = 10_000;
export const ROOM_SPEAKING_COMMAND_LIMIT = 8;

function requestOriginMatchesHost(req) {
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function errorEvent(error, requestId = null) {
  const publicCodes = new Set([
    'ACCOUNT_STORAGE_REQUIRED', 'ACTIVE_MEMBER_LIMIT', 'ACTIVE_ROOM_LIMIT',
    'AUTH_REQUIRED', 'CHAT_EMPTY', 'CHAT_RATE_LIMIT',
    'COMMAND_UNKNOWN', 'CONNECTION_CLOSED', 'CONNECTION_REPLACED', 'CONTROL_REVOKED', 'DUPLICATE_MEMBER',
    'HOST_REQUIRED', 'MEMBER_NOT_FOUND', 'MESSAGE_INVALID', 'MIC_STAGE_FULL',
    'HANDOFF_CONFIRM_REQUIRED', 'HANDOFF_EXPIRED', 'HANDOFF_IN_PROGRESS', 'HANDOFF_INVALID',
    'HANDOFF_UNAVAILABLE', 'MEDIA_REVOKE_FAILED', 'MEDIA_REVOKE_PENDING', 'MEDIA_STATE_INVALID',
    'MEDIA_UNAVAILABLE', 'MEDIA_RATE_LIMIT', 'MIC_ROLE_REQUIRED',
    'MEMBER_CREDENTIAL_CONFLICT', 'NAME_REQUIRED', 'NOT_JOINED',
    'ROOM_CODE_INVALID', 'ROOM_CODE_UNAVAILABLE',
    'ROOM_ENTRY_REQUIRED', 'ROOM_EXPIRED', 'ROOM_FULL', 'ROOM_NOT_FOUND',
    'ROOM_SERVICE_UNAVAILABLE', 'TAKEOVER_REQUIRED', 'VISIBILITY_INVALID',
    'DESTINATION_CHANGED', 'DESTINATION_NOT_AVAILABLE', 'PARTY_LEADER_REQUIRED',
    'PARTY_REQUIRED',
    'INVITE_CHANGED', 'INVITE_EXPIRED', 'INVITE_INVALID', 'INVITE_USED',
    'GAME_ACTION_DUPLICATE', 'GAME_ACTION_EXPIRED', 'GAME_ACTION_FORBIDDEN',
    'GAME_ACTION_INVALID', 'GAME_ALREADY_SELECTED', 'GAME_ALREADY_STARTED',
    'GAME_FULL', 'GAME_NOT_FOUND', 'GAME_NOT_STARTABLE', 'GAME_OPERATION_ID_REQUIRED',
    'GAME_PARTICIPANT_REQUIRED', 'GAME_PLAYER_COUNT', 'GAME_RESULT_COMMIT_FAILED',
    'GAME_ROOM_MISMATCH', 'GAME_SAVE_INCOMPATIBLE', 'GAME_SAVE_INVALID',
    'GAME_SERVICE_UNAVAILABLE', 'GAME_SESSION_MISMATCH', 'GAME_STATE_INVALID',
    'GAME_UNKNOWN', 'GAME_VOTE_ACTIVE', 'GAME_VOTE_ALREADY_CAST',
    'GAME_VOTE_FORBIDDEN', 'GAME_VOTE_INACTIVE', 'GAME_VOTE_NO_ELECTORATE',
  ]);
  const code = publicCodes.has(error?.code) ? error.code : 'ROOM_SERVICE_UNAVAILABLE';
  return {
    type: 'room.error',
    requestId,
    code,
    message: code === 'ROOM_SERVICE_UNAVAILABLE'
      ? 'room service is unavailable' : error.message,
    ...(code === error?.code && error?.details && Object.keys(error.details).length
      ? { details: error.details } : {}),
  };
}

export function createRoomTransport({
  directory, sessionForRequest, socialDirectory = null, gameSessions = null,
  platformInvites = null, recordLifecycle = null, requireAuthentication = true,
}) {
  if (!directory || !sessionForRequest) throw new Error('room transport dependencies are required');
  const sockets = new Set();
  const heartbeat = setInterval(() => {
    for (const connection of sockets) {
      if (Date.now() - connection.socket.lastSeen > 60_000) connection.socket.close();
      else connection.socket.ping();
    }
  }, 20_000);
  heartbeat.unref();

  return {
    handleUpgrade(req, rawSocket) {
      if (!requestOriginMatchesHost(req) || !upgrade(req, rawSocket)) {
        rawSocket.destroy();
        return false;
      }
      let established = false;
      let establishing = false;
      let sessionPromise = null;
      let mediaCommandTimes = [];
      let speakingCommandTimes = [];
      let speakingCleanupAvailable = false;
      const connection = {
        id: randomUUID(),
        socket: null,
        send(event) {
          if (connection.socket?.alive) connection.socket.send(JSON.stringify(event));
        },
        close() {
          connection.socket?.close();
        },
        isActive() {
          return connection.socket?.alive === true;
        },
      };
      const socket = wrapSocket(rawSocket, {
        async onMessage(raw) {
          let message;
          try {
            message = JSON.parse(raw);
          } catch {
            connection.send(errorEvent({ code: 'MESSAGE_INVALID', message: 'message must be JSON' }));
            return;
          }
          if (!message || typeof message !== 'object' || Array.isArray(message)) {
            connection.send(errorEvent({ code: 'MESSAGE_INVALID', message: 'message must be an object' }));
            return;
          }
          const requestId = String(message.requestId || '').slice(0, 80) || null;
          if (!established) {
            if (establishing) return;
            if (![
              'room.create', 'room.join', 'room.handoff.join', 'room.handoff.resume',
              'party.destination.follow', 'room.invite.accept',
            ].includes(message.type)) {
              connection.send(errorEvent({
                code: 'ROOM_ENTRY_REQUIRED', message: 'create or join a room first',
              }, requestId));
              return;
            }
            establishing = true;
            try {
              const isHandoff = ['room.handoff.join', 'room.handoff.resume'].includes(message.type);
              if (!isHandoff) sessionPromise ||= sessionForRequest(req);
              const session = isHandoff ? null : await sessionPromise;
              if (!isHandoff && requireAuthentication && !session?.accountId) {
                throw Object.assign(new Error('sign in before entering a room'), { code: 'AUTH_REQUIRED' });
              }
              if (!socket.alive) return;
              let result;
              if (isHandoff) {
                result = message.type === 'room.handoff.resume'
                  ? await directory.resumeHandoff({
                    connection,
                    token: message.handoffResumeToken,
                    attemptId: message.handoffAttemptId,
                  })
                  : await directory.joinHandoff({
                    connection,
                    token: message.handoffToken,
                    attemptId: message.handoffAttemptId,
                    takeover: message.takeover === true,
                  });
              } else if (message.type === 'room.create') {
                result = await directory.create({
                  connection,
                  session,
                  name: message.name,
                  visibility: message.visibility,
                  takeover: message.takeover === true,
                });
              } else if (message.type === 'room.join') {
                result = await directory.join({
                  connection,
                  session,
                  code: message.code,
                  name: message.name,
                  resumeToken: message.resumeToken,
                  takeover: message.takeover === true,
                  requireAuth: message.requireAuth === true,
                });
              } else if (message.type === 'party.destination.follow') {
                if (!socialDirectory) throw Object.assign(
                  new Error('social service is unavailable'), { code: 'ROOM_SERVICE_UNAVAILABLE' },
                );
                result = await directory.followPartyDestinationFromSession({
                  connection,
                  session,
                  destinationId: message.destinationId,
                  takeover: message.takeover === true,
                }, {
                  resolve: (accountId, destinationId, client = null) =>
                    socialDirectory.resolveDestination(accountId, destinationId, client),
                  accept: (accountId, destinationId, code, client) =>
                    socialDirectory.acceptDestination(accountId, destinationId, code, client),
                });
              } else {
                if (!platformInvites) throw Object.assign(
                  new Error('invitation service is unavailable'), { code: 'ROOM_SERVICE_UNAVAILABLE' },
                );
                result = await directory.acceptPlatformInviteFromSession({
                  connection,
                  session,
                  token: message.token,
                  takeover: message.takeover === true,
                }, {
                  resolve: (accountId, token, client = null) =>
                    platformInvites.resolve(accountId, token, client),
                  accept: (accountId, token, code, client) =>
                    platformInvites.accept(accountId, token, code, client),
                });
              }
              if (!socket.alive) {
                await directory.disconnect(connection.id);
                return;
              }
              established = true;
              connection.send({
                type: 'room.ready',
                requestId,
                protocolVersion: result.snapshot.protocolVersion,
                limits: result.snapshot.limits,
                code: result.snapshot.room.code,
                resumeToken: result.resumeToken,
                duplicate: result.duplicate === true,
                handoffResumeToken: result.handoffResumeToken,
                handoffResumeExpiresAt: result.handoffResumeExpiresAt,
              });
              if (gameSessions) {
                connection.send({ type: 'game.catalog', games: gameSessions.listGames('web') });
              }
              const lifecycleEvent = message.type === 'room.create'
                ? 'create' : (isHandoff ? null : 'join');
              if (lifecycleEvent && (lifecycleEvent === 'create' || result.duplicate !== true)) {
                void recordLifecycle?.(lifecycleEvent, {
                  channel: session?.provider === 'wechat' ? 'wechat-h5' : (session?.provider || 'web'),
                });
              }
            } catch (error) {
              if (errorEvent(error, requestId).code === 'ROOM_SERVICE_UNAVAILABLE') {
                console.error('[room-entry]', error?.code || error?.message || 'unavailable');
              }
              connection.send(errorEvent(error, requestId));
              if (error.code !== 'TAKEOVER_REQUIRED') connection.close();
            } finally {
              establishing = false;
            }
            return;
          }

          try {
            if (typeof message.type === 'string' && message.type.startsWith('game.')) {
              if (!gameSessions) throw Object.assign(new Error('game service is unavailable'), {
                code: 'GAME_SERVICE_UNAVAILABLE',
              });
              const result = await directory.runGameCommand(connection.id,
                (context) => gameSessions.handle(context, message));
              connection.send({
                type: 'game.command.ok', requestId, command: message.type,
                ...(result && typeof result === 'object' ? { result } : {}),
              });
              return;
            }
            let skipSpeakingReport = false;
            if (['room.media.authorize', 'room.media.state', 'room.media.speaking']
              .includes(message.type)) {
              const now = Date.now();
              mediaCommandTimes = mediaCommandTimes.filter(
                (at) => now - at < ROOM_MEDIA_COMMAND_WINDOW_MS,
              );
              speakingCommandTimes = speakingCommandTimes.filter(
                (at) => now - at < ROOM_MEDIA_COMMAND_WINDOW_MS,
              );
              if (message.type === 'room.media.speaking'
                  && typeof message.speaking !== 'boolean') {
                throw Object.assign(new Error('speaking must be boolean'), {
                  code: 'MESSAGE_INVALID',
                });
              }
              skipSpeakingReport = message.type === 'room.media.speaking'
                && message.speaking === false && !speakingCleanupAvailable;
              const isSpeakingCleanup = message.type === 'room.media.speaking'
                && message.speaking === false && speakingCleanupAvailable;
              const mustReserveSpeakingCleanup = speakingCleanupAvailable
                || (message.type === 'room.media.speaking' && message.speaking === true);
              const effectiveLimit = ROOM_MEDIA_COMMAND_LIMIT
                - (mustReserveSpeakingCleanup && !isSpeakingCleanup ? 1 : 0);
              if (!skipSpeakingReport && mediaCommandTimes.length >= effectiveLimit) {
                throw Object.assign(new Error('room media command rate exceeded'), {
                  code: 'MEDIA_RATE_LIMIT',
                  details: {
                    limit: ROOM_MEDIA_COMMAND_LIMIT,
                    windowMs: ROOM_MEDIA_COMMAND_WINDOW_MS,
                  },
                });
              }
              const speakingLimit = ROOM_SPEAKING_COMMAND_LIMIT
                - (message.type === 'room.media.speaking' && message.speaking === true ? 1 : 0);
              if (!skipSpeakingReport && message.type === 'room.media.speaking'
                  && speakingCommandTimes.length >= speakingLimit) {
                throw Object.assign(new Error('room speaking report rate exceeded'), {
                  code: 'MEDIA_RATE_LIMIT',
                  details: {
                    limit: ROOM_SPEAKING_COMMAND_LIMIT,
                    windowMs: ROOM_MEDIA_COMMAND_WINDOW_MS,
                  },
                });
              }
              if (!skipSpeakingReport) mediaCommandTimes.push(now);
              if (!skipSpeakingReport && message.type === 'room.media.speaking') {
                speakingCommandTimes.push(now);
              }
            }
            switch (message.type) {
              case 'room.chat.send':
                await directory.sendChat(connection.id, message.text);
                break;
              case 'room.visibility.set':
                await directory.setVisibility(connection.id, message.visibility);
                break;
              case 'room.mic-role.set':
                await directory.setMicRole(connection.id, message.memberId, message.enabled);
                break;
              case 'room.media.authorize':
                connection.send({
                  ...await directory.authorizeMedia(connection.id), requestId,
                });
                break;
              case 'room.media.state':
                await directory.reportMediaState(connection.id, message.state);
                break;
              case 'room.media.speaking':
                if (skipSpeakingReport) break;
                await directory.reportSpeaking(connection.id, message.speaking === true);
                speakingCleanupAvailable = message.speaking === true;
                break;
              case 'room.handoff.issue':
                connection.send({
                  ...await directory.issueHandoff(connection.id), requestId,
                });
                break;
              case 'room.snapshot.get':
                connection.send(directory.snapshot(connection.id));
                break;
              case 'party.destination.invite': {
                if (!socialDirectory) throw Object.assign(
                  new Error('social service is unavailable'), { code: 'ROOM_SERVICE_UNAVAILABLE' },
                );
                const destination = await directory.createPartyDestination(
                  connection.id,
                  ({ accountId, room }, client) => socialDirectory.createDestination(
                    accountId, room, client,
                  ),
                );
                connection.send({ type: 'party.destination.created', destination });
                break;
              }
              case 'party.destination.follow':
                if (!socialDirectory) throw Object.assign(
                  new Error('social service is unavailable'), { code: 'ROOM_SERVICE_UNAVAILABLE' },
                );
                await directory.followPartyDestination(connection.id, message.destinationId, {
                  resolve: (accountId, destinationId, client = null) =>
                    socialDirectory.resolveDestination(accountId, destinationId, client),
                  accept: (accountId, destinationId, code, client) =>
                    socialDirectory.acceptDestination(accountId, destinationId, code, client),
                });
                break;
              case 'room.invite.create': {
                if (!platformInvites) throw Object.assign(
                  new Error('invitation service is unavailable'), { code: 'ROOM_SERVICE_UNAVAILABLE' },
                );
                const invite = await directory.createPlatformInvite(
                  connection.id,
                  (details, client) => platformInvites.create(details, client),
                );
                connection.send({ type: 'room.invite.created', requestId, invite });
                break;
              }
              case 'room.invite.accept':
                if (!platformInvites) throw Object.assign(
                  new Error('invitation service is unavailable'), { code: 'ROOM_SERVICE_UNAVAILABLE' },
                );
                await directory.acceptPlatformInvite(connection.id, message.token, {
                  resolve: (accountId, token, client = null) =>
                    platformInvites.resolve(accountId, token, client),
                  accept: (accountId, token, code, client) =>
                    platformInvites.accept(accountId, token, code, client),
                });
                break;
              case 'room.leave':
                connection.send(await directory.leave(connection.id));
                connection.close();
                break;
              case 'room.ping':
                connection.send({ type: 'room.pong', requestId });
                break;
              default:
                throw Object.assign(new Error('unknown room command'), { code: 'COMMAND_UNKNOWN' });
            }
          } catch (error) {
            if (errorEvent(error, requestId).code === 'ROOM_SERVICE_UNAVAILABLE') {
              console.error('[room-command]', error?.code || error?.message || 'unavailable');
            }
            connection.send(errorEvent(error, requestId));
          }
        },
        onClose() {
          sockets.delete(connection);
          void directory.disconnect(connection.id).catch((error) => {
            console.error('[room-disconnect]', error.message);
          });
        },
      });
      connection.socket = socket;
      sockets.add(connection);
      return true;
    },

    close() {
      clearInterval(heartbeat);
      for (const connection of sockets) connection.close();
      sockets.clear();
    },
  };
}
