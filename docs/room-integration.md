# Room and media integration

Each application owns its PostgreSQL database, account store, cookie and backend. Run `migrateAccounts(pool)` then `migrateRoomStore(pool)` explicitly in a controlled migration step. Opening stores or importing modules does not migrate a database.

`createRoomServer({pool, accountStore, readSession, origin, mediaService, controlConnections})` returns `handleUpgrade(req,socket)`, `directory`, and `close()`. Route unhandled upgrades to the host. The default endpoint is `/room-ws`; the mount requires the exact configured Origin and Host. HTTPS is required except explicitly enabled localhost development.

Use `createAuthHttp(...).readSession` or a server-side verified host identity adapter. An adapter must resolve a persistent local session belonging to the same account/control store, with a session ID and expiry. Client-supplied account IDs are never evidence. Room rechecks persisted control ownership and revision under the account lock, including takeover and session expiry. Wire auth `onSessionRevoked` to `controlConnections.revokeSession(session.sessionId)` so logout removes active media as well as invalidating the session.

The default protocol requires login, and the SDK Room directory rejects public rooms. A WorldDream host may explicitly supply `allowPublicRooms` and a `projectLobby` function plus existing game/social/invitation hooks; these optional host integrations do not ship a public lobby or game implementation. Set transport `requireAuthentication:false` only to preserve an existing host's guest policy. Limits remain 32 members, 8 mic roles, 25 active rooms and 800 active members. Chat is live-only and is absent from persistent room/member snapshots.

Media issuance retains the durable issued-authority ledger before returning the token. Demotion, leave, expiry, handoff and takeover retain per-member media locks and cutoff barriers. Pending revocation denies new media authority; restart recovers outstanding authority fail-closed. Provider failure leaves text available. Real LiveKit Cloud, SNS consent, device backgrounding and the known WorldDream #82 speaking/highlight crash require separate device acceptance.

`RoomClient` accepts `url`, an injected `WebSocket`, `storage`, `storagePrefix`, and `reauthenticateUrl`. Use application-specific storage prefixes when applications share a web origin. Existing Room protocol v1, recovery credentials, one-time handoff/continuation and game projection hooks remain compatible.

Tests include real temporary PostgreSQL room persistence and capacity, transactional control races, issued-ledger restart/cutoff races over the public WebSocket protocol, LiveKit token verification, client reconnect/handoff and HTTP logout-to-media revocation. These are controlled engineering checks, not production/device acceptance.
