# API logs

## Where they live

The `api` service in `docker-compose.yml` uses the `journald` logging driver with the tag
`alveodent-api`. The log lines are stored in the host's systemd journal, so they survive when
Coolify removes the container on the next deploy.

`docker logs` and Coolify's log view keep working (Docker reads journald back), but they only show
the **current** container. The history across deploys is in journald.

Each line carries a full date, time and UTC offset (`2026-11-21 15:04:05.123 +0000`) and no ANSI
colour codes. Colour is only enabled when stdout is a terminal (see `apps/api/src/utils/logger.ts`).

Each log call is one journal line (`singleLine`, with `pid` and `hostname` dropped). Previously an
entry with an error took about 15 lines and every request log call took 3. An `err` is printed as
one JSON object with the stack's newlines escaped as `\n` (`errorLikeObjectKeys` is empty, so
pino-pretty does not expand it into a multi-line block).

### What is redacted

pino replaces these with `[Redacted]` before the line is written: `err.command.args` (ioredis
attaches the failed command to its errors, and for `AUTH` the args are the Redis password),
`*.command.args`, `password`, `token`, `refreshToken` (top level and one level deep), and
`req.headers.authorization` / `req.headers.cookie`. The list lives in `redactOptions` in
`apps/api/src/utils/logger.ts`.

### Repeated errors are throttled

The Redis client reports errors through `createErrorThrottle` (`apps/api/src/utils/error-throttle.ts`).
The first occurrence of an error message is logged in full; identical repeats are counted and
summarised at most once per 60 s (`Redis client error repeated N times in the last 60s: <message>`).
A different message is logged immediately. `Redis client ready` is logged when the connection is
established, and resets the throttle.

### Requests that are not logged

Successful `GET /api/health` and `OPTIONS` requests are not logged. A failing health check (503)
logs a `warn` line from the route.

### History from before this change

Lines written before this change keep the 3-line shape. They also still contain the old Redis
password in the `WRONGPASS` entries until the journal rotates them out, so treat that password as
exposed and rotate it.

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

Both settings are needed. Measured on 2026-12-09 over 10-minute windows, `alveodent-api` was about
97% of the host journal:

| Window | API lines per 10 min |
|---|---|
| Before #756 (ioredis `WRONGPASS` every ~2 s, about 96% of the lines, ~15 lines each) | 4,647 |
| After #756 (mostly `GET /api/health`, 3 lines each, plus clinic traffic) | 180-319 |
| After #764 (one line per call, no health or `OPTIONS` logs): 16:30-16:40 UTC, no clinic traffic | 0 |
| After #764: average over 16:16-19:38 UTC, startup included (1,135 lines in ~3 h 22 min) | ~56 |

The rows after #764 were measured on 2026-12-09 on the container started at 16:16 UTC. A request
made from inside the container was checked to reach the journal as a single line, so the zero
window is silence, not lost logging. At ~56 lines per 10 min the API writes about 8,000 lines a day.
In the 13:00-14:00 UTC sample, every other host unit together wrote about 1,000 entries an hour,
roughly 24,000 a day, so the API is now a minority of the host journal.

`SystemMaxUse=4G` held about 100 days at the ~40 MB/day the earlier estimate gave for the host with
the API's lines. With the API at ~8,000 lines a day the host-wide figure falls toward the ~21 MB/day
it had without the API, so 4G holds about 190 days and `MaxRetentionSec=100day` is the effective
limit. To re-check: `journalctl -t alveodent-api --since "10 min ago" | wc -l` and
`journalctl --disk-usage`. `SystemMaxFileSize=100M`, `MaxFileSec=1day` and `Compress=yes` stay as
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
