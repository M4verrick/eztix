#!/bin/sh
# Runs once, on an empty data volume. One database and one login per service;
# each user owns only its own database, so no service can read another's tables.
set -eu
for svc in catalogue ballot order payment ticket verify notify; do
  pw_var=$(echo "${svc}_DB_PASSWORD" | tr '[:lower:]' '[:upper:]')
  eval pw=\$$pw_var
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" <<SQL
CREATE USER ${svc}_svc WITH PASSWORD '${pw}';
CREATE DATABASE ${svc}_db OWNER ${svc}_svc;
REVOKE ALL ON DATABASE ${svc}_db FROM PUBLIC;
SQL
done
