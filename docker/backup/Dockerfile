# Backup sidecar: pg_dump + throwaway-cluster verification + rclone upload.
# Keep the Postgres major in sync with the dental-postgres service in docker-compose.yml.
FROM postgres:16-alpine

RUN apk add --no-cache rclone curl tini \
    && mkdir -p /state \
    && chown postgres:postgres /state

COPY backup.sh /backup.sh
RUN chmod 755 /backup.sh

# initdb refuses to run as root, and the verification step needs it.
USER postgres

ENTRYPOINT ["/sbin/tini", "--", "/backup.sh"]
CMD ["daemon"]
