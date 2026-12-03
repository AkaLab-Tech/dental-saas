# Database Backups

Production PostgreSQL is backed up once a day by the `db-backup` service in
`docker-compose.yml` (image built from `docker/backup/`). Every run is verified
before it is uploaded, and a failed run alerts by email and by a dead-man's-switch
check.

Dumps contain patient records. Never paste their contents, or anything but table
names and row counts, into issues, PRs or chat.

## What a run does

Daily at `BACKUP_HOUR_UTC` (default 06 UTC), `/backup.sh`:

1. Pings `$BACKUP_HEALTHCHECK_URL/start`.
2. Records the row count of every `public` table (`.counts.tsv`) before the dump.
3. Runs `pg_dump -Fc --no-owner`.
4. Records the counts again. If they differ it retries once; if they still differ the
   run fails ("production moved during dump").
5. Restores the dump into a throwaway PostgreSQL cluster inside the container and
   compares every table's row count with the manifest. Any difference fails the run.
6. Uploads `daily/alveo-<UTC timestamp>.dump` and `.counts.tsv`; on the 1st of the
   month also copies both to `monthly/`.
7. Pings `$BACKUP_HEALTHCHECK_URL` and touches `/state/last-success`.

On any failure it pings `.../fail` and emails `BACKUP_ALERT_EMAIL` through Resend
(failing step plus the last 40 log lines).

The container healthcheck turns unhealthy when `BACKUP_ENABLED=true` and the last
success is older than 26 h.

## Activation (operator, in Coolify)

The service does nothing unless `BACKUP_ENABLED=true` (it logs "backups disabled").
Set these on the production application only:

| Variable | Purpose |
| --- | --- |
| `BACKUP_ENABLED` | `true` to turn backups on |
| `BACKUP_RCLONE_REMOTE` | destination: the bucket root, e.g. `offsite:<bucket>`. Do not add a subfolder: the script writes `daily/` and `monthly/` under it, and the lifecycle rules match those prefixes at the bucket root, so `offsite:<bucket>/alveo` would leave every object unexpired |
| `RCLONE_CONFIG_OFFSITE_TYPE` | `s3` |
| `RCLONE_CONFIG_OFFSITE_PROVIDER` | provider, e.g. `Cloudflare`, `Backblaze`, `Other` |
| `RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID` / `..._SECRET_ACCESS_KEY` | bucket credentials (write and list only) |
| `RCLONE_CONFIG_OFFSITE_ENDPOINT` / `..._REGION` | as the provider requires |
| `RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET` | `true` when the token is scoped to a single bucket (e.g. Cloudflare R2); otherwise rclone tries to check or create the bucket, gets 403, and every upload fails |
| `BACKUP_HEALTHCHECK_URL` | dead-man's-switch check URL (healthchecks.io style) |
| `BACKUP_ALERT_EMAIL` | who gets the failure email (uses `RESEND_API_KEY` and `EMAIL_FROM`) |
| `BACKUP_HOUR_UTC` | optional, default `06` |
| `BACKUP_RCLONE_CALL_TIMEOUT_S` | optional, hard bound per rclone call, default `1800` |
| `BACKUP_RCLONE_CONNECT_TIMEOUT` / `BACKUP_RCLONE_IO_TIMEOUT` | optional, rclone `--contimeout` / `--timeout`, default `15s` / `60s` |

Retention is enforced by bucket lifecycle rules, not by the script: expire `daily/`
after 35 days and `monthly/` after 12 months. Set the dead-man's-switch period to
about 26 h.

After the first deploy, run the checks below once and confirm that the failure
email and the dead-man's-switch alert both arrive.

## Listing backups

```bash
# <remote> is the value of BACKUP_RCLONE_REMOTE, e.g. offsite:<bucket>
docker compose exec db-backup rclone ls <remote>/daily
docker compose exec db-backup rclone ls <remote>/monthly
```

## On-demand commands

```bash
# Run a full backup now (same steps as the daily run)
docker compose exec db-backup /backup.sh run-once

# Download the newest dump from the bucket and verify it against its own manifest
docker compose exec db-backup /backup.sh verify-latest

# Verify a local dump against a manifest
docker compose exec db-backup /backup.sh verify-file <dump> <counts.tsv>
```

Run `verify-latest` after activation and after any change to the schema or the
backup image, and periodically (for example monthly).

## Disaster restore

1. Download the dump and its manifest:
   ```bash
   rclone copyto "<remote>/daily/alveo-<timestamp>.dump" ./restore.dump
   rclone copyto "<remote>/daily/alveo-<timestamp>.counts.tsv" ./restore.counts.tsv
   ```
2. Restore into a scratch database first, never over production:
   ```bash
   createdb -h <host> -U <user> alveo_scratch
   pg_restore -h <host> -U <user> -d alveo_scratch --no-owner --exit-on-error ./restore.dump
   ```
3. Check it against the manifest: the output of the query below must equal
   `restore.counts.tsv` exactly (tab separated, same order).
   ```bash
   psql -h <host> -U <user> -d alveo_scratch -X -At -c "select tablename || chr(9) || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text from pg_tables where schemaname = 'public' order by tablename" | diff restore.counts.tsv -
   ```
4. Only when the check is clean, restore over production (stop the API first):
   ```bash
   DATABASE_URL=postgresql://<user>:<password>@<host>:5432/<db> ./scripts/restore-database.sh ./restore.dump
   ```
   For a `.dump` the script runs `pg_restore --clean --if-exists --no-owner`.
5. Drop the scratch database: `dropdb -h <host> -U <user> alveo_scratch`.

## Audit trail

`audit_log` (see [AUDIT-LOG.md](AUDIT-LOG.md)) lives in `public`, so `pg_dump` and
the `.counts.tsv` manifest carry it with no change to `docker/backup/backup.sh`.
`pg_restore` creates triggers after loading data, so a restore writes no audit
rows. An edit during the dump window now also trips the existing "production moved
during dump" retry, which is harmless at 06 UTC.

## Hostinger snapshot status

Checked 2026-12-03 in hPanel (VPS → Snapshots & Backups):

- Auto-backups: **enabled, weekly**. Hostinger keeps the latest two; on the check date
  they were 2026-11-29 and 2026-11-22. They are stored in another location (Brazil).
- Restoring one replaces the whole VPS and takes about 3 h; it rolls the VPS back to
  the moment the image was taken, so everything written after it (up to a week) is
  lost unless it is recovered from the daily database dumps.
- Daily Hostinger backups are a paid upgrade and were **not** enabled: the database is
  already covered daily by the verified dumps above.

A VPS backup is a second layer for the server itself (Coolify and its configuration),
not a replacement for the verified database dumps.

## Local testing

`backup.sh` can run against any non-production database and any rclone remote,
including the `local` backend:

```bash
docker build -t alveo-backup docker/backup
docker run --rm -e PGHOST=<host> -e PGUSER=<user> -e PGPASSWORD=<password> -e PGDATABASE=<scratch-db> \
  -v alveo-backup-out:/out -e BACKUP_RCLONE_REMOTE=:local:/out -e BACKUP_STATE_DIR=/tmp/state \
  alveo-backup run-once
```

`BACKUP_ALERT_DRY_RUN=true` logs the alert email instead of sending it, and
`BACKUP_HEALTHCHECK_URL` can point at any local HTTP listener.
