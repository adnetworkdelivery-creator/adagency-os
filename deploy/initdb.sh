#!/bin/bash
# Runs once, on an empty database volume. The app gets its own role without superuser or BYPASSRLS,
# so row-level security (tenant isolation) always applies. The server refuses to start otherwise.
set -euo pipefail
psql -v ON_ERROR_STOP=1 -U postgres -v pw="$APP_DB_PASSWORD" <<'SQL'
CREATE ROLE adagency LOGIN PASSWORD :'pw' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE DATABASE adagency OWNER adagency;
SQL
