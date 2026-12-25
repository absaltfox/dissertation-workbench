# Migrating from Turso Cloud to Self-Hosted `sqld` on Fly.io

This runbook moves the production database off Turso Cloud onto a private, self-hosted
[`libsql-server` (`sqld`)](https://github.com/tursodatabase/libsql) Fly Machine in the
same region (`sjc`) as `dissertation-workbench`.

## Why this works with zero app-code changes

- Both the Node app (`@libsql/client` in `src/db.js`) and Python workers (`libsql_client`
  in `scripts/build-concepts.py` and `scripts/build-topics.py`) speak the same Hrana HTTP
  protocol to `sqld` using `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
- `fly.db.toml.example` defines **no public service or IP**: only machines inside your Fly
  organization can reach the database over Fly's WireGuard 6PN network at
  `http://dissertation-workbench-db.internal:8080`.
- **Cost:** a `shared-cpu-1x` 512 MB Fly Machine (~$3.70/mo) + 10 GB volume ($1.50/mo)
  = **~$5.20/mo flat**, with **unlimited rows read and written** and sub-2 ms private
  network latency (vs. ~70–80 ms over the public internet to Turso).
- **Backups:** Fly automatically retains daily volume snapshots (first 10 GB free), and
  `scripts/sqld-backup.mjs` provides portable gzipped SQL dumps + optional off-Fly upload
  to Cloudflare R2 (10 GB free, $0 egress) or any S3-compatible bucket.

> **Why not `sqld` bottomless S3 replication?** Upstream `libsql-server` has had memory
> growth issues under continuous bottomless WAL uploads on small VMs (`libsql#2298`).
> Fly daily volume snapshots plus periodic `GET /dump` backups via
> `scripts/sqld-backup.mjs` keep `sqld` RSS flat and produce standard portable SQL dumps.

---

## Prerequisites

- `flyctl` signed in to the organization hosting `dissertation-workbench`
- Node.js 22+ locally (with `npm install` completed)
- Your current Turso `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` (for export & parity verification)

---

## Step 1 — Generate Ed25519 JWT keys and bearer token

Generate a fresh Ed25519 key pair and signed read-write JWT (default expiry: 365 days;
keep the private key safely offline or in a password manager so you can rotate tokens
later without changing the server public key):

```bash
node scripts/libsql-jwt.mjs keygen \
  --days=365 \
  --private-key-out=.sqld-keys/jwt-private.pem
```

This prints:

```text
SQLD_AUTH_JWT_KEY=<base64url-public-key>
TURSO_AUTH_TOKEN=<signed-ed25519-jwt>
```

Verify the token locally before deploying:

```bash
node scripts/libsql-jwt.mjs verify \
  --public-key="<SQLD_AUTH_JWT_KEY>" \
  --token="<TURSO_AUTH_TOKEN>"
```

`.sqld-keys/` is gitignored; **never commit the private key or JWT.**

---

## Step 2 — Create and deploy the private `sqld` Fly app

1. Copy the template config (also gitignored):

   ```bash
   cp fly.db.toml.example fly.db.toml
   ```

   Confirm `app`, `primary_region` (`sjc` — must match your web app for <2 ms latency),
   and volume `initial_size` (choose at least 3× your current DB size; 10 GB is plenty
   for 14k–56k dissertations).

2. Create the Fly app (do **not** allocate any public IP):

   ```bash
   fly apps create dissertation-workbench-db
   ```

3. Set the JWT public key as a Fly secret:

   ```bash
   fly secrets set -c fly.db.toml \
     SQLD_AUTH_JWT_KEY="<SQLD_AUTH_JWT_KEY>"
   ```

4. Deploy the database machine (Fly automatically creates the `dissertation_wb_db`
   volume from `[[mounts]]` on first deploy):

   ```bash
   fly deploy -c fly.db.toml
   ```

5. Confirm the machine is running with **no public IPs** and answers `/health` over a
   local WireGuard proxy:

   ```bash
   fly ips list -a dissertation-workbench-db
   # Expected: empty (no public IPv4 or IPv6)

   fly proxy 18080:8080 -a dissertation-workbench-db
   ```

   In a second terminal:

   ```bash
   curl -i http://127.0.0.1:18080/health
   # Expected: HTTP/1.1 200 OK
   ```

---

## Step 3 — Freeze writes and export the production Turso database

To avoid missing rows written mid-migration:

1. Wait for any running admin jobs (sync, citation scan, concepts, topics) to finish in
   the Admin Jobs panel, or pause scheduled jobs briefly.
2. Export a full gzipped SQL dump + SHA-256 checksum from Turso:

   ```bash
   TURSO_DATABASE_URL="libsql://<your-turso-db>.turso.io" \
   TURSO_AUTH_TOKEN="<your-current-turso-token>" \
     node scripts/sqld-backup.mjs backup --out-dir=./backups
   ```

   *(Alternative if you use the Turso CLI: `turso db shell <db-name> .dump | gzip -6 > backups/turso-dump.sql.gz`.)*

---

## Step 4 — Restore the dump into `sqld` on Fly

Keep `fly proxy 18080:8080 -a dissertation-workbench-db` running in one terminal, then
stream the dump into `sqld` in bounded 250-statement write batches (keeping `sqld` RAM
flat on the 512 MB VM):

```bash
TARGET_DATABASE_URL="http://127.0.0.1:18080" \
TARGET_AUTH_TOKEN="<NEW_TURSO_AUTH_TOKEN>" \
  node scripts/sqld-backup.mjs restore \
    --input=./backups/sqld-backup-<timestamp>.sql.gz \
    --confirm-target=127.0.0.1:18080 \
    --batch-size=250
```

> **Speed tip for very large dumps (>500 MB):** running `restore` over your home uplink
> via `fly proxy` is limited by your upload bandwidth. You can instead upload the `.sql.gz`
> temporarily via `fly ssh sftp` to a worker/web machine in `sjc` and run the same command
> against `http://dissertation-workbench-db.internal:8080` over the local datacenter link,
> then delete the temporary file.

---

## Step 5 — Verify 100% table, trigger, index, and row-count parity

Before cutting over traffic, verify every user table, row count, index, and trigger matches
between Turso and the new `sqld` instance:

```bash
SOURCE_DATABASE_URL="libsql://<your-turso-db>.turso.io" \
SOURCE_AUTH_TOKEN="<your-current-turso-token>" \
TARGET_DATABASE_URL="http://127.0.0.1:18080" \
TARGET_AUTH_TOKEN="<NEW_TURSO_AUTH_TOKEN>" \
  node scripts/verify-db-migration.mjs
```

Confirm `"ok": true` and `"mismatches": []` in the JSON output before proceeding.

---

## Step 6 — Cut over `dissertation-workbench` to private `sqld`

Update the secrets on the web app (which are also automatically forwarded to ephemeral
Fly worker machines by `src/services/adminWorker.js`):

```bash
fly secrets set -a dissertation-workbench \
  TURSO_DATABASE_URL="http://dissertation-workbench-db.internal:8080" \
  TURSO_AUTH_TOKEN="<NEW_TURSO_AUTH_TOKEN>"
```

Fly will perform a rolling restart of `dissertation-workbench`. Then verify:

1. `fly logs -a dissertation-workbench` — confirm boot succeeds, schema readiness checks
   pass, and landing cache warms quickly (expect dramatically lower query times).
2. Open the web UI and smoke-test Document Explorer, Analytics, Visualizations, and
   Admin login.
3. Trigger a lightweight admin job (or dry-run sync) to confirm ephemeral Fly workers can
   connect to `http://dissertation-workbench-db.internal:8080` and update `admin_jobs`.
4. Keep your Turso database intact (read-only / idle) for 3–7 days as a rollback safety
   net. Once everything is verified, export one final archive and cancel/delete Turso.

---

## Ongoing Backups (Fly Snapshots + Optional Cloudflare R2)

1. **Built-in Fly Volume Snapshots:** Fly automatically creates daily snapshots of
   `dissertation_wb_db` (retained for 5 days by default; first 10 GB of snapshot storage
   is free). Verify with:

   ```bash
   fly volumes snapshots list <volume-id> -a dissertation-workbench-db
   ```

2. **Off-Fly Portable Backups to Cloudflare R2 (10 GB free tier):**
   Create a private R2 bucket (e.g. `dissertation-workbench-backups`) and an R2 API token
   with Object Read & Write on that bucket, then run `scripts/sqld-backup.mjs backup --upload-s3`
   on a schedule (from your machine, a cron job, or a scheduled Fly Machine):

   ```bash
   TURSO_DATABASE_URL="http://127.0.0.1:18080" \
   TURSO_AUTH_TOKEN="<NEW_TURSO_AUTH_TOKEN>" \
   BACKUP_S3_ENDPOINT="https://<cloudflare-account-id>.r2.cloudflarestorage.com" \
   BACKUP_S3_BUCKET="dissertation-workbench-backups" \
   BACKUP_S3_ACCESS_KEY_ID="<r2-access-key-id>" \
   BACKUP_S3_SECRET_ACCESS_KEY="<r2-secret-access-key>" \
   BACKUP_S3_REGION="auto" \
     node scripts/sqld-backup.mjs backup --out-dir=./backups --keep=14 --upload-s3
   ```

---

## Rotating the JWT Token

Because `SQLD_AUTH_JWT_KEY` is the public key, you can rotate `TURSO_AUTH_TOKEN` before
expiry with zero downtime on `sqld`:

```bash
NEW_TOKEN=$(node scripts/libsql-jwt.mjs sign \
  --private-key=.sqld-keys/jwt-private.pem \
  --days=365)

fly secrets set -a dissertation-workbench TURSO_AUTH_TOKEN="$NEW_TOKEN"
```

---

## Optional Extra Cost Saving on the Web Machine

If occasional 1–2 second cold starts after idle periods are acceptable, you can also set
`min_machines_running = 0` in your `fly.toml` so the 1 GB web machine stops automatically
when nobody is browsing (keeping `dissertation-workbench-db` always on at ~$5.20/mo).
