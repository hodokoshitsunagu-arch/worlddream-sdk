# WorldDream RC06 formal Room adapter

This is the SDK10 integration contract, not a claim that the RC06 worktree has been changed. Target only `codex/rc06-room-chrome-acceptance` in its isolated worktree. `codex/md07-acceptance`, its existing UI/code and dirty working tree remain untouched.

## Server composition

Replace RC06 Room runtime imports with `openRoomDirectory`, `createRoomTransport`, `createRoomHandoffService`, and `ROOM_MIC_LIMIT` from `@worlddream/sdk/server/room`; import media service factories from `@worlddream/sdk/server/voice`. Keep WorldDream's existing AccountStore, RoomStore, GameStore, migrations, requestSession, shared controlConnections and lobby projection at the host boundary. Do not open a second SDK RoomStore or run SDK migrations against the existing database.

The existing RoomDirectory construction receives its original store, accountStore, controlConnections, mediaService, handoffService and grace period. Add `allowPublicRooms:true` and `projectLobby` from the host's lobby module. This deliberately preserves WorldDream's existing public lobby while the generic SDK remains private-room-only by default.

Keep the original GameSessionHost callbacks: roster calls directory.gameRoster, send calls directory.sendGameEvent, and sync calls directory.syncGameSession. Keep directory.setGamePresenceListener forwarding to gameSessionHost.presence before gameSessionHost.restore. Preserve currentGameSessionId and active-game empty-room expiry guards; no SDK UI owns game lifecycle.

Construct SDK transport with the existing requestSession, socialDirectory, gameSessionHost, platformInviteStore and recordMetric callback. Explicitly set `requireAuthentication:false` to retain the host's existing guest-admission policy; room creation remains account-only and public-room guest rejection stays in the directory. Existing WS path routing and HTTP endpoints stay host-owned. Party destination following must keep authorization, source-room release and target admission under the existing shared transaction and account control lock.

Keep 32 Room members, 8 microphone roles, 25 active Rooms and 800 active RoomMembers. Reuse one controlConnections registry for both legacy and Room control. Logout must invalidate the persistent session and await registry revokeSession, preserving media cutoff barriers. Keep source LiveKit configuration, existing unavailable-provider text fallback, issued authority ledger and restart recovery. Do not change production secrets or callbacks.

## Browser composition

Resolve the packaged browser entries through the host's same-origin static loader/import map. Replace the RC06 RoomClient and VoiceSession constructors with the SDK equivalents, preserving their protocol v1 callbacks and the existing `worlddream.room.resume.` storage namespace so users can recover prior rooms. There is one VoiceSession per active Room scope and one owner responsible for awaiting close before replacement.

Keep the existing game client host, canvas/game attachment, social controls, invitations, fullscreen/orientation and host navigation. Feed SDK Room chrome the same normalized room snapshot and current voice state. Preserve RC06 theme/layout via its SDK component configuration; callback actions delegate to the one RoomClient and VoiceSession. SDK UI neither starts an extra media session nor imports gameplay assets. Browser handoff and reauthentication routes remain host-specific callbacks.

## Verification gate before replacing imports

Run the SDK's stored Room, account-control, media race and packaged-browser tests. On the actual RC06 consumer additionally verify legacy/Room control interop, same-Room game switch without media reconnect, restored GameSession presence, active-game empty-room retention, Party destination transaction failures, platform invite acceptance, public lobby projection, guest joins and one-time browser handoff. Compare RC06 mobile/desktop speaker/listener visuals and explicit playback/microphone controls.

Use a packaged artifact installation, never a source-relative shortcut. Record the source SHA and installed package hash. Do not mark SDK10 accepted merely because the independent consumer or SDK tests pass. Real SNS consent, LiveKit Cloud, device backgrounds/foregrounds, Android/WebViews and known #82 remain separately reported external gates. No production migration, deployment, branch merge or commit is implied.
