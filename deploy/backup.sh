#!/usr/bin/env bash
set -euo pipefail
umask 077
replay_compose_file=$(realpath "${1:?Compose file required}")
replay_env_file=$(realpath "${2:?Environment file required}")
replay_backup_dir=$(realpath "${3:?Existing backup directory required}")
replay_backup_name="replay-$(date -u +%Y%m%dT%H%M%SZ)-${RANDOM}.dump"
replay_backup_file="${replay_backup_dir}/${replay_backup_name}"
replay_compose=(docker compose --project-name replay-production --env-file "$replay_env_file" -f "$replay_compose_file")
trap 'rm -f "${replay_backup_file}.partial"' EXIT
"${replay_compose[@]}" exec -T postgres pg_dump -U replay_owner -d replay -Fc > "${replay_backup_file}.partial"
mv "${replay_backup_file}.partial" "$replay_backup_file"
"${replay_compose[@]}" run --rm --no-deps --user 0:0 -v "${replay_backup_file}:/backup/database.dump:ro" api node dist/service/backup.js /backup/database.dump "backups/${replay_backup_name}"
