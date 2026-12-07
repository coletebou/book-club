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
# Two profiles:
# - Capped (the default): one server/EPUB/mobile fork, two web forks and two shared threads, sized
#   for a 1 GiB job. It is used off CI (a developer machine shared with other work), under a cgroup
#   below 4 GiB, and whenever TEST_CI_LOW_MEM=1. The runner's own processes take about 200 MB of
#   that cgroup, so no test file may come near 800 MB. Three settings that leave every app limit
#   as it is keep the heaviest under ~650 MB:
#   - two libuv threads: each sign-in checked against the 128 MB scrypt hash (N=2^17, r=8, also
#     the dummy hash for unknown emails) holds its memory on a pool thread, and the sign-in limit
#     tests fire them at once: 758 -> 507 MB for security.test.ts;
#   - two glibc malloc arenas instead of eight per core: freed worker-thread memory goes back
#     instead of staying resident;
#   - a 4 MiB semi-space for every isolate's young generation (the app's workers set only
#     old-generation limits, so this replaces none of them). These two: 815 -> 641 MB for
#     readalong-limits.test.ts, a 400,000-word transcript read and lined up in worker threads.
# - Scaled: on CI with 4 GiB or more (GitHub-hosted ubuntu-latest: 4 vCPUs, 16 GiB), or when
#   TEST_CI_WORKERS is set, every suite gets that many workers (CPU count, at most 4, by default).
#   apps/server/vitest.config.ts keeps its 4 timing-sensitive responsiveness files serial in a
#   groupOrder: 1 project.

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
elif [[ -z "${CI:-}" && -z "${TEST_CI_WORKERS:-}" ]]; then
  # A host's total memory says nothing about what other work on it is using.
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
