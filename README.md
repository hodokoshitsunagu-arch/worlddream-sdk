# WorldDream SDK — local alpha

Reusable auth, Room, LiveKit voice and DOM UI for independently owned applications. Each application owns its database, accounts, session cookies, provider credentials and backend. Node 22+, ESM, PostgreSQL. No account sharing or analytics SDK.

## Repository layout and example

The SDK source and package manifest live at the repository root. The independently installed reference application lives in [`examples/independent-app`](examples/independent-app), with its own lockfile and reviewed alpha.5 tarball. It owns its backend, accounts and database; nesting it here shares only source distribution.

```sh
npm ci --ignore-scripts
cd examples/independent-app
npm ci --ignore-scripts
```

See the example README for database provisioning, provider configuration and startup. Its SDK dependency is the committed tarball, not a source link. Updating SDK source does not automatically update that artifact.

## Public entrypoints

- `@worlddream/sdk/auth`: browser session client, platform evidence bridge and login picker.
- `@worlddream/sdk/room`: RoomClient; URL, storage and reauthentication are configurable.
- `@worlddream/sdk/voice`: LiveKitVoiceProvider and Room-scoped VoiceSession.
- `@worlddream/sdk/ui`: RC06-derived speaker/listener presentation, RoomChrome and login picker.
- `@worlddream/sdk/server/auth`, `/server/room`, `/server/voice`: server verification, storage, transport and authorization. Never serve these modules to browsers.
- `@worlddream/sdk/ui/style.css`: opt-in scoped default styles. Existing hosts may retain their own RC06 layout.

## Consumer contract

Use `npm pack`, install the resulting tgz in the consumer, and configure browser import maps to public browser modules. Map `livekit-client` to the same-origin exact 2.22.3 distribution. No consumer build step is required. Do not source-link the development tree.

Run explicit account and Room migrations only for new independent databases. WorldDream integration injects its existing stores and host game/social hooks instead. Auth logout must share the Room control registry so application session invalidation terminates media authority. See auth and Room integration documents.

A UI component does not own backend authority. RoomChrome takes state and callbacks; RoomClient sends commands; the server rechecks identity, control revision and microphone role. VoiceSession belongs to the Room lifetime, not the game or UI render lifetime. Await close before replacing it. Audio playback and microphone capture remain user actions. Restricted containers use text and explicit browser handoff.

## Verification and release

See `docs/upgrading.md` for executable install, upgrade, rollback and uninstall steps, including lifecycle shutdown and migration boundaries.

Run Node test files in `test/` with local PostgreSQL available. Browser scripts use `PLAYWRIGHT_MODULE` and `CHROME_EXECUTABLE` overrides when needed. The independent example has a real installed-package consumer test. These controlled tests do not certify real SNS consent, Cloud audio, mobile devices or production capacity. See execution ledger for current gates. No registry release or production deployment has occurred.
