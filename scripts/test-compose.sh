#!/usr/bin/env bash
# deploy/compose.yaml renders with minimal settings (standalone and host-proxy) and rejects any
# retired upstream-cookie setting before Compose touches the host, without printing its value.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }

render() {
  env -i PATH="$PATH" HOME="${HOME:-/}" "$@" \
    docker compose -f "$ROOT/deploy/compose.yaml" --env-file /dev/null config
}

render_host_proxy() {
  env -i PATH="$PATH" HOME="${HOME:-/}" "$@" \
    docker compose -f "$ROOT/deploy/compose.yaml" -f "$ROOT/deploy/compose.host-proxy.yaml" --env-file /dev/null config
}

RETIRED=(
  BOOKCLUB_UPSTREAM_JWT_SECRET
  BOOKCLUB_UPSTREAM_JWT_ISSUER
  BOOKCLUB_UPSTREAM_JWT_AUDIENCE
  BOOKCLUB_UPSTREAM_COOKIE
  BOOKCLUB_UPSTREAM_LOGIN_URL
)

# 1. Standalone deploy/compose.yaml renders with only the two required settings.
out=$(render BOOKCLUB_HOST=books.example.org BOOKCLUB_TLS=internal)
grep -q 'PUBLIC_ORIGIN: https://books.example.org$' <<<"$out" || fail 'PUBLIC_ORIGIN missing or malformed'
grep -q 'privileged: true' <<<"$out" && fail 'app must never be privileged'

# 2. Optional public port renders cleanly too.
out=$(render BOOKCLUB_HOST=books.example.org BOOKCLUB_TLS=internal BOOKCLUB_PUBLIC_PORT=8443)
grep -q 'PUBLIC_ORIGIN: https://books.example.org:8443$' <<<"$out" || fail 'BOOKCLUB_PUBLIC_PORT did not apply'

# 3. Host-proxy pair renders when its proxy key is set.
render_host_proxy BOOKCLUB_HOST=books.example.org BOOKCLUB_TLS=internal BOOKCLUB_TRUST_PROXY_KEY=proxy-key >/dev/null

# 4. Empty retired settings are tolerated (same as unset).
empty_args=(BOOKCLUB_HOST=books.example.org BOOKCLUB_TLS=internal)
for name in "${RETIRED[@]}"; do empty_args+=("${name}="); done
render "${empty_args[@]}" >/dev/null

# 5. Each retired setting stops Compose with a message naming it and never prints its value.
for name in "${RETIRED[@]}"; do
  secret="retired-secret-value-${name}"
  if err=$(render BOOKCLUB_HOST=books.example.org BOOKCLUB_TLS=internal "${name}=${secret}" 2>&1); then
    fail "$name was accepted instead of stopping Compose"
  fi
  grep -qw "$name" <<<"$err" || fail "error for $name did not name it: $err"
  grep -q "$secret" <<<"$err" && fail "error for $name printed its value: $err"
done

# 6. Host-proxy pair also rejects a retired setting.
if err=$(render_host_proxy BOOKCLUB_HOST=books.example.org BOOKCLUB_TLS=internal BOOKCLUB_TRUST_PROXY_KEY=proxy-key BOOKCLUB_UPSTREAM_JWT_SECRET=secret-value 2>&1); then
  fail 'host-proxy compose accepted BOOKCLUB_UPSTREAM_JWT_SECRET'
fi
grep -qw 'BOOKCLUB_UPSTREAM_JWT_SECRET' <<<"$err" || fail "host-proxy error did not name variable: $err"
grep -q 'secret-value' <<<"$err" && fail "host-proxy error printed value: $err"

# 7. The shipped .env.example renders directly with the documented command.
env -i PATH="$PATH" HOME="${HOME:-/}" \
  docker compose -f "$ROOT/deploy/compose.yaml" --env-file "$ROOT/deploy/.env.example" config >/dev/null

echo "deploy compose guard: 7 cases pass (5 retired settings checked)"
