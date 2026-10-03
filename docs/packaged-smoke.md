# Packaged browser smoke

Install the same `npm pack` tarball into the example and a second empty consumer using `npm install --ignore-scripts <tarball>`. Run `node test/packaged-browser.cjs` from the SDK directory. Set `SDK_EXAMPLE`, `SDK_SECOND_CONSUMER`, `PLAYWRIGHT_MODULE` and `CHROME_EXECUTABLE` for your environment; the default Playwright install/browser can also be used.

2026-10-03: both consumers PASS real Chrome render, public status label, and destroy; no page errors. This validates packaging only, not complete RC06 visual acceptance.
