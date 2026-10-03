# Independent SDK consumer

Install the SDK tgz with `npm install --ignore-scripts /path/to/package.tgz`. Set `DATABASE_URL`, `APP_ORIGIN`, `SESSION_COOKIE` and provider/LiveKit configuration for this application only. Run `SDK_MIGRATE=1 node server.mjs` once to provision a new application database; subsequent startup omits SDK_MIGRATE. The reference server binds loopback; deploy behind the configured same-origin HTTPS boundary.

`NODE_ENV=test SDK_TEST_FIXTURE=1` enables controlled Telegram evidence only on a loopback origin. Never enable this fixture on a deployed application.

Run `node test/consumer-flow.mjs` with `PLAYWRIGHT_MODULE`/`CHROME_EXECUTABLE` if not using a standard Playwright install. Requires local PostgreSQL binaries (see test helper). It creates a disposable database, signs in two browser contexts through the picker, checks session refresh, private room creation/join, live text and logout cleanup. This uses an installed tarball, not source links. 2026-10-03 PASS. It does not certify real SNS or Cloud audio.
