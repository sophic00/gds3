# gds3

`gds3` is a self-hosted, S3-compatible object storage gateway that runs on Cloudflare Workers and Cloudflare D1 while storing immutable object data in Google Drive.

## Features

The gateway includes these core capabilities:

- **Path-style S3 API:** Supports bucket management, single-part and multipart uploads, byte-range reads, zero-copy `CopyObject`, `DeleteObjects`, `ListObjectsV2`, `ListObjects`, AWS Signature v4 headers, and presigned URLs.
- **Streaming transfers:** Streams object uploads and downloads through `ReadableStream` without buffering whole files in Worker memory.
- **Built-in Web UI:** Serves a monochrome browser interface at `/_ui` with session authentication, 64 MiB chunked multipart uploads, inline photo and audio previews, presigned URL sharing, and object inspection.
- **Scheduled maintenance:** Runs Cloudflare Cron triggers every 15 minutes for deferred blob garbage collection and daily at `03:00` UTC for gzipped D1 catalog backups, random integrity scrubs, and untracked Drive orphan sweeps.

## Quick start

Run these commands to install dependencies and execute the local Workers runtime test suite:

```bash
npm install
npm test
```

## Documentation

Read the guides below to deploy, operate, or understand `gds3`:

- [deploy.md](docs/deploy.md) for provisioning D1, setting Worker secrets, and deploying to Cloudflare.
- [operations.md](docs/operations.md) for local development with the mock Drive server, S3 client settings, and backup recovery.
- [configuration.md](docs/configuration.md) for `wrangler.jsonc`, environment variables, and NPM scripts.
- [DESIGN.md](DESIGN.md) for the index of architecture, data model, S3 API, Drive maintenance, and Web UI documentation.

## License

Licensed under the MIT License. See [LICENSE](LICENSE).
