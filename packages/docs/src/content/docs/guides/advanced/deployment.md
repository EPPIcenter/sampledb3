---
title: Deployment
description: Deploy SampleDB with Docker, docker-compose, or fly.io
---

SampleDB can be deployed using Docker or fly.io. Backups are **external** to the application—you run them on your own schedule (cron, systemd timer, etc.).

**Where to run production:** For most labs, **Docker Compose on a dedicated host** with a bind-mounted database path is the simplest way to get reliable file access for backups. **fly.io** works for a single machine + volume; backups often run from another machine piping `fly ssh console` into restic. See [Backup and restore](/docs/guides/advanced/backup-and-restore/) for comparison, restore runbook, and restore drills.

## Docker

### Build and run

The repo `docker-compose.yml` pins a published image on `ghcr.io` (see the `image:` lines for the current tag). Run `docker compose pull` before starting, or `docker compose up` will fetch the image. If the org’s GHCR package is private, `docker login ghcr.io` first with a token that includes `read:packages`.

**Bleeding edge (pre-release):** Every push to the default branch **rebuilds and moves** a single `nightly` tag in GHCR—there is no long-lived per-commit name for `main` builds, so the registry does not keep a full history of nightlies (old digests become **untagged** and are pruned in the background on a schedule). For **stable** production deploys, use a **versioned** image from a GitHub release (semver tags, `latest`, and release `sha-*` are all retained). Set `image:` to e.g. `ghcr.io/<org>/<repo>:nightly` to always pull the current `main` build, or a semver tag to pin a release.

To build the image from source instead, add a `docker-compose.override.yml` (or a separate compose file) that sets `build: .` and removes the `image:` for the `sampledb3` service, then run the same commands below.

Optional: copy `.env.example` from the repo root to `.env` and adjust variables; `docker compose` reads `.env` automatically.

```bash
cp .env.example .env   # optional
docker compose pull
docker compose up -d
```

The app listens on port 3000. The SQLite database is stored in `HOST_DATA_DIR` (default `./data`) on the host.

The API serves the frontend and uses SPA fallback: reloading or opening subpages (e.g. `/locations/123`) directly returns `index.html` so React Router can handle client-side routing. The user guide documentation is served at `/docs`.

### Deployment configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `HOST_DATA_DIR` | `./data` | Host path for the database. Bind-mounted at `/data`. Set to e.g. `/var/lib/sampledb` to store elsewhere. |
| `PORT` | `3000` | Host port to expose. Use when 3000 is already in use. |
| `DATABASE_PATH` | `/data/sampledb.sqlite` | Path to SQLite inside the container. Must match the mount path. |
| `ALLOWED_ORIGINS` | `http://localhost:3000` | **Required in production.** Comma-separated CORS origins (e.g. `https://your-domain.com`). If unset, CORS rejects all cross-origin requests. |
| `PUBLIC_ORIGIN` | `http://localhost:<PORT>` (dev); unset in prod | **Required in production to enable Connected apps.** The public origin where users and MCP clients reach SampleDB (scheme + host + optional port, no path, e.g. `https://sampledb.example.com`). Used for OAuth metadata documents, `WWW-Authenticate` headers, and transfer links; SampleDB never reads the origin from request headers. In production, the Connected apps setting cannot be turned on until `PUBLIC_ORIGIN` is set. |
| `INSTANCE_NAME` | `SampleDB` | Optional display name for this SampleDB instance returned to connected MCP clients (for example by `whoami`), useful when distinguishing production and staging instances. |
| `TRANSFER_STAGING_DIR` | `<dirname(DATABASE_PATH)>/transfers` (e.g. `/data/transfers`) | Directory on disk where short-lived Connected apps transfer files (export downloads and uploads) are staged. Files are never stored inside SQLite and are deleted automatically when they expire. |
| `TRANSFER_MAX_UPLOAD_BYTES` | `10485760` (10 MiB) | Maximum size in bytes of a single file uploaded to a Connected apps transfer link (Export filter files and bulk import CSVs). Larger uploads are refused with HTTP `413`. |
| `TRUST_PROXY` | `true` (compose, fly.toml); `false` otherwise | Rate limiting (login, registration, imports) keys on the last `X-Forwarded-For` hop, which your reverse proxy appends. Set to `false` only if clients reach SampleDB directly; then the socket address is used and forwarded headers are ignored. |
| `ERROR_LOG_ENABLED` | `true` | Enable error logging to the database. Set to `false` or `0` to disable. If disabled, a startup warning is logged. |
| `ERROR_LOG_LEVEL` | `error` | Minimum level: `info`, `warning`, `error`. |
| `ERROR_LOG_RETENTION_DAYS` | — | Days to retain error logs before cleanup. |
| `ACTIVITY_AUTH_RETENTION_DAYS` | `365` | Days to retain routine sign-in **Activity events** (sign-in, failed sign-in, sign-out, and user switch) before background pruning deletes them. Data, settings, user-admin, and **Connected app** events are kept indefinitely. |
| `OPENAPI_ENABLED` | `false` (in prod) | Set to `true` to expose OpenAPI docs at `/api/docs` in production. |
| `APP_BUILD_ID` | Git commit SHA (in official images) | Identifies a deployment for the **web** bundle and the API. CI sets this to the Git commit SHA when publishing images; `dev` is only the Dockerfile ARG default for local image builds, and the app falls back to `local-dev` when the variable is unset. The SPA compares this value to `GET /api/app-version` to show a **refresh** banner if the user’s tab is behind the server. Override in compose if you build the image with a custom tag. |

