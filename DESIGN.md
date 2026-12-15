# gds3 design documentation

`gds3` is a self-hosted, S3-compatible object storage gateway on Cloudflare Workers that stores metadata in Cloudflare D1 and immutable binary blobs in Google Drive.

The design documentation is split by topic under `docs/`:

| Document | Focus | Mode |
| :--- | :--- | :--- |
| [architecture.md](docs/architecture.md) | System components, design guarantees, Cloudflare Free plan limits, and repository layout | Explanation |
| [data-model.md](docs/data-model.md) | D1 SQLite tables, prefix queries, grace windows, locking, and Drive folder layout | Reference |
| [s3-api.md](docs/s3-api.md) | AWS SigV4 verification, `aws-chunked` streaming, S3 endpoints, and unsupported features | Reference |
| [drive-and-maintenance.md](docs/drive-and-maintenance.md) | Google OAuth tokens, Drive client retries, scheduled GC, backups, scrub, and recovery CLI | Reference |
| [web-ui.md](docs/web-ui.md) | `/_ui` routing, CSP headers, session cookies, CSRF protection, uploader, and JSON API | Reference |
| [configuration.md](docs/configuration.md) | `wrangler.jsonc`, Worker secrets and vars, NPM scripts, and test configuration | Reference |
| [deploy.md](docs/deploy.md) | Provisioning D1, Google OAuth setup, setting Worker secrets, and deploying | How-to |
| [operations.md](docs/operations.md) | Local dev setup, test execution, S3 client settings, and backup restore | How-to |
