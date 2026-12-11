#!/bin/sh
set -eu
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=ON_ERROR_STOP=1 --set=app_password="$REPLAY_APP_PASSWORD" <<'SQL'
CREATE ROLE replay_app LOGIN PASSWORD :'app_password';
GRANT CONNECT ON DATABASE replay TO replay_app;
GRANT USAGE ON SCHEMA public TO replay_app;
SQL