The database lives at `$HOST_DATA_DIR/sampledb.sqlite` on the host, so your backup script can read it directly when run from cron or systemd.

**After deploys:** the browser UI is notified when a new build is on the server via `GET /api/app-version` (and `X-App-Build-Id`). Long‑lived tabs re-check on a timer and when the tab is focused, so users are prompted to refresh instead of running an old client against a new API. Local development uses a default `local-dev` id so the banner does not appear during `vite` dev.

**Upgrades and schema migrations:** when a new image starts on a database with an older schema, it first copies the database next to it (for example `$HOST_DATA_DIR/sampledb.sqlite.pre-v11-20261101T143005123Z.bak`), then migrates. If the copy can't be written, the app stops without migrating. Copies are not deleted automatically; see [Copy before schema migrations](/docs/guides/advanced/backup-and-restore/#copy-before-schema-migrations) for when to remove them.

For existing databases created before the error-logging feature, the `error_logs` table is created automatically on startup when missing. No manual migration is needed.

### Reverse proxy and Connected apps

Connected apps are off by default on fresh and upgraded installs. To enable them in production, set `PUBLIC_ORIGIN` to the external origin of your instance, with scheme, host, and optional port and no path, query string, or credentials, for example `https://sampledb.example.com`. Then sign in as an administrator, open **Application Settings → Security Settings → Connected Apps**, turn on **Enable Connected Apps**, and click **Save Changes**. SampleDB publishes OAuth 2.1 discovery metadata and transfer links using `PUBLIC_ORIGIN` and never trusts `Host` or `X-Forwarded-*` headers for it. For privacy considerations and the user workflow, see [Application Settings](/docs/guides/advanced/settings/) and [Use SampleDB from Claude Code](/docs/guides/features/claude-code/).

Your reverse proxy must forward these paths to the SampleDB container without intercepting or rewriting them:

- `/.well-known/oauth-protected-resource`
- `/.well-known/oauth-protected-resource/api/mcp`
- `/.well-known/oauth-authorization-server`
- `/api/mcp`
- `/api/transfers/*` (short-lived single-file export download and upload transfer links)
- `/api/oauth/*` (client registration, approval API, and token exchange)
- `/oauth/authorize` (the browser approval page)

