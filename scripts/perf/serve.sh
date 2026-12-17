#!/usr/bin/env bash
# Start or stop the built app for the latency harness (Hardening H2b;
# docs/performance.md, "Latency").
#
#   scripts/perf/serve.sh start   # the standalone server in the background, ready before it returns
#   scripts/perf/serve.sh stop
#
# The server is the one the app image runs (scripts/start-standalone.mjs,
# `npm run build` first), on ${PERF_PORT:-3100}, against DATABASE_URL (the
# seeded database through PgBouncer), REDIS_URL and DATA_ENCRYPTION_KEY,
# which must be the key the seed was written under (a workspace's data key is
# wrapped by it, and sign-in matches the seed's email hashes). Rate limits are
# off (RATE_LIMIT_ENABLED=0: 200 samples a minute would trip the read tier),
# in memory as production runs them; nothing else is a test mode. Its log is
# ${PERF_SERVER_LOG:-perf-report/server.log}.
#
# Since 4.2b it also starts the collaboration server (`canvas-open` syncs a
# canvas through it): scripts/collab.ts from source through tsx, as the E2E server runs it,
# on the app's port plus one (its private port plus two), against the same
# database, Redis and key, admitting the app's origin; its log is
# ${PERF_COLLAB_LOG:-perf-report/collab.log}. Its per-IP upgrade limit stands:
# the harness opens one socket a run, as a browser tab does.
#
# Since 4.4c (decision 519) the app serves files: the local store under
# ${PERF_FILES_ROOT:-.perf-cache/files} (the seed writes its sampled files'
# bytes there: run it, or `npm run seed:scale -- --shape <shape> --file-bytes`
# after a restored dump, with the same STORAGE_PROVIDER and FILE_STORAGE_PATH)
# and clamd at ${CLAMAV_HOST:-127.0.0.1:3310}, which `upload-start` needs to
# answer (a tus start is refused while the scanner does not); the local store
# in a production-mode server is said on purpose (FILE_STORAGE_LOCAL_IN_PRODUCTION=1:
# a throwaway store beside a throwaway seed). The server is
# started either way: without clamd, `upload-start` measures nothing and the
# harness says so.
#
# Since 5.1d it also starts the BullMQ worker (`automation-dispatch` waits for
# ten rules' executions, which the worker runs): scripts/worker.ts from source
# through tsx, against the same database, Redis and key, its log
# ${PERF_WORKER_LOG:-perf-report/worker.log}. The worker registers the
# repeatable jobs when it boots, as it does in production, and runs what the
# app enqueues: every harness write's events against the seed's rules too,
# which is why `automation-dispatch` is the first write (budgets.json's order)
# and the harness pauses the worker's queue once it has measured (decision 780).
set -euo pipefail

port="${PERF_PORT:-3100}"
log="${PERF_SERVER_LOG:-perf-report/server.log}"
pidfile="${PERF_SERVER_PID:-.perf-cache/server.pid}"
collab_log="${PERF_COLLAB_LOG:-perf-report/collab.log}"
collab_pidfile="${PERF_COLLAB_PID:-.perf-cache/collab.pid}"
collab_port="${PERF_COLLAB_PORT:-$((port + 1))}"
collab_internal_port="${PERF_COLLAB_INTERNAL_PORT:-$((port + 2))}"
files_root="${PERF_FILES_ROOT:-$(pwd)/.perf-cache/files}"
worker_log="${PERF_WORKER_LOG:-perf-report/worker.log}"
worker_pidfile="${PERF_WORKER_PID:-.perf-cache/worker.pid}"

case "${1:-}" in
    start)
        : "${DATABASE_URL:?DATABASE_URL (the seeded database) is required}"
        : "${REDIS_URL:?REDIS_URL is required}"
        : "${DATA_ENCRYPTION_KEY:?DATA_ENCRYPTION_KEY (the key the seed was written under) is required}"
        : "${AUTH_SECRET:?AUTH_SECRET is required}"
        origin="http://127.0.0.1:${port}"
        mkdir -p "$files_root/store" "$files_root/staging"
        export STORAGE_PROVIDER="${STORAGE_PROVIDER:-local}" FILE_STORAGE_PATH="${FILE_STORAGE_PATH:-$files_root/store}" \
            FILE_UPLOAD_STAGING_PATH="${FILE_UPLOAD_STAGING_PATH:-$files_root/staging}" CLAMAV_HOST="${CLAMAV_HOST:-127.0.0.1:3310}" \
            FILE_STORAGE_LOCAL_IN_PRODUCTION="${FILE_STORAGE_LOCAL_IN_PRODUCTION:-1}"
        mkdir -p "$(dirname "$log")" "$(dirname "$pidfile")" "$(dirname "$collab_log")" "$(dirname "$collab_pidfile")" "$(dirname "$worker_log")" "$(dirname "$worker_pidfile")"
        NODE_ENV=production APP_URL="$origin" NEXT_PUBLIC_APP_URL="${NEXT_PUBLIC_APP_URL:-$origin}" \
            COLLAB_PORT="$collab_port" COLLAB_INTERNAL_PORT="$collab_internal_port" RATE_LIMIT_MODE=memory LOG_LEVEL="${LOG_LEVEL:-warn}" \
            nohup node --import tsx scripts/collab.ts >"$collab_log" 2>&1 &
        echo $! >"$collab_pidfile"
        NODE_ENV=production APP_URL="$origin" NEXT_PUBLIC_APP_URL="${NEXT_PUBLIC_APP_URL:-$origin}" \
            RATE_LIMIT_MODE=memory LOG_LEVEL="${LOG_LEVEL:-warn}" \
            nohup node --import tsx scripts/worker.ts >"$worker_log" 2>&1 &
        echo $! >"$worker_pidfile"
        HOSTNAME=127.0.0.1 PORT="$port" NEXTAUTH_URL="$origin" APP_URL="$origin" \
            NEXT_PUBLIC_APP_URL="${NEXT_PUBLIC_APP_URL:-$origin}" \
            RATE_LIMIT_MODE=memory RATE_LIMIT_ENABLED=0 NEXT_TELEMETRY_DISABLED=1 LOG_LEVEL="${LOG_LEVEL:-warn}" \
            nohup node scripts/start-standalone.mjs >"$log" 2>&1 &
        echo $! >"$pidfile"
        for _ in $(seq 1 90); do
            if curl -sf "${origin}/api/readyz" >/dev/null && curl -sf "http://127.0.0.1:${collab_internal_port}/healthz" >/dev/null && kill -0 "$(cat "$worker_pidfile")" 2>/dev/null; then
                echo "serve.sh: ready on ${origin}, the collaboration server on ws://127.0.0.1:${collab_port}, the worker beside them"
                exit 0
            fi
            if ! kill -0 "$(cat "$pidfile")" 2>/dev/null; then break; fi
            sleep 1
        done
        echo "serve.sh: the server did not become ready; its log, then the collaboration server's and the worker's:" >&2
        cat "$log" >&2
        cat "$collab_log" >&2 || true
        cat "$worker_log" >&2 || true
        exit 1
        ;;
    stop)
        for f in "$pidfile" "$collab_pidfile" "$worker_pidfile"; do
            if [ -f "$f" ]; then
                kill "$(cat "$f")" 2>/dev/null || true
                rm -f "$f"
            fi
        done
        ;;
    *)
        echo "usage: scripts/perf/serve.sh start|stop" >&2
        exit 2
        ;;
esac
