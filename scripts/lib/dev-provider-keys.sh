# shellcheck shell=bash
# Sourced by scripts/dev-stack.sh. A local stack started for tests or a demo must not spend money on a provider
# key it happened to inherit from the shell, so unless DEV_REAL_PROVIDERS=1 the paid providers' keys are taken
# out of the environment before the server starts, and one line names what was dropped (names only, never values).
# LiveKit's key stays: it is the local media server's, not a paid provider's.

# drop_provider_keys: unset every exported *_API_KEY (except LIVEKIT_API_KEY) and ANTHROPIC_AUTH_TOKEN, unless
# DEV_REAL_PROVIDERS=1. Prints one line naming the dropped variables when there were any.
drop_provider_keys() {
  [[ "${DEV_REAL_PROVIDERS:-0}" == 1 ]] && return 0
  local name
  local -a dropped=()
  while IFS= read -r name; do
    case "$name" in
      LIVEKIT_API_KEY) ;;
      *_API_KEY | ANTHROPIC_AUTH_TOKEN) dropped+=("$name") ;;
    esac
  done < <(compgen -e)
  ((${#dropped[@]} == 0)) && return 0
  for name in "${dropped[@]}"; do unset "$name"; done
  echo "dev-stack: real provider keys not passed to the server (DEV_REAL_PROVIDERS=1 keeps them): ${dropped[*]}"
}