A catch-all reverse proxy, such as Caddy's `reverse_proxy 127.0.0.1:3000`, forwards all of these automatically. If your proxy has a dedicated `/.well-known/` rule, for example to serve ACME HTTP-01 challenges, scope that rule to `/.well-known/acme-challenge/` so the OAuth well-known paths still reach SampleDB.

### Transfer staging directory

When **Connected Apps** is enabled, bulk files (exported CSV, XLSX, and JSON files, and uploaded filter and import files) are written to a staging directory on disk beside the SQLite database rather than stored in the database:

- **Default location.** `<database directory>/transfers`, for example `/data/transfers` inside the container, `$HOST_DATA_DIR/transfers` on the host with Docker Compose, or `/data/transfers` on a fly.io volume. Override with `TRANSFER_STAGING_DIR` to place transient files on a separate mount or tmpfs.
- **Retention and cleanup.** Export download links expire after **10 minutes** and upload links for export filter files and bulk import CSVs expire after **30 minutes**. Uploading again to an active upload link replaces the staged file. A successful bulk import deletes its staged file immediately. Expired files are deleted automatically on a 5-minute background timer, at server startup including any orphaned files left after an unclean stop, and immediately if an expired link or reference is used.
- **Upload size limit.** Single uploaded files are capped by `TRANSFER_MAX_UPLOAD_BYTES`, which defaults to **10 MiB** (`10485760` bytes). Uploads larger than this limit are refused with HTTP `413`. If you raise `TRANSFER_MAX_UPLOAD_BYTES` for larger lab files, also ensure your reverse proxy allows request bodies at least that large, for example `client_max_body_size` in nginx.
- **Permissions and backups.** The SampleDB process must be able to create and write to the staging directory, which is created automatically on first transfer. Because `ops/backup/backup-db-restic.sh` backs up only `sampledb.sqlite`, staged transfer files are excluded automatically. If you back up the entire `$HOST_DATA_DIR` directory, exclude `transfers/`.

### What SampleDB logs

SampleDB writes structured JSON logs to stdout (or pretty output on an interactive terminal), persists operational failures in the `error_logs` table (reviewed on the **Error Logs** page), and records who-did-what **Activity events** in `activity_events`.

- **Admin Error Logs page.** Focused on operational failures for debugging. For Connected apps, unexpected MCP tool failures are recorded at level `error` with the tool name, user ID, connection ID, and request ID (matching the reference ID returned to the client).
- **Activity events.** Data changes are visible to all signed-in users, while security, system/shared settings, and **Connected app** events—including sign-ins, grouped failed sign-ins, user and session management, approved/denied/disconnected connections, reused rotated refresh tokens (which automatically revoke the connection), and refused **Transfer links** (oversized, expired, invalid/consumed token, or wrong user)—are recorded as admin-only **Activity events** and never cross `/api/mcp`. Routine sign-in events are pruned automatically after `ACTIVITY_AUTH_RETENTION_DAYS` (default `365` days); all other events are kept indefinitely.
- **Stdout operational logs.** Every HTTP request logs its method, path (with transfer tokens redacted), status, duration, request ID, `userId` when authenticated, and `connectedAppId` when authenticated as a Connected app. MCP tool calls emit one `info` line per call with tool name, outcome, duration, user ID, connection ID, request ID, and numeric result counts. OAuth client registrations (redirect `host:port` only), authorization allow/deny decisions, token issuance/refresh, connection revocations, `connected_apps` setting changes, transfer issuance/upload/download events, and background prune counts are logged at `info`; reused refresh tokens and refused transfers are also emitted at `warn`.
- **Never logged or stored.** Tool inputs and arguments, result contents (Subject name lists, barcode lists, row data), passwords and password hashes, session cookies, access and refresh tokens, authorization codes, PKCE verifiers and challenges, OAuth `state` values, transfer tokens and URLs, and uploaded or exported file contents are never written to stdout, `error_logs`, or `activity_events`. Activity events also never store IP addresses or user agents.

