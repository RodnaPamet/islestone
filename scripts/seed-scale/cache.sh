#!/usr/bin/env bash
# Save or restore a seeded database as a custom-format dump (Hardening H2a,
# docs/performance.md; owner decision 171: the seed is cached as a dump).
#
#   scripts/seed-scale/cache.sh save    <database> <file>
#   scripts/seed-scale/cache.sh restore <database> <file>
#
# Runs pg_dump and pg_restore INSIDE the container scripts/ci-postgres.sh
# started (`${CI_PG_PREFIX:-islestone-ci}-postgres`), so the client tools are
# the server's own version (a runner's preinstalled pg_dump may be older than
# the image's PostgreSQL 17). `restore` expects the empty database
# ci-postgres.sh created and restores with four jobs.
set -euo pipefail

action="${1:?usage: cache.sh save|restore <database> <file>}"
db="${2:?usage: cache.sh save|restore <database> <file>}"
file="${3:?usage: cache.sh save|restore <database> <file>}"
container="${CI_PG_PREFIX:-islestone-ci}-postgres"
user="${PG_USER:-islestone}"
inside="/tmp/seed-scale.dump"

case "$action" in
    save)
        docker exec "$container" pg_dump --format=custom --compress=6 -U "$user" -d "$db" -f "$inside"
        mkdir -p "$(dirname "$file")"
        docker cp "$container:$inside" "$file"
        docker exec "$container" rm -f "$inside"
        echo "cache.sh: saved $db to $file ($(du -h "$file" | cut -f1))"
        ;;
    restore)
        test -s "$file" || { echo "cache.sh: no dump at $file" >&2; exit 1; }
        docker cp "$file" "$container:$inside"
        # A dump holds no roles. app_user comes from prisma/init-roles.sh; the
        # owner of the search functions (owner decision 245, migration
        # 20261214120000_search_definer_functions) is made here as that
        # migration makes it, so the dump's ownership and grants restore.
        docker exec "$container" psql -v ON_ERROR_STOP=1 -q -U "$user" -d "$db" -c \
            "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'app_search_definer') THEN CREATE ROLE app_search_definer NOLOGIN; END IF; END \$\$; ALTER ROLE app_search_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION BYPASSRLS CONNECTION LIMIT 0;"
        docker exec "$container" pg_restore --jobs=4 --exit-on-error -U "$user" -d "$db" "$inside"
        docker exec "$container" rm -f "$inside"
        # Planner statistics are not in a dump. VACUUM too, not ANALYZE alone:
        # the restore's COPY extends a table in batches and leaves
        # never-initialised pages at its end (Page: 136 blocks for 73 pages of
        # rows), which only a VACUUM truncates. Left to autovacuum, a row
        # written first (the statements suite's canvas, 4.2c) can land on the
        # last of them and pin them; VACUUM never marks a new page all-visible,
        # so the plan checks then cost an index-only scan as a heap read and
        # flipped `search_page_contents` to a sequential scan of Page (perf.yml
        # on main, 2026-12-05; docs/performance.md, "A restored seed").
        docker exec "$container" psql -q -U "$user" -d "$db" -c 'VACUUM (ANALYZE)'
        echo "cache.sh: restored $file into $db"
        ;;
    *)
        echo "cache.sh: unknown action $action (save or restore)" >&2
        exit 2
        ;;
esac
