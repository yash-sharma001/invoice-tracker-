#!/usr/bin/env sh
# Shorthand for docker compose with the production overlay. Run from anywhere:
#   sh infra/prod/compose.sh up -d --build     # deploy / update
#   sh infra/prod/compose.sh ps                # status
#   sh infra/prod/compose.sh logs -f web       # logs
set -eu
cd "$(dirname "$0")/../.."
[ -f infra/.env ] || { echo "infra/.env missing — run: sh infra/prod/init-env.sh https://your.domain" >&2; exit 1; }
exec docker compose -p invoice-tracker -f infra/docker-compose.yml -f infra/docker-compose.prod.yml "$@"
