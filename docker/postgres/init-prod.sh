#!/bin/sh
# Production bootstrap of the shared PostgreSQL cluster (design §4.2).
#
# The platform schema itself is created by `packages/db` migrations, never here. This script only
# creates the two databases the other engines own, and their login roles. It replaces
# `init-dev.sql` because that file hardcodes the development passwords, and an initialisation script
# is the one place a password would be baked into a volume that outlives the `.env` it came from.
#
# A `.sh` rather than a `.sql` file on purpose: the postgres entrypoint executes shell scripts with
# the service environment, so the passwords can arrive as variables, and a `.sql` file would have to
# be interpolated by something that is not there.
#
# Runs once, on an empty `pgdata` volume. On a host that already has data it is skipped by the
# entrypoint, which is what makes a re-run of the bootstrap harmless.

set -eu

: "${KEYCLOAK_DB_PASSWORD:?KEYCLOAK_DB_PASSWORD is required}"
: "${N8N_DB_PASSWORD:?N8N_DB_PASSWORD is required}"

psql --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set=keycloak_password="$KEYCLOAK_DB_PASSWORD" \
  --set=n8n_password="$N8N_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE keycloak LOGIN PASSWORD %L', :'keycloak_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'keycloak')
\gexec

SELECT format('CREATE ROLE n8n LOGIN PASSWORD %L', :'n8n_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'n8n')
\gexec

SELECT 'CREATE DATABASE seamnex_keycloak OWNER keycloak'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'seamnex_keycloak')
\gexec

SELECT 'CREATE DATABASE seamnex_n8n OWNER n8n'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'seamnex_n8n')
\gexec

GRANT ALL PRIVILEGES ON DATABASE seamnex_keycloak TO keycloak;
GRANT ALL PRIVILEGES ON DATABASE seamnex_n8n TO n8n;
SQL
