-- Run by the `db-setup` one-shot in docker-compose.prod.yml, as the Postgres
-- superuser, before Hasura applies migrations. Idempotent.
--   :app_pw  = DB_APP_PASSWORD from infra/.env

-- Service login roles. genai_service / ml_service already exist (created by
-- postgres-init on first boot with the dev password); auth_service is created
-- here first so migration 1730000000014 skips its own dev-password CREATE.
SELECT format('CREATE ROLE %I LOGIN', r)
FROM unnest(ARRAY['auth_service', 'genai_service', 'ml_service', 'keycloak']) AS r
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
\gexec

SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', r, :'app_pw')
FROM unnest(ARRAY['auth_service', 'genai_service', 'ml_service', 'keycloak']) AS r
\gexec

-- Keycloak's own database (dev mode kept its data inside the container).
SELECT 'CREATE DATABASE keycloak OWNER keycloak'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'keycloak')
\gexec
