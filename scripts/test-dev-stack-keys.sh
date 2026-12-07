#!/usr/bin/env bash
# The dev stack drops paid providers' keys unless DEV_REAL_PROVIDERS=1 (scripts/lib/dev-provider-keys.sh). Fake values
# only: nothing here reaches a provider.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }

WATCHED=(OPENAI_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CAL_ANTHROPIC_DIRECT_API_KEY ELEVENLABS_API_KEY GOOGLE_API_KEY
  TRANSCRIBE_REMOTE_URL TRANSCRIBE_REMOTE_TOKEN CAL_SOL_BASE_URL LIVEKIT_API_KEY CAL_STT_PROVIDER)

# Each case runs in a clean environment with fake keys, sources the helper, calls it and reports what is left.
# The script body is single-quoted on purpose: it expands in the child, not here.
# shellcheck disable=SC2016
run_case() {
  env -i PATH="$PATH" HOME="${HOME:-/}" ROOT="$ROOT" WATCHED="${WATCHED[*]}" "$@" bash -c '
    set -euo pipefail
    source "$ROOT/scripts/lib/dev-provider-keys.sh"
    drop_provider_keys
    for name in $WATCHED; do
      if [[ -n "${!name+set}" ]]; then echo "left $name"; fi
    done
  '
}

keys=(OPENAI_API_KEY=fake-openai-value ANTHROPIC_API_KEY=fake-anthropic-value ANTHROPIC_AUTH_TOKEN=fake-token-value
  CAL_ANTHROPIC_DIRECT_API_KEY=fake-direct-value ELEVENLABS_API_KEY=fake-eleven-value GOOGLE_API_KEY=fake-google-value
  TRANSCRIBE_REMOTE_URL=http://fake-gpu-value TRANSCRIBE_REMOTE_TOKEN=fake-gpu-token-value CAL_SOL_BASE_URL=http://fake-sol-value
  LIVEKIT_API_KEY=fake-livekit-value CAL_STT_PROVIDER=fake)
paid=(OPENAI_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CAL_ANTHROPIC_DIRECT_API_KEY ELEVENLABS_API_KEY GOOGLE_API_KEY
  TRANSCRIBE_REMOTE_URL TRANSCRIBE_REMOTE_TOKEN CAL_SOL_BASE_URL)

# 0. dev-stack.sh really calls the helper, before it starts the server.
call=$(grep -n '^drop_provider_keys$' "$ROOT/scripts/dev-stack.sh" | cut -d: -f1 | head -1 || true)
start=$(grep -n 'nohup nice pnpm exec tsx src/main.ts' "$ROOT/scripts/dev-stack.sh" | cut -d: -f1 | head -1 || true)
[[ -n "$call" && -n "$start" && "$call" -lt "$start" ]] || fail 'dev-stack.sh does not call drop_provider_keys before starting the server'

# 1. By default every paid key is dropped (the Sol fallback with the Anthropic key, the remote recogniser's address with its
#    token); LiveKit's key and other settings stay; one line names the dropped ones, no values.
out=$(run_case "${keys[@]}")
for name in "${paid[@]}"; do
  grep -qw "left $name" <<<"$out" && fail "$name reached the server"
  grep '^dev-stack: ' <<<"$out" | grep -qw "$name" || fail "$name not named in the notice"
done
grep -qw 'left LIVEKIT_API_KEY' <<<"$out" || fail 'LiveKit key was dropped'
grep -qw 'left CAL_STT_PROVIDER' <<<"$out" || fail 'a non-key setting was dropped'
grep -q 'fake-[a-z-]*value' <<<"$out" && fail 'a key value was printed'
[[ $(grep -c '^dev-stack: ' <<<"$out") == 1 ]] || fail 'expected exactly one notice line'

# 2. The Sol fallback stays when no Anthropic key is dropped (it is only taken out with the key it needs).
out=$(run_case CAL_SOL_BASE_URL=http://fake-sol-value)
grep -qw 'left CAL_SOL_BASE_URL' <<<"$out" || fail 'Sol fallback dropped without an Anthropic key'

# 3. DEV_REAL_PROVIDERS=1 keeps every key and prints nothing.
out=$(run_case "${keys[@]}" DEV_REAL_PROVIDERS=1)
for name in "${paid[@]}" LIVEKIT_API_KEY; do
  grep -qw "left $name" <<<"$out" || fail "$name dropped although DEV_REAL_PROVIDERS=1"
done
grep -q '^dev-stack: ' <<<"$out" && fail 'notice printed although nothing was dropped'

# 4. No keys at all: nothing dropped, nothing printed.
out=$(run_case CAL_STT_PROVIDER=fake)
grep -q '^dev-stack: ' <<<"$out" && fail 'notice printed with no keys'

echo "dev-stack provider keys: 5 cases pass"
