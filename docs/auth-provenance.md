# Auth extraction provenance

Sources read from the protected WorldDream checkout, never modified. SHA-256 pins working-copy bytes including uncommitted web-provider work. Extraction removes game records/legacy imports from the fresh-app store, injects pool and HTTP configuration, and preserves account control locking. WorldDream must inject its original store to retain existing data behavior.

| Source | SHA-256 |
|---|---|
| server/login-platform/index.mjs | `b45d20dd9b108c200f70af4b7c48f30ea8328389fa019f429306cc9bb75b5953` |
| server/login-platform/telegram.mjs | `5e0eb7e3dd3dff9ece5389ceaf7d2a42e629c10a3c242bc44cf360dde8210b4c` |
| server/login-platform/line.mjs | `954ba77477f96ece712ff850e32110cc7f898e96cb4a46b886931c7fe529bdec` |
| server/login-platform/discord.mjs | `bcc0390be553fdab0c934eaf12277371fde660b1e08a2ebbc5ab11043ff2f2e1` |
| server/login-platform/wechat.mjs | `01f408a4f4113b2d830c1e4e2dd1c21503c23b9dd93a4c3ef166f090fa6abf62` |
| server/login-platform/web-providers.mjs | `2cfa2daf9573608f740c63fb3261c32bda89d06dbbf734c042623fd382019d23` |
| server/web-login.mjs | `fd4715aa80c14bca5e6ccbe7a19b61b691c9f5caf48d797ae3e517938ba618ae` |
| server/account-store.mjs | `e835503bca9f8bfc4316e9d74fe29391ebaa5aef86335f793be9f165f2d66f58` |
| server/control-connections.mjs | `ef89369a9507bb5e67a52efb704a5fccf24c2591de41687943c8261616c34836` |
| server/migrations/001_accounts.sql | `40ccf5c096afe0b56e46c1d2e0164a6e86acd0ccc6b8cbb541463aac7421e112` |
