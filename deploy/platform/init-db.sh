#!/bin/sh
set -eu

case "${MOMO_DB_APP_ROLE}:${MOMO_DB_APP_NAME}" in
  momo_platform:momo_platform|momo_gateway:momo_gateway) ;;
  *) printf '%s\n' 'Unexpected MoMo database or role.' >&2; exit 1 ;;
esac
momo_db_password=$(cat "$MOMO_DB_APP_PASSWORD_FILE")
case "$momo_db_password" in
  ''|*[!A-Za-z0-9_-]*) printf '%s\n' 'Use a base64url database password.' >&2; exit 1 ;;
esac
if [ "${#momo_db_password}" -lt 32 ]; then
  printf '%s\n' 'Use an independent generated database password.' >&2
  exit 1
fi
export momo_db_password
psql -X --username "$POSTGRES_USER" --dbname postgres --set=ON_ERROR_STOP=1 <<'SQL'
\getenv role MOMO_DB_APP_ROLE
\getenv database MOMO_DB_APP_NAME
\getenv password momo_db_password
SET password_encryption = 'scram-sha-256';
CREATE ROLE :"role" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'password';
CREATE DATABASE :"database" OWNER :"role";
REVOKE CONNECT, TEMPORARY ON DATABASE :"database" FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC;
SQL
unset momo_db_password
