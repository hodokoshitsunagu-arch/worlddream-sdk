# Changelog

All notable changes to `@worlddream/sdk` are documented in this file.

## [0.1.0-alpha.5] - 2026-10-03

### Added
- Modular Auth, Room, LiveKit voice, DOM UI, and PostgreSQL migration exports (`./auth`, `./room`, `./voice`, `./ui`, `./ui/style.css`, `./server/auth`, `./server/room`, `./server/voice`).
- Independent reference consumer application under `examples/independent-app` with its own lockfile and PostgreSQL consumer-flow verification suite.
- GitHub Actions CI (`npm test` across Node 22/24) and tag-driven GitHub Release tarball publishing (`.github/workflows/ci-release.yml`) with SHA256 checksums.

### Downstream Consumption
Downstream consumers (`1in8b_cn` / `lifeswap`, `MiniWorld`, and `examples/independent-app`) should fetch versioned release tarballs and verify `.sha256` checksums from GitHub Releases rather than copying untracked local archives:

```sh
gh release download v0.1.0-alpha.5 -R hodokoshitsunagu-arch/worlddream-sdk -D vendor
(cd vendor && shasum -a 256 -c worlddream-sdk-0.1.0-alpha.5.tgz.sha256)
```
