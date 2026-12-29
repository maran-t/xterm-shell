# Non-intrusive OSC 633 shell integration for Orbit xterm-web
# Preserves login-shell startup (/etc/profile, ~/.profile, ~/.bashrc) and PS1.

if [ -n "${__ORBIT_SHELL_INTEGRATION:-}" ]; then
  return 0
fi
__ORBIT_SHELL_INTEGRATION=1

# Load standard login-shell environment (since --rcfile skips -l)
if [ -r /etc/profile ]; then
  # shellcheck disable=SC1091
  source /etc/profile
fi
if [ -r "$HOME/.bash_profile" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.bash_profile"
elif [ -r "$HOME/.bash_login" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.bash_login"
elif [ -r "$HOME/.profile" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.profile"
fi

# Only attach hooks in interactive shells
case $- in
  *i*) ;;
  *) return 0 ;;
esac

__orbit_ready=0
__orbit_ran=0
__orbit_in_precmd=1
__orbit_last_exit=0

__orbit_debug() {
  [ "${__orbit_in_precmd:-1}" = "1" ] && return
  if [ "${__orbit_ran:-0}" = "0" ]; then
    __orbit_ran=1
    local cmd="${BASH_COMMAND:-}"
    local h=""
    h="$(HISTTIMEFORMAT= builtin history 1 2>/dev/null)" || true
    if [[ "$h" =~ ^[[:space:]]*[0-9]+\*?[[:space:]]+(.*)$ ]]; then
      h="${BASH_REMATCH[1]}"
      [ -n "$h" ] && cmd="$h"
    fi
    # Strip OSC terminators and control characters so payload stays well-formed
    cmd="${cmd//$'\x07'/ }"
    cmd="${cmd//$'\x1b'/ }"
    cmd="${cmd//$'\r'/ }"
    cmd="${cmd//$'\n'/ ; }"
    cmd="${cmd:0:500}"
    printf '\033]633;E;%s\007\033]633;C\007' "$cmd"
  fi
}

__orbit_precmd() {
  __orbit_last_exit=$?
  __orbit_in_precmd=1
  if [ "${__orbit_ready:-0}" = "1" ] && [ "${__orbit_ran:-0}" = "1" ]; then
    printf '\033]633;D;%d\007' "$__orbit_last_exit"
  fi
  __orbit_ran=0
  __orbit_ready=1
  if [[ "${PS1:-}" != *'633;A'* ]]; then
    PS1="\[\e]633;A\a\]${PS1:-}"
  fi
  return "$__orbit_last_exit"
}

__orbit_prompt_done() {
  __orbit_in_precmd=0
  return "$__orbit_last_exit"
}

if [ -z "${PROMPT_COMMAND:-}" ]; then
  PROMPT_COMMAND='__orbit_precmd; __orbit_prompt_done'
elif [[ "${PROMPT_COMMAND}" != *"__orbit_precmd"* ]]; then
  if declare -p PROMPT_COMMAND 2>/dev/null | grep -q '^declare -a'; then
    PROMPT_COMMAND=(__orbit_precmd "${PROMPT_COMMAND[@]}" __orbit_prompt_done)
  else
    PROMPT_COMMAND="__orbit_precmd; ${PROMPT_COMMAND}; __orbit_prompt_done"
  fi
fi

trap '__orbit_debug' DEBUG