### Seeding a demo database (Docker)

To populate the database with demo data before starting the app, run the seed script as a one-off command in the app image (there is no separate seed service in `docker-compose.yml`):

```bash
docker compose run --rm sampledb3 bun /app/packages/api/dist/lib/demo-seed.js
docker compose up -d
```

The seed writes to the main DB file (`/data/sampledb.sqlite`). Admin login: `admin` / `DemoAdmin1!`

See [Generating a Demo Database](/docs/guides/getting-started/demo-database/) for details.

## fly.io

See `fly.toml` in the repo root for a reference configuration. To deploy:

1. Run `fly launch --no-deploy` to create the app
2. Create a volume: `fly volumes create sampledb_data -r <region>`
3. Update `ALLOWED_ORIGINS` in `fly.toml` to your app URL, for example `https://<app-name>.fly.dev`. If you plan to turn on Connected apps, also set `PUBLIC_ORIGIN` to the same app URL in `[env]`.
4. Deploy: `fly deploy`

### fly.io secrets

**App secrets:** None required. All configuration is in `[env]` in `fly.toml`.

### Seeding a demo database (fly.io)

After deploying, run the seed script on the app machine:

```bash
fly ssh console -C "bun /app/packages/api/dist/lib/demo-seed.js"
```

The app must be running. Refresh the browser to see the demo data. See [Generating a Demo Database](/docs/guides/getting-started/demo-database/) for details.

**Backup secrets:** Backup runs externally (your machine, GitHub Actions, etc.). Set these in that environment, not as fly.io secrets:

| Secret | When to set | Where |
|--------|-------------|-------|
| `RESTIC_PASSWORD` | Always (restic encryption) | GitHub Actions secrets, or `backup.env` on your backup host |
| `RESTIC_REPOSITORY` | Always (backup destination) | Same as above |
| `AWS_ACCESS_KEY_ID` | When using S3/S3-compatible | Same as above |
| `AWS_SECRET_ACCESS_KEY` | When using S3/S3-compatible | Same as above |
| `AWS_DEFAULT_REGION` | When using S3/S3-compatible | Same as above |

## One-time data fixes

A **data fix** is a SQL file that changes your own data once, such as clearing placeholder values or merging two records your lab decided are the same. It is not a schema migration: migrations ship with SampleDB and run on every install at startup, while a data fix belongs to one install and runs only when an operator runs it by hand.

**Data fix files are site-specific.** A fix names rows by the ids they have in the database it was written for and carries out that lab's decisions. The files in the repository's `ops/data-fixes/` directory are the EPPIcenter lab's fixes for its own database. Don't run them on yours. Each starts with a check that aborts on any other database; treat that check as a backstop, not as a reason to try. Write your own fix for your own data.

The runner, `packages/api/src/scripts/data-fix.ts`:

- refuses a database that is not at the schema version of the SampleDB build you run it from. Start that version of SampleDB on the database once so it migrates, then stop it.
- copies the database next to its file first, named `<file>.pre-data-fix-<fix name>-<UTC timestamp>.bak`.
- runs the whole file in one transaction, so a statement that fails, or a guard in the file that aborts, leaves the database unchanged.
- records the fix's name, time and checksum in a `data_fix_log` table. Running it again does nothing and says when it ran. Running a changed file under the same name is refused.
- with `--dry-run`, runs the fix in a transaction that is rolled back, prints the rows each statement would change, and writes no copy.

The fix's name is its file name without `.sql`, so give each fix a dated, descriptive name such as `2026-11-01-clear-placeholder-dates.sql`. Separate statements with `--> statement-breakpoint`, as migrations do. A `--` comment line just above a statement labels it in the output.

Stop SampleDB, take a restic backup, then dry-run and run the fix with the same image the app runs. With Docker Compose, mount the directory holding the fix:

