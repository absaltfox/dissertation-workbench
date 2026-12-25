# Migrating from Turso Cloud to Self-Hosted `sqld` on Fly.io

This runbook moves the production database off Turso Cloud onto a private, self-hosted
[`libsql-server` (`sqld`)](https://github.com/tursodatabase/libsql) Fly Machine in the
same region (`sjc`) as `dissertation-workbench`.

## Architecture, Cost, and Security Properties

- **Zero app-code changes:** Both the Node app (`@libsql/client` in `src/db.js`) and
  Python workers (`libsql_client` in `scripts/build-concepts.py` and
  `scripts/build-topics.py`) speak the same Hrana HTTP protocol using
  `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
- **Private & fail-closed:**
  - `fly.db.toml.example` defines **no public service or IP** — only apps in your Fly
    organization can reach `http://dissertation-workbench-db.internal:8080` over Fly's
    WireGuard-encrypted 6PN private network.
  - `Dockerfile.db` wraps `libsql-server` with `scripts/sqld-entrypoint.sh`, which
    **refuses to boot** if `SQLD_AUTH_JWT_KEY` is missing or if `SQLD_NODE` is not
    `standalone` (disabling the unauthenticated `:5001` gRPC replication port).
  - Because all apps in the same Fly org share 6PN (e.g. `dissertation-workbench-grobid`),
    Ed25519 JWT authentication is mandatory.
- **Cost:** a `shared-cpu-1x` 512 MB Fly Machine (~$3.70/mo) + 10 GB volume ($1.50/mo)
  = **~$5.20/mo flat**, with **unlimited rows read and written** and sub-2 ms private
  network latency (vs. ~70–80 ms over the public internet to Turso).
- **Backups:** Fly automatically retains daily volume snapshots (first 10 GB free), and
  `scripts/sqld-backup.mjs` produces `0600` gzipped SQL dumps with client-side
  **AES-256-GCM** encryption for off-Fly uploads to Cloudflare R2 (10 GB free, $0 egress)
  or any S3-compatible bucket.

> **Why not `sqld` bottomless S3 replication?** Upstream `libsql-server` has had memory
> growth issues under continuous bottomless WAL uploads on small VMs (`libsql#2298`).
> Fly daily volume snapshots plus periodic encrypted `GET /dump` backups via
> `scripts/sqld-backup.mjs` keep `sqld` RSS flat and produce standard portable dumps.

---

## Prerequisites

- `flyctl` signed in to the organization hosting `dissertation-workbench`
- Node.js 22+ locally (with `npm install` completed)
- Your current Turso `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`

> **Shell-history tip:** Before running commands that export tokens, disable shell
> history for the current terminal (`set +o history` in bash, `setopt HIST_IGNORE_SPACE`
> or `fc -p` in zsh), or read secrets via `read -rs`. The helper scripts intentionally
> refuse `--token=` CLI flags so tokens never appear in `ps` or command history.

---

## Step 1 — Generate Ed25519 JWT keys and bearer token

Generate a fresh Ed25519 key pair and signed read-write JWT (default expiry: 365 days;
store `.sqld-keys/jwt-private.pem` offline / in a password manager so you can rotate
tokens later without changing the server public key):

```bash
set +o history  # bash (keeps tokens out of ~/.bash_history for this session)

eval "$(node scripts/libsql-jwt.mjs keygen \
  --days=365 \
  --private-key-out=.sqld-keys/jwt-private.pem)"
export SQLD_AUTH_JWT_KEY TURSO_AUTH_TOKEN
```

Verify the generated token locally:

```bash
node scripts/libsql-jwt.mjs verify
# Expected: VALID: alg=EdDSA access=rw exp=...
```

Both `.sqld-keys/` (`0700`) and `jwt-private.pem` (`0600`) are gitignored; **never commit
the private key or JWT.**

---

## Step 2 — Create and deploy the private `sqld` Fly app

1. Copy the template config (gitignored):

   ```bash
   cp fly.db.toml.example fly.db.toml
   ```

   Confirm `app`, `primary_region` (`sjc` — must match `dissertation-workbench` for <2 ms
   latency), and volume `initial_size` (at least 3× your current DB size; 10 GB is plenty
   for 14k–56k dissertations).

   *(Optional supply-chain hardening: pin `Dockerfile.db`'s `FROM` line to an immutable
   `@sha256:` digest via `docker buildx imagetools inspect ghcr.io/tursodatabase/libsql-server:v0.24.32`.)*

2. Create the Fly app (do **not** allocate any public IP):

   ```bash
   fly apps create dissertation-workbench-db
   ```

3. Set the Ed25519 public key as a Fly secret **before** deploying (`Dockerfile.db`
   fails closed if it is absent):

   ```bash
   fly secrets set -c fly.db.toml SQLD_AUTH_JWT_KEY="$SQLD_AUTH_JWT_KEY"
   ```

4. Deploy the database machine (Fly creates the `dissertation_wb_db` volume automatically
   from `[[mounts]]` on first deploy):

   ```bash
   fly deploy -c fly.db.toml
   ```

5. Confirm the machine has **no public IPs** and answers `/health` over a local
   WireGuard proxy:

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
2. Export a full gzipped (and optionally AES-256-GCM encrypted) SQL dump + SHA-256
   checksum from Turso:

   ```bash
   # Store a backup encryption key in your password manager if you want encrypted backups:
   # export BACKUP_ENCRYPTION_KEY="$(openssl rand -hex 32)"

   read -rs -p "Current Turso auth token: " OLD_TURSO_TOKEN; echo
   TURSO_DATABASE_URL="libsql://<your-turso-db>.turso.io" \
   TURSO_AUTH_TOKEN="$OLD_TURSO_TOKEN" \
     node scripts/sqld-backup.mjs backup --out-dir=./backups
   ```

   `./backups/` is gitignored and created with `0700` permissions; backup files and
   `.sha256` sidecars are written with `0600` permissions.

---

## Step 4 — Restore the dump into `sqld` on Fly

Keep `fly proxy 18080:8080 -a dissertation-workbench-db` running in one terminal, then
stream the dump into `sqld` in bounded 250-statement write batches (`restore`
automatically verifies the `.sha256` sidecar and, for `.enc` backups, authenticates the
AES-256-GCM tag completely before executing any SQL):

```bash
TARGET_DATABASE_URL="http://127.0.0.1:18080" \
TARGET_AUTH_TOKEN="$TURSO_AUTH_TOKEN" \
  node scripts/sqld-backup.mjs restore \
    --input=./backups/sqld-backup-<timestamp>.sql.gz \
    --confirm-target=127.0.0.1:18080 \
    --batch-size=250
```

> **Speed tip for very large dumps (>500 MB):** running `restore` over your home uplink
> via `fly proxy` is limited by your upload bandwidth. You can instead transfer the
> `.sql.gz.enc` + `.sha256` temporarily via `fly ssh sftp` to a machine in `sjc`, run the
> restore against `http://dissertation-workbench-db.internal:8080`, then delete the
> temporary file immediately.

---

## Step 5 — Verify 100% table, trigger, index, and row-count parity

Before cutting over traffic, verify every user table, row count, index, and trigger
matches between Turso and `sqld`:

```bash
SOURCE_DATABASE_URL="libsql://<your-turso-db>.turso.io" \
SOURCE_AUTH_TOKEN="$OLD_TURSO_TOKEN" \
TARGET_DATABASE_URL="http://127.0.0.1:18080" \
TARGET_AUTH_TOKEN="$TURSO_AUTH_TOKEN" \
  node scripts/verify-db-migration.mjs
```

Confirm `"ok": true` and `"mismatches": []` in the JSON output before proceeding.

---

## Step 6 — Cut over `dissertation-workbench` to private `sqld`

Update the secrets on the web app (automatically forwarded to ephemeral Fly workers by
`src/services/adminWorker.js`):

```bash
fly secrets set -a dissertation-workbench \
  TURSO_DATABASE_URL="http://dissertation-workbench-db.internal:8080" \
  TURSO_AUTH_TOKEN="$TURSO_AUTH_TOKEN"
```

Fly performs a rolling restart of `dissertation-workbench`. Then verify:

1. `fly logs -a dissertation-workbench` — confirm boot succeeds, schema readiness checks
   pass, and landing cache warms quickly.
2. Open the web UI and smoke-test Document Explorer, Analytics, Visualizations, and
   Admin login.
3. Trigger a lightweight admin job to confirm ephemeral Fly workers can connect to
   `http://dissertation-workbench-db.internal:8080` and update `admin_jobs`.
4. Keep your Turso database intact (idle) for 3–7 days as a rollback safety net. Once
   verified, export one final encrypted archive and cancel/delete Turso.

---

## Ongoing Backups (Fly Snapshots + Encrypted Cloudflare R2)

1. **Built-in Fly Volume Snapshots:** Fly automatically takes daily snapshots of
   `dissertation_wb_db` (retained 5 days by default; first 10 GB free):

   ```bash
   fly volumes snapshots list <volume-id> -a dissertation-workbench-db
   ```

2. **Off-Fly Client-Side Encrypted Backups to Cloudflare R2 (10 GB free tier):**
   `--upload-s3` **requires** `BACKUP_ENCRYPTION_KEY` (AES-256-GCM) so unencrypted dumps
   never leave your host. Create a private R2 bucket and an R2 API token scoped only to
   that bucket, generate a 32-byte key (`openssl rand -hex 32`) stored in your password
   manager, and run:

   ```bash
   TURSO_DATABASE_URL="http://127.0.0.1:18080" \
   TURSO_AUTH_TOKEN="$TURSO_AUTH_TOKEN" \
   BACKUP_ENCRYPTION_KEY="$BACKUP_ENCRYPTION_KEY" \
   BACKUP_S3_ENDPOINT="https://<cloudflare-account-id>.r2.cloudflarestorage.com" \
   BACKUP_S3_BUCKET="dissertation-workbench-backups" \
   BACKUP_S3_ACCESS_KEY_ID="<r2-access-key-id>" \
   BACKUP_S3_SECRET_ACCESS_KEY="<r2-secret-access-key>" \
   BACKUP_S3_REGION="auto" \
     node scripts/sqld-backup.mjs backup --out-dir=./backups --keep=14 --upload-s3
   ```

---

## Token Rotation & Emergency Revocation

- **Routine token rotation (zero downtime):** because `SQLD_AUTH_JWT_KEY` holds the
  public key, mint a fresh token with the existing private key and update the app secret:

  ```bash
  NEW_TOKEN=$(node scripts/libsql-jwt.mjs sign \
    --private-key=.sqld-keys/jwt-private.pem \
    --days=365)
  fly secrets set -a dissertation-workbench TURSO_AUTH_TOKEN="$NEW_TOKEN"
  ```

- **Emergency revocation (if a bearer JWT leaks):** `sqld` has no per-token revocation
  list, so you must rotate the **keypair** itself:
  1. Generate a new keypair with `node scripts/libsql-jwt.mjs keygen --private-key-out=.sqld-keys/jwt-private-new.pem`.
  2. Set the new `SQLD_AUTH_JWT_KEY` on `dissertation-workbench-db` (immediately
     invalidates all tokens signed by the old key).
  3. Set the new `TURSO_AUTH_TOKEN` on `dissertation-workbench`.
  4. Wait for any in-flight workers (or stop them) so all callers use the new token.

---

## Optional Extra Cost Saving on the Web Machine

If occasional 1–2 second cold starts after idle periods are acceptable, you can set
`min_machines_running = 0` in your `fly.toml` so the 1 GB web machine stops automatically
when nobody is browsing (keeping `dissertation-workbench-db` always on at ~$5.20/mo).
