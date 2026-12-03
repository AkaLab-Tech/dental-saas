# API logs

## Where they live

The `api` service in `docker-compose.yml` uses the `journald` logging driver with the tag
`alveodent-api`. The log lines are stored in the host's systemd journal, so they survive when
Coolify removes the container on the next deploy.

`docker logs` and Coolify's log view keep working (Docker reads journald back), but they only show
the **current** container. The history across deploys is in journald.

Each line carries a full date, time and UTC offset (`2026-11-21 15:04:05.123 +0000`) and no ANSI
colour codes. Colour is only enabled when stdout is a terminal (see `apps/api/src/utils/logger.ts`).

Only `api` uses journald. `web`, `app`, `db-backup`, `dental-postgres` and `redis` keep their
current logging, and `docker-compose.dev.yml` is unchanged.

## Host retention (operator step)

The journal is already persistent (`/var/log/journal` exists). The host defaults (`SystemMaxUse=1G`)
hold about 47 days at today's ~21 MB/day host-wide, so size rotation would drop API lines before 90
days. Create a drop-in that keeps at least 90 days:

```ini
# /etc/systemd/journald.conf.d/alveodent.conf
[Journal]
SystemMaxUse=4G
MaxRetentionSec=100day
```

Apply and check:

```bash
mkdir -p /etc/systemd/journald.conf.d
# write the file above, then:
systemctl restart systemd-journald
systemd-analyze cat-config systemd/journald.conf   # the drop-in must appear, last value wins
journalctl --disk-usage
```

Both settings are needed. 4G holds about 190 days at 21 MB/day, or about 100 days at ~40 MB/day once
the API's lines are added. `SystemMaxFileSize=100M`, `MaxFileSec=1day` and `Compress=yes` stay as
they are in `/etc/systemd/journald.conf`.

### Effect on the rest of the host

The journal is host-wide. Every other Coolify app and system service on the VPS also keeps up to 100
days of logs instead of 7. Worst case it uses up to 4G of the 78G free on `/`; journald's default
`SystemKeepFree` (15%) still applies.

## Reading a past window

```bash
journalctl -t alveodent-api --since "2026-11-21 15:00" --until "2026-11-21 16:00" --utc
journalctl -t alveodent-api --since "2026-11-21 15:00" -o short-iso   # ISO timestamps with offset
journalctl -t alveodent-api -o verbose -n 1                          # shows all fields
journalctl CONTAINER_NAME=<container-name> --since today             # one specific container
```

`CONTAINER_NAME` is a journal field set by the Docker driver; it changes with each deploy, so use
`-t alveodent-api` for the whole history and `CONTAINER_NAME` to isolate one deploy.

## Not covered

There is no off-VPS copy of the logs yet; they live only on the host's disk.