```bash
docker compose stop sampledb3
docker compose run --rm -v /path/to/fixes:/fixes:ro sampledb3 \
  bun /app/packages/api/dist/scripts/data-fix.js /fixes/2026-11-01-clear-placeholder-dates.sql --dry-run
docker compose run --rm -v /path/to/fixes:/fixes:ro sampledb3 \
  bun /app/packages/api/dist/scripts/data-fix.js /fixes/2026-11-01-clear-placeholder-dates.sql
docker compose up -d
```

The runner uses `DATABASE_PATH`, which the Compose service sets; pass `--db=<path>` to use another file. From a source checkout, run `bun run data-fix <absolute path to fix.sql> --db=<path> [--dry-run]` in `packages/api`.

Afterwards, open the [integrity report](/docs/guides/advanced/data-integrity/) (**Admin → Data Integrity**) to check the result. Keep the `.bak` copy until you've checked the app and the next restic backup has run, as for [the copy before schema migrations](/docs/guides/advanced/backup-and-restore/#copy-before-schema-migrations).

---

## Backup

Backup is **fully external** to the app. Versioned automation lives under **`ops/backup/`** (the repo root `scripts/` folder is gitignored for local scripts).

Full runbook, systemd/cron examples, and quarterly restore drills: [Backup and restore](/docs/guides/advanced/backup-and-restore/).

### Backup script

The repo includes `ops/backup/backup-db-restic.sh`. It runs SQLite’s online `.backup` into a **temporary file** under `$TMPDIR`, then streams that file into `restic backup --stdin` so restores always see `sampledb.sqlite`. Ensure `$TMPDIR` has free space ≥ database size during the run.

**Requirements:** `restic`, `sqlite3` (3.34+), and env vars: `DATABASE_PATH`, `RESTIC_REPOSITORY`, `RESTIC_PASSWORD`. Set `RESTIC_COPY_REPOSITORY` to `restic copy` snapshots to a second repo after backup.

### How to access the SQLite file

**docker-compose** (default bind mount `./data` or `$HOST_DATA_DIR`):

```bash
export DATABASE_PATH=${HOST_DATA_DIR:-./data}/sampledb.sqlite
set -a && source ops/backup/backup.env && set +a   # copy from backup.env.example first
./ops/backup/backup-db-restic.sh
```

**docker-compose with named volume** (if you changed docker-compose to use a named volume instead):

```bash
docker exec sampledb3 sh -c 'f=$(mktemp) && sqlite3 /data/sampledb.sqlite ".backup $f" && cat "$f" && rm -f "$f"' | \
  restic backup --stdin --stdin-filename sampledb.sqlite --tag sampledb ...
```

**fly.io:**

```bash
fly ssh console -C 'f=$(mktemp) && sqlite3 /data/sampledb.sqlite ".backup $f" && cat "$f" && rm -f "$f"' | \
  restic backup --stdin --stdin-filename sampledb.sqlite --tag sampledb ...
```

### Backup storage (RESTIC_REPOSITORY)

- **Local:** `RESTIC_REPOSITORY=local:/backup/sampledb`
- **AWS S3:** `RESTIC_REPOSITORY=s3:s3.amazonaws.com/my-bucket/sampledb` + `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION`
- **S3-compatible (MinIO, Spaces, B2):** `RESTIC_REPOSITORY=s3:https://host:port/bucket/sampledb` + AWS-style env vars

See `ops/backup/backup.env.example` for a template.

### Restore

See [Backup and restore — Restore runbook](/docs/guides/advanced/backup-and-restore/#restore-runbook). Short form:

```bash
restic restore latest --tag sampledb --target /tmp/restore
# restored file: /tmp/restore/sampledb.sqlite
```

Stop the app, replace the database file, then restart.

### Retention

Set `RUN_RESTIC_FORGET=1` in `backup.env` to run forget after each successful backup, or on a separate schedule:

```bash
restic forget --tag sampledb --keep-daily 14 --keep-weekly 12 --keep-monthly 60 --prune
```
