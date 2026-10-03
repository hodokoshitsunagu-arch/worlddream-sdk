# SDK execution ledger — 2026-10-03

## Repository publication follow-up

After engineering acceptance, the user explicitly authorized committing and pushing the SDK and independent example together to `hodokoshitsunagu-arch/worlddream-sdk`. The example is included under `examples/independent-app` with its own lockfile and unchanged reviewed alpha.5 tarball. The protected WorldDream checkout and RC06 integration candidate are outside this publication. Earlier no-commit/no-push statements below describe the implementation phase; registry publication and production deployment remain unauthorized.

## Boundaries and artifacts

Source RC06: `4bcc2f44`. Candidate: `codex/sdk-modularization` in the isolated Codex worktree. Independent SDK and example are local Git repositories without commits. No push, registry release, deployment, production migration, secret or callback change occurred.

The protected `codex/md07-acceptance` HEAD remains outside this task's writes. Its dirty tree has unrelated concurrent changes, so no claim is made that the whole dirty diff stayed byte-identical. Baseline used `git diff HEAD --binary`; all task writes are confined to SDK, example, isolated candidate and temporary evidence.

Alpha.1 was packaging smoke only. Alpha.2 added complete controlled consumers. Alpha.3 added upgrade documentation. Review then found a session-binding race and incomplete example WebView/lifecycle wiring; SDK02, SDK03 and SDK09 were reopened rather than treating earlier tests as complete proof. Alpha.4 fixes atomic session binding, while the example now verifies configured LINE/Discord loaders, evidence priority, proxy paths and repeated/interleaved entry isolation. Old alpha.1–3 must not be released or used for rollback.

Alpha.4 SHA256: `a9f7cfca78376464675a865cb73602a6048dedff61ca00f68b3de7d41cf7f8f9`. Both consumers install the tarball and lock integrity is independently checked. Alpha.5 is the frozen final candidate, with identical runtime/schema/types to alpha.4. SHA256: `397f2b58ad88e96f33ecdf80bfb43c89c9ce4cf93423a28bc0e158f6031b3df6`. Both consumers retain the artifact in their own vendor directory and use file:vendor package dependencies; coordinator final checks passed.

## Ticket evidence

- SDK01 / #123: two installed-package consumers render and destroy a real speaker component; root independently reran. Packaging only, not visual acceptance.
- SDK02 / #124: signed Telegram HTTP, browser picker/session refresh/logout, explicit identity conflict, independent store, and media termination. Reopened binding race is fixed by a session-validating account-locked transaction. Real PG tests verify revoke/expiry during provider wait, in-transaction expiry rollback, and reverse commit ordering.
- SDK03 / #125: legacy provider callbacks and actual example LINE/Discord embedded paths now pass. Reopened missing example wiring is resolved; controlled platform JS/upstream responses remain distinct from real consent.
- SDK04–05 / #126–127: Google/Kakao/Facebook/VK controlled signatures/claims, one-use callbacks, denial/retry and linking tests pass.
- SDK06 / #128: real PG/WS private creation/join/chat, application isolation, 32-member/8-mic limits and no persisted chat pass.
- SDK07 / #129: installed-package browser, real PG/WS and controlled LiveKit transport verify listen-first, explicit capture/playback, host mic changes, cutoff and resource cleanup. Text scaling explicitly checks computed 9→18px font and 12→24px line height; this is controlled browser evidence, not device accessibility approval.
- SDK08 / #130: actual example fragment removal, confirmation, source cutoff, replay rejection and continuation recovery pass.
- SDK09 / #131: alpha.4 consumer/handoff/platform tests and types/lock integrity independently rerun; upgrade/rollback/removal instructions exist. Reopened security/lifecycle findings are recorded above.
- SDK10 / #132: candidate is formally installed and wired. Host static, binding race, account/auth, recovery, control interop, game/media and RC06 browser checks pass at implementer level; coordinator independently verified final acceptance. The archived SDK tarball bypass found during review is blocked for plain, encoded, normalized and case variants; LiveKit public delivery remains available.
- SDK11 / #133: coordinator final verification passed: immutable artifact, durable consumer dependencies, matching lock integrity, documentation, static exclusion and protected HEAD. SDK01–SDK11 are complete.
- SDK12 / #134: real SNS, Cloud audio, iPhone/Android/WebViews/Bluetooth/background transitions, human visual and production gates remain open. Known #82 is not certified fixed.

## Reproduction

SDK: `npm test`; explicit browser scripts `test/auth-browser.cjs`, `test/room-media-browser.mjs`. Set PLAYWRIGHT_MODULE/CHROME_EXECUTABLE for the local browser installation. Example: `node test/consumer-flow.mjs`, `node test/platform-flow.mjs`, `node test/handoff-flow.mjs`. These use disposable PostgreSQL and clean up their processes. Strict NodeNext type smoke is in each project.

Candidate: `node dev/sdk-host-test.mjs`, `node dev/sdk-host-binding-test.mjs`, `node dev/account-store-test.mjs`, `node dev/auth-test.mjs`, `node dev/room-auth-recovery-test.mjs`, `node dev/room-control-interop-test.mjs`, `node dev/room-chrome-browser-test.mjs`, plus game/media browser checks. Two existing browser fixtures were corrected using causal evidence: navigation now waits for a new document instead of the prior ready flag; mic capacity setup grants only members without a role and waits for revision advancement. No product threshold was relaxed.
