#!/usr/bin/env bash
# The dev stack drops paid providers' keys unless DEV_REAL_PROVIDERS=1 (scripts/lib/dev-provider-keys.sh). Fake values
# only: nothing here reaches a provider.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }

# Each case runs in a clean environment with fake keys, sources the helper, calls it and reports what is left.
# The script body is single-quoted on purpose: it expands in the child, not here.
# shellcheck disable=SC2016
run_case() {
  env -i PATH="$PATH" HOME="${HOME:-/}" ROOT="$ROOT" "$@" bash -c '
    set -euo pipefail
    source "$ROOT/scripts/lib/dev-provider-keys.sh"
    drop_provider_keys
    for name in OPENAI_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CAL_ANTHROPIC_DIRECT_API_KEY ELEVENLABS_API_KEY GOOGLE_API_KEY LIVEKIT_API_KEY CAL_STT_PROVIDER; do
      if [[ -n "${!name+set}" ]]; then echo "left $name"; fi
    done
  '
}

keys=(OPENAI_API_KEY=fake-openai-value ANTHROPIC_API_KEY=fake-anthropic-value ANTHROPIC_AUTH_TOKEN=fake-token-value
  CAL_ANTHROPIC_DIRECT_API_KEY=fake-direct-value ELEVENLABS_API_KEY=fake-eleven-value GOOGLE_API_KEY=fake-google-value
  LIVEKIT_API_KEY=fake-livekit-value CAL_STT_PROVIDER=fake)

# 1. By default every paid key is dropped; LiveKit's key and other settings stay; one line names the dropped ones, no values.
out=$(run_case "${keys[@]}")
for name in OPENAI_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CAL_ANTHROPIC_DIRECT_API_KEY ELEVENLABS_API_KEY GOOGLE_API_KEY; do
  grep -q "left $name" <<<"$out" && fail "$name reached the server"
  grep -q "^dev-stack: .*$name" <<<"$out" || fail "$name not named in the notice"
done
grep -q 'left LIVEKIT_API_KEY' <<<"$out" || fail 'LiveKit key was dropped'
grep -q 'left CAL_STT_PROVIDER' <<<"$out" || fail 'a non-key setting was dropped'
grep -q 'fake-.*-value' <<<"$out" && fail 'a key value was printed'
[[ $(grep -c '^dev-stack: ' <<<"$out") == 1 ]] || fail 'expected exactly one notice line'

# 2. DEV_REAL_PROVIDERS=1 keeps every key and prints nothing.
out=$(run_case "${keys[@]}" DEV_REAL_PROVIDERS=1)
for name in OPENAI_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CAL_ANTHROPIC_DIRECT_API_KEY ELEVENLABS_API_KEY GOOGLE_API_KEY LIVEKIT_API_KEY; do
  grep -q "left $name" <<<"$out" || fail "$name dropped although DEV_REAL_PROVIDERS=1"
done
grep -q '^dev-stack: ' <<<"$out" && fail 'notice printed although nothing was dropped'

# 3. No keys at all: nothing dropped, nothing printed.
out=$(run_case CAL_STT_PROVIDER=fake)
grep -q '^dev-stack: ' <<<"$out" && fail 'notice printed with no keys'

echo "dev-stack provider keys: 3 cases pass"
