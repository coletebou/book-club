#!/usr/bin/env bash
# All non-E2E suites, in fresh processes and one package at a time.
set -euo pipefail
cd "$(dirname "$0")/.."
# No old-generation flag may reach a test fork. On Node 24 any process-wide old-space flag
# (NODE_OPTIONS or the command line) replaces the `resourceLimits` of every Worker the process
# starts, even one with `execArgv: []`: a Worker asking for 32 MiB got 280 MiB under
# --max-old-space-size=256. The server's work-limit tests depend on those limits
# (test/worker-limits.test.ts fails fast if they are overridden). Forks size their old generation
# from the runner's cgroup instead. Vitest hands none of its own flags to its forks, so capping the
# coordinator is safe. No resident package manager during the large fixtures.
#
# Memory/worker sizing:
# - On 1 GiB cgroup runners (TEST_CI_LOW_MEM=1 or < 4 GiB available), keep the tight 1-2 worker
#   profile with UV_THREADPOOL_SIZE=2 and MALLOC_ARENA_MAX=2 so no file exceeds ~650 MB inside the
#   1 GiB cgroup.
# - On larger runners (such as GitHub-hosted ubuntu-latest: 4 vCPUs, 16 GiB RAM), scale workers up
#   to CPU count (capped at 4, or TEST_CI_WORKERS). apps/server/vitest.config.ts already isolates
#   the 4 timing-sensitive responsiveness files in a serial groupOrder: 1 project.

avail_mib() {
  local cg_limit="" host_kib="" host_bytes=""
  if [[ -r /sys/fs/cgroup/memory.max ]]; then
    cg_limit="$(cat /sys/fs/cgroup/memory.max 2>/dev/null || true)"
  fi
  if [[ "$cg_limit" =~ ^[0-9]+$ ]]; then
    echo $((cg_limit / 1048576))
    return
  fi
  if [[ -r /proc/meminfo ]]; then
    host_kib="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || true)"
    if [[ "$host_kib" =~ ^[0-9]+$ ]]; then
      echo $((host_kib / 1024))
      return
    fi
  fi
  if command -v sysctl >/dev/null 2>&1; then
    host_bytes="$(sysctl -n hw.memsize 2>/dev/null || true)"
    if [[ "$host_bytes" =~ ^[0-9]+$ ]]; then
      echo $((host_bytes / 1048576))
      return
    fi
  fi
  echo 1024
}

mem_mib="$(avail_mib)"
low_mem=0
if [[ "${TEST_CI_LOW_MEM:-0}" == 1 ]] || (( mem_mib < 4096 )); then
  low_mem=1
fi

if (( low_mem )); then
  export UV_THREADPOOL_SIZE=2 MALLOC_ARENA_MAX=2 NODE_OPTIONS=--max-semi-space-size=4
  coord_heap=128
  w_shared=2 w_epub=1 w_web=2 w_mobile=1 w_server=1
else
  # Keep NODE_OPTIONS free of --max-old-space-size so Worker resourceLimits stay intact,
  # and leave the young-generation semi-space at V8's default (4 MiB caused extra GC in web).
  unset NODE_OPTIONS
  workers="${TEST_CI_WORKERS:-}"
  if ! [[ "$workers" =~ ^[1-9][0-9]*$ ]]; then
    workers="$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)"
    [[ "$workers" =~ ^[1-9][0-9]*$ ]] || workers=2
    (( workers <= 4 )) || workers=4
  fi
  coord_heap=256
  w_shared="$workers" w_epub="$workers" w_web="$workers" w_mobile="$workers" w_server="$workers"
fi

# Each package's vitest.config.ts chooses its pool (forks everywhere but packages/shared's threads).
run_suite() {
  local directory=$1 workers=$2; shift 2
  (cd "$directory" && node --max-old-space-size="$coord_heap" ../../node_modules/vitest/vitest.mjs run \
    --maxWorkers="$workers" "$@")
}
run_suite packages/shared "$w_shared"
run_suite packages/epub "$w_epub"
run_suite apps/web "$w_web"
run_suite apps/mobile "$w_mobile"
run_suite apps/server "$w_server" --testTimeout=90000
