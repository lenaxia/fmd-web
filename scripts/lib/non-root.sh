# Sourced by scripts/e2e.sh (and scripts/test/non-root.test.ts).
#
# uid_is_non_root RAW — succeeds only when RAW is a numeric uid other than
# 0. RAW may carry the padding `ps -o uid=` emits ("    0"); leading and
# trailing whitespace is trimmed and the rest compared as a NUMBER, so "0",
# "   0" and "00" are all root. Empty or non-numeric input is not proof of
# non-root and fails too.
uid_is_non_root() {
  local uid
  uid=$(uid_trim "$1")
  [[ "$uid" =~ ^[0-9]+$ ]] || return 1
  (( 10#$uid != 0 ))
}

# Normalized form of the same value, for log lines ("    0" → "0").
uid_trim() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  printf '%s' "$v"
}
