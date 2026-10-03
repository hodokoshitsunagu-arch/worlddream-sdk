# Install, upgrade, rollback and remove

Keep candidate tarballs in the consuming repository's `vendor/` directory and commit them only when separately authorized. These commands are run in the consumer, after copying the reviewed artifact into `vendor/`:

```sh
npm install --save-exact --ignore-scripts ./vendor/worlddream-sdk-0.1.0-alpha.5.tgz
npm ls @worlddream/sdk
node -e "console.log(require('./node_modules/@worlddream/sdk/package.json').version)"
```

Review both package.json and package-lock.json. Verify the tarball SHA256 against delivery evidence, then run the consumer's `test/consumer-flow.mjs` and `test/handoff-flow.mjs` with its configured Playwright environment. A package update never runs database migration automatically. For a new database, run the reference server once with `SDK_MIGRATE=1`; never run fresh-schema provisioning against WorldDream's existing database. Future schema-changing versions require their own reviewed migration and rollback plan.

Before upgrading, retain the old tarball and lockfile. Stop new room admission, let application-owned active sessions finish or explicitly notify users, await every VoiceSession.close(), close RoomClient and destroy UI. Stop the backend and wait for its Room directory close/cutoff drain before restarting with the new version. Pending issued media authority remains in the database and must be recovered fail-closed by the next process.

Rollback to the previous reviewed code package (alpha.4 and alpha.5 have identical runtime code and schema):

```sh
npm install --save-exact --ignore-scripts ./vendor/worlddream-sdk-0.1.0-alpha.4.tgz
npm ls @worlddream/sdk
```

Restart and rerun the same consumer checks. Do not erase database data or revocation rows to recover from a failed upgrade. Code rollback is not proof that a later schema migration can be reversed.

To remove the SDK, first complete the same UI/media/backend shutdown sequence, remove its import map and application mounting code, then run:

```sh
npm uninstall @worlddream/sdk
```

Do not drop account or Room tables as part of package removal. Data retention/export/deletion is application-owned and requires its own decision. Removing package files does not itself revoke already issued provider authority.

Alpha.1–alpha.3 are superseded development snapshots and must not be used as rollback targets: alpha.4 fixes a revoked/expired-session identity-binding race. The WorldDream host adapter also needs the matching atomic binding method; do not roll it back independently.
