# syntax=docker/dockerfile:1.7
# Образ резервного копирования: pg_dump 17 + restic. Запускается от непривилегированного пользователя,
# корневая ФС только для чтения (compose.prod.yml), пишет только в том /backups.
FROM alpine:3.22
# Пакеты Alpine обновляются при каждой сборке: базовый образ выходит реже, чем исправления в
# репозитории Alpine, а Trivy в CI блокирует HIGH/CRITICAL с готовым исправлением (busybox, openssl).
# APK_UPGRADE (в CI - номер запуска) сбрасывает кэш слоя, иначе buildx взял бы старый слой из кэша GHA.
ARG APK_UPGRADE=
RUN apk upgrade --no-cache \
    && apk add --no-cache postgresql17-client restic tzdata ca-certificates \
    && addgroup -S backup && adduser -S backup -G backup \
    && mkdir -p /backups /backup && chown backup:backup /backups
COPY --chown=backup:backup run.sh /backup/run.sh
USER backup
ENV RESTIC_CACHE_DIR=/tmp/restic-cache TZ=UTC
# Здоров, если последний прогон успешен и был не позже чем 25 ч назад.
HEALTHCHECK --interval=5m --timeout=10s --start-period=2m \
  CMD grep -q '"result":"ok"' /backups/last-backup.json \
   && test -n "$(find /backups/last-backup.json -mmin -1500 2>/dev/null)" || exit 1
ENTRYPOINT ["/bin/sh", "/backup/run.sh"]
