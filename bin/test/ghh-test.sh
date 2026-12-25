#!/usr/bin/env bash
# ghh contract and concurrent identity tests.

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
CLI="$(CDPATH='' cd "$SCRIPT_DIR/.." && pwd -P)/ghh"
TEST_DIR="$(mktemp -d)"
FAKE_BIN="$TEST_DIR/bin"
PASSED=0
FAILED=0
SKIPPED=0

cleanup() {
  rm -rf "$TEST_DIR"
}
trap cleanup EXIT

# Every ghh call in this file remembers accounts here, never in the real cache.
export XDG_CACHE_HOME="$TEST_DIR/shared-cache"
unset GHH_VERIFY GHH_VERIFIED_RUN GHH_VERIFIED_ACCOUNT GHH_GH_BIN GHH_DEPTH

pass() {
  echo "ok - $1"
  PASSED=$((PASSED + 1))
}

fail() {
  echo "not ok - $1"
  echo "  $2"
  FAILED=$((FAILED + 1))
}

skip() {
  echo "skip - $1"
  SKIPPED=$((SKIPPED + 1))
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local name="$3"

  if grep -Fq -- "$needle" <<< "$haystack"; then
    pass "$name"
  else
    fail "$name" "missing: $needle"
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  local name="$3"

  if grep -Fq -- "$needle" <<< "$haystack"; then
    fail "$name" "unexpected: $needle"
  else
    pass "$name"
  fi
}

assert_equals() {
  local expected="$1"
  local actual="$2"
  local name="$3"

  if [[ "$expected" == "$actual" ]]; then
    pass "$name"
  else
    fail "$name" "expected '$expected', got '$actual'"
  fi
}

run_cmd() {
  local output
  local status

  set +e
  output="$("$@" 2>&1)"
  status=$?
  set -e

  printf '%s\n' "$status"
  printf '%s\n' "$output"
}

mkdir -p "$FAKE_BIN"

cat > "$FAKE_BIN/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "auth" && "${2:-}" == "token" ]]; then
  if [[ -n "${GH_TOKEN:-}" || -n "${GITHUB_TOKEN:-}" ]]; then
    echo "ambient token reached credential lookup" >&2
    exit 91
  fi
  account=""
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == "--user" ]]; then
      account="${2:-}"
      break
    fi
    shift
  done
  if [[ -n "${GHH_TEST_TOKEN:-}" ]]; then
    printf '%s\n' "$GHH_TEST_TOKEN"
    exit 0
  fi
  case "$account" in
    nathanvale|myagentdojo) printf 'token-%s\n' "$account" ;;
    *) echo "no token for $account" >&2; exit 1 ;;
  esac
  exit 0
fi

if [[ "${1:-}" == "api" && "${2:-}" == "user" ]]; then
  if [[ -n "${GHH_TEST_APILOG:-}" ]]; then
    echo "api-user" >> "$GHH_TEST_APILOG"
  fi
  if [[ -n "${GHH_TEST_LOGIN:-}" ]]; then
    printf '%s\n' "$GHH_TEST_LOGIN"
    exit 0
  fi
  case "${GHH_TEST_IDENTITY_OVERRIDE:-${GH_TOKEN:-}}" in
    token-nathanvale) echo "nathanvale" ;;
    token-myagentdojo) echo "myagentdojo" ;;
    *) echo "unknown identity" >&2; exit 1 ;;
  esac
  exit 0
fi

if [[ "${1:-}" == "auth" && "${2:-}" == "switch" ]]; then
  echo "global auth switch called" >&2
  exit 92
fi

if [[ -n "${GHH_TEST_ENVLOG:-}" ]]; then
  env > "$GHH_TEST_ENVLOG"
fi
printf '%s|%s|%s\n' "${GH_TOKEN:-missing}" "${GH_PROMPT_DISABLED:-missing}" "$*" >> "${GHH_TEST_LOG:?}"
printf 'forwarded:%s\n' "$*"
exit "${GHH_TEST_FORWARD_STATUS:-0}"
EOF
chmod +x "$FAKE_BIN/gh"

help_output="$($CLI --help)"
assert_contains "$help_output" "ghh check --account <login>" "help discovers check"
assert_contains "$help_output" "ghh exec --account <login> -- <gh arguments...>" "help discovers exec"
assert_contains "$help_output" "Never changes the active gh account" "help explains concurrency"
assert_contains "$help_output" "ghh check --account nathanvale --json" "help includes smoke command"

missing_result="$(run_cmd "$CLI" check)"
missing_status="$(sed -n '1p' <<< "$missing_result")"
missing_output="$(sed -n '2,$p' <<< "$missing_result")"
assert_equals "64" "$missing_status" "missing account exits 64"
assert_contains "$missing_output" "--account is required" "missing account explains repair"

check_json="$(PATH="$FAKE_BIN:$PATH" "$CLI" check --account nathanvale --json)"
assert_equals "ok" "$(jq -r '.status' <<< "$check_json")" "check json reports success"
assert_equals "nathanvale" "$(jq -r '.account' <<< "$check_json")" "check json reports verified account"
assert_equals "read" "$(jq -r '.side_effect' <<< "$check_json")" "check json declares read-only stance"
assert_equals "true" "$(jq -r '.retry_safe' <<< "$check_json")" "check json declares safe retry"
assert_equals "true" "$(jq -r '.run_id | length > 0' <<< "$check_json")" "check json includes run correlation"
assert_not_contains "$check_json" "token-nathanvale" "check json redacts token"

unknown_result="$(PATH="$FAKE_BIN:$PATH" run_cmd "$CLI" check --account unknown --json)"
unknown_status="$(sed -n '1p' <<< "$unknown_result")"
unknown_output="$(sed -n '2,$p' <<< "$unknown_result")"
assert_equals "69" "$unknown_status" "unknown account exits 69"
assert_contains "$unknown_output" '"category":"account_unavailable"' "unknown account is structured"
assert_not_contains "$unknown_output" "token-" "unknown account output contains no token"

mismatch_result="$(PATH="$FAKE_BIN:$PATH" GHH_TEST_IDENTITY_OVERRIDE=token-myagentdojo run_cmd "$CLI" check --account nathanvale --json)"
mismatch_status="$(sed -n '1p' <<< "$mismatch_result")"
mismatch_output="$(sed -n '2,$p' <<< "$mismatch_result")"
assert_equals "70" "$mismatch_status" "identity mismatch exits 70"
assert_contains "$mismatch_output" '"category":"identity_mismatch"' "identity mismatch is structured"
assert_contains "$mismatch_output" '"actual":"myagentdojo"' "identity mismatch reports actual login"
assert_not_contains "$mismatch_output" "token-" "identity mismatch output contains no token"

# Each exec and run case below has its own empty cache, so none skips the live
# check because an earlier case was remembered. OLDER_CASES names them, and the
# end of this section counts their live checks.
OLDER_CASES="personal agent forward run-status override standing"
for older_case in $OLDER_CASES; do
  mkdir -p "$TEST_DIR/older-$older_case"
done

personal_log="$TEST_DIR/personal.log"
agent_log="$TEST_DIR/agent.log"
PATH="$FAKE_BIN:$PATH" GH_TOKEN=ambient GHH_TEST_LOG="$personal_log" \
  XDG_CACHE_HOME="$TEST_DIR/older-personal/cache" GHH_TEST_APILOG="$TEST_DIR/older-personal/api" \
  "$CLI" exec --account nathanvale -- pr view 305 > "$TEST_DIR/personal.out" &
personal_pid=$!
PATH="$FAKE_BIN:$PATH" GH_TOKEN=ambient GHH_TEST_LOG="$agent_log" \
  XDG_CACHE_HOME="$TEST_DIR/older-agent/cache" GHH_TEST_APILOG="$TEST_DIR/older-agent/api" \
  "$CLI" exec --account myagentdojo -- issue list -R myagentdojo/example > "$TEST_DIR/agent.out" &
agent_pid=$!
wait "$personal_pid"
wait "$agent_pid"

assert_equals "token-nathanvale|1|pr view 305" "$(< "$personal_log")" "personal process receives only personal token"
assert_equals "token-myagentdojo|1|issue list -R myagentdojo/example" "$(< "$agent_log")" "agent process receives only agent token"
assert_contains "$(< "$TEST_DIR/personal.out")" "forwarded:pr view 305" "personal stdout passes through"
assert_contains "$(< "$TEST_DIR/agent.out")" "forwarded:issue list" "agent stdout passes through"

forward_log="$TEST_DIR/forward.log"
forward_result="$(PATH="$FAKE_BIN:$PATH" GHH_TEST_LOG="$forward_log" GHH_TEST_FORWARD_STATUS=17 \
  XDG_CACHE_HOME="$TEST_DIR/older-forward/cache" GHH_TEST_APILOG="$TEST_DIR/older-forward/api" \
  run_cmd "$CLI" exec --account nathanvale -- pr edit 305)"
forward_status="$(sed -n '1p' <<< "$forward_result")"
forward_output="$(sed -n '2,$p' <<< "$forward_result")"
assert_equals "17" "$forward_status" "exec preserves gh exit status"
assert_contains "$forward_output" "forwarded:pr edit 305" "exec preserves gh output"
assert_contains "$forward_output" "run_id=" "exec failure includes run correlation"
assert_contains "$forward_output" "retry depends on the forwarded gh command" "exec failure states retry boundary"
assert_not_contains "$forward_output" "token-nathanvale" "exec failure output contains no token"

# --- gh routing: shim-aware resolution, child routing, recursion bound -------
#
# Production consumer: a repository-owned script that calls bare `gh` and cannot
# be edited (for example my-second-brain-plugin scripts/repository-readiness.ts,
# which spawns ["gh", ...args]). Machine policy requires those calls to reach gh
# with an explicitly selected account. The only way to route them is a `gh` shim
# first on PATH, which is exactly what makes ghh call itself.

assert_at_most() {
  local ceiling="$1"
  local actual="$2"
  local name="$3"

  if [[ "$actual" =~ ^[0-9]+$ ]] && (( actual <= ceiling )); then
    pass "$name"
  else
    fail "$name" "expected at most $ceiling, got '$actual'"
  fi
}

assert_contains "$help_output" "ghh run --account <login> -- <command> [arguments...]" "help discovers run"
assert_contains "$help_output" "71   gh routing is recursive" "help documents the recursion exit code"
assert_contains "$help_output" "GHH_GH_BIN" "help documents the real-gh override"

# A PATH with no dotfiles bin directory. Routing that survives here proves the
# shim reaches ghh by absolute path rather than through PATH lookup, which is
# the restricted-PATH failure this repair exists to close.
RESTRICTED_PATH="$FAKE_BIN:/usr/bin:/bin"

run_log="$TEST_DIR/run.log"
cat > "$TEST_DIR/child.sh" <<'CHILD'
#!/usr/bin/env bash
set -euo pipefail
dirname "$(command -v gh)" > "$GHH_TEST_SHIMDIR"
cat "$(command -v gh)" > "$GHH_TEST_SHIMCOPY"
printf 'child-gh-token:%s\n' "${GH_TOKEN:-unset}"
printf 'child-github-token:%s\n' "${GITHUB_TOKEN:-unset}"
gh api rate_limit
gh pr view 34
gh issue list
CHILD
chmod +x "$TEST_DIR/child.sh"

# Its own empty cache, so the count below is the run's own live check.
run_result="$(PATH="$RESTRICTED_PATH" GH_TOKEN=ambient GITHUB_TOKEN=ambient \
  XDG_CACHE_HOME="$TEST_DIR/run-cache" \
  GHH_TEST_LOG="$run_log" GHH_TEST_APILOG="$TEST_DIR/apiuser.log" \
  GHH_TEST_SHIMDIR="$TEST_DIR/shimdir" GHH_TEST_SHIMCOPY="$TEST_DIR/shimcopy" \
  run_cmd "$CLI" run --account myagentdojo -- "$TEST_DIR/child.sh")"
run_status="$(sed -n '1p' <<< "$run_result")"
run_output="$(sed -n '2,$p' <<< "$run_result")"

assert_equals "0" "$run_status" "run exits zero when the child succeeds"
assert_equals "token-myagentdojo|1|api rate_limit
token-myagentdojo|1|pr view 34
token-myagentdojo|1|issue list" "$(< "$run_log")" "every bare gh call in the child reaches gh with the selected token"
assert_contains "$run_output" "forwarded:pr view 34" "run passes child stdout through"
assert_contains "$run_output" "child-gh-token:unset" "run withholds GH_TOKEN from the child tree"
assert_contains "$run_output" "child-github-token:unset" "run withholds GITHUB_TOKEN from the child tree"
assert_not_contains "$run_output" "token-myagentdojo" "run output contains no token"

# Three routed gh calls, one identity round trip. Without the per-run mark, a
# script making many gh calls pays one gh api user call for each of them.
assert_equals "1" "$(wc -l < "$TEST_DIR/apiuser.log" | tr -d ' ')" "run verifies the account once for the whole child tree"

shim_dir="$(< "$TEST_DIR/shimdir")"
assert_contains "$shim_dir" "ghh-shim." "run puts its own shim first on the child PATH"
if [[ -e "$shim_dir" ]]; then
  fail "run removes the shim directory when the child exits" "still present: $shim_dir"
else
  pass "run removes the shim directory when the child exits"
fi

status_log="$TEST_DIR/run-status.log"
run_fail_result="$(PATH="$RESTRICTED_PATH" GHH_TEST_LOG="$status_log" \
  XDG_CACHE_HOME="$TEST_DIR/older-run-status/cache" GHH_TEST_APILOG="$TEST_DIR/older-run-status/api" \
  run_cmd "$CLI" run --account nathanvale -- /usr/bin/env bash -c 'exit 23')"
assert_equals "23" "$(sed -n '1p' <<< "$run_fail_result")" "run preserves the child exit status"
assert_contains "$(sed -n '2,$p' <<< "$run_fail_result")" "retry depends on the child command" "run failure states retry boundary"

run_usage_result="$(run_cmd "$CLI" run --account nathanvale)"
assert_equals "64" "$(sed -n '1p' <<< "$run_usage_result")" "run without a command exits 64"
assert_contains "$(sed -n '2,$p' <<< "$run_usage_result")" "A command is required after --" "run without a command explains repair"

run_account_result="$(run_cmd "$CLI" run -- /usr/bin/true)"
assert_equals "64" "$(sed -n '1p' <<< "$run_account_result")" "run without an account exits 64"

# GHH_GH_BIN is the documented escape hatch for a PATH that ghh cannot clean.
override_log="$TEST_DIR/override.log"
override_result="$(PATH="/usr/bin:/bin" GHH_GH_BIN="$FAKE_BIN/gh" GHH_TEST_LOG="$override_log" \
  XDG_CACHE_HOME="$TEST_DIR/older-override/cache" GHH_TEST_APILOG="$TEST_DIR/older-override/api" \
  run_cmd "$CLI" exec --account nathanvale -- pr view 305)"
assert_equals "0" "$(sed -n '1p' <<< "$override_result")" "GHH_GH_BIN resolves gh when PATH holds none"
assert_equals "token-nathanvale|1|pr view 305" "$(< "$override_log")" "GHH_GH_BIN forwards to the named binary"

override_bad_result="$(PATH="$FAKE_BIN:$PATH" GHH_GH_BIN="$TEST_DIR/absent-gh" run_cmd "$CLI" check --account nathanvale)"
assert_equals "69" "$(sed -n '1p' <<< "$override_bad_result")" "an unusable GHH_GH_BIN exits 69"
assert_contains "$(sed -n '2,$p' <<< "$override_bad_result")" "GHH_GH_BIN is not an executable gh binary" "an unusable GHH_GH_BIN explains repair"

# A foreign wrapper carries no ghh marker, so resolution cannot skip it. The
# claim here is that the loop is bounded and named, not that it never starts.
# The wrapper caps itself at 20 so a lost depth guard fails these rows instead
# of forking until the process table is exhausted.
FOREIGN_BIN="$TEST_DIR/foreign"
FOREIGN_COUNT="$TEST_DIR/foreign.count"
mkdir -p "$FOREIGN_BIN"
echo 0 > "$FOREIGN_COUNT"
cat > "$FOREIGN_BIN/gh" <<FOREIGN
#!/usr/bin/env bash
set -euo pipefail
count=\$(( \$(cat "$FOREIGN_COUNT") + 1 ))
echo "\$count" > "$FOREIGN_COUNT"
if (( count > 20 )); then
  echo "foreign wrapper safety cap reached" >&2
  exit 99
fi
exec "$CLI" exec --account nathanvale -- "\$@"
FOREIGN
chmod +x "$FOREIGN_BIN/gh"

foreign_log="$TEST_DIR/foreign.log"
foreign_result="$(PATH="$FOREIGN_BIN:$FAKE_BIN:/usr/bin:/bin" GHH_TEST_LOG="$foreign_log" \
  XDG_CACHE_HOME="$TEST_DIR/foreign-cache" \
  run_cmd "$CLI" exec --account nathanvale -- api rate_limit)"
foreign_status="$(sed -n '1p' <<< "$foreign_result")"
foreign_output="$(sed -n '2,$p' <<< "$foreign_result")"
foreign_count="$(< "$FOREIGN_COUNT")"

assert_equals "71" "$foreign_status" "a foreign gh wrapper that calls ghh back exits 71"
assert_contains "$foreign_output" "routes back into ghh" "recursive routing names the cause"
assert_contains "$foreign_output" "Set GHH_GH_BIN to the real gh binary" "recursive routing names the repair"
assert_at_most 12 "$foreign_count" "recursive routing is bounded well below the wrapper safety cap"
assert_not_contains "$foreign_output" "token-nathanvale" "recursive routing output contains no token"

# A ghh shim can outlive the run that wrote it, or sit on PATH because an
# operator put it there. Outside a run there is no GHH_GH_BIN to short-circuit
# resolution, so the marker is the only thing standing between ghh and itself.
# The shim used here is the one ghh wrote during the run above, so no file in
# this test restates the marker ghh writes.
STANDING_BIN="$TEST_DIR/standing"
mkdir -p "$STANDING_BIN"
cp "$TEST_DIR/shimcopy" "$STANDING_BIN/gh"
chmod +x "$STANDING_BIN/gh"

standing_log="$TEST_DIR/standing.log"
standing_result="$(PATH="$STANDING_BIN:$FAKE_BIN:/usr/bin:/bin" GHH_TEST_LOG="$standing_log" \
  XDG_CACHE_HOME="$TEST_DIR/older-standing/cache" GHH_TEST_APILOG="$TEST_DIR/older-standing/api" \
  run_cmd "$CLI" exec --account nathanvale -- pr view 305)"
assert_equals "0" "$(sed -n '1p' <<< "$standing_result")" "a standing ghh shim on PATH does not capture ghh outside a run"
assert_equals "token-nathanvale|1|pr view 305" "$(< "$standing_log")" "resolution walks past the shim to the real gh with the requested account"

for older_case in $OLDER_CASES; do
  assert_equals "api-user" "$(cat "$TEST_DIR/older-$older_case/api" 2>&1)" "the $older_case case reaches the live check once"
done

# --- remembered verification -------------------------------------------------
#
# exec and run skip `gh api user` when this token was verified as this account
# on this host in the last 24 hours. The fake gh logs one line per live check,
# so the number of lines says whether a call trusted what was remembered.

assert_contains "$help_output" "GHH_VERIFY" "help documents the live check override"
assert_contains "$help_output" "24 hours" "help documents how long a verification is remembered"
# shellcheck disable=SC2016 # the help names the variables, not their values
assert_contains "$help_output" '${XDG_CACHE_HOME:-$HOME/.cache}/nathanvale.com/ghh' "help documents where entries are"
assert_contains "$help_output" "Commands inside a ghh run rely on that run's own check" "help documents the check inside a run"

SECRET="token-nathanvale"
DAY=86400
CLOCK=1800000000
CLOCK_BIN="$TEST_DIR/clock"
mkdir -p "$CLOCK_BIN"
cat > "$CLOCK_BIN/date" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "${GHH_TEST_NOW:?}"
EOF
chmod +x "$CLOCK_BIN/date"

# Start a case with its own empty cache and logs, at the same fixed time.
begin_case() {
  CASE="$TEST_DIR/case-$1"
  CACHE="$CASE/cache"
  SUITE="$CACHE/nathanvale.com"
  STORE="$SUITE/ghh"
  NOW="$CLOCK"
  CASE_PATH="$CLOCK_BIN:$FAKE_BIN:$PATH"
  mkdir -p "$CASE"
  : > "$CASE/api"
}

# in_case [NAME=value...] <command...>: sets STATUS and OUTPUT (both streams).
in_case() {
  set +e
  OUTPUT="$(env XDG_CACHE_HOME="$CACHE" PATH="$CASE_PATH" GHH_TEST_NOW="$NOW" \
    GHH_TEST_LOG="$CASE/forward" GHH_TEST_APILOG="$CASE/api" "$@" 2>&1)"
  STATUS=$?
  set -e
}

exec_pr() {
  in_case "$@" "$CLI" exec --account nathanvale -- pr view 1
}

# Status, complete output and total live checks, compared as one result.
assert_result() {
  local live
  live="$(wc -l < "$CASE/api" | tr -d ' ')"
  assert_equals "$1" "$STATUS;$OUTPUT;live=$live" "$2"
}

# The one remembered entry; fails when there is not exactly one file.
only_entry() {
  local files
  mkdir -p "$STORE"
  files="$(find "$STORE" -type f)"
  if [[ -z "$files" || "$files" == *$'\n'* ]]; then
    fail "the case holds exactly one entry" "found: ${files:-none}"
    ENTRY="$CASE/no-entry"
    : > "$ENTRY"
    return 0
  fi
  ENTRY="$files"
}

count_files() {
  if [[ -d "$1" ]]; then
    find "$1" -type f | wc -l | tr -d ' '
  else
    echo 0
  fi
}

mode_of() {
  [[ -e "$1" ]] || { echo "missing"; return 0; }
  # shellcheck disable=SC2012 # the path is this test's own
  ls -ld "$1" | cut -c1-10
}

OK="0;forwarded:pr view 1"

begin_case repeat
exec_pr
assert_result "$OK;live=1" "a first exec verifies live"
exec_pr
assert_result "$OK;live=1" "a second exec trusts the remembered verification"
assert_equals "$SECRET|1|pr view 1
$SECRET|1|pr view 1" "$(< "$CASE/forward")" "a remembered exec forwards the same token and arguments"
in_case "$CLI" run --account nathanvale -- /usr/bin/env bash -c 'echo child'
assert_result "0;child;live=1" "run trusts what exec remembered"
in_case "$CLI" exec --account myagentdojo -- pr view 1
assert_result "$OK;live=2" "another account is verified live"
assert_equals "drwx------" "$(mode_of "$STORE")" "the store folder is private"
assert_equals "2" "$(count_files "$STORE")" "the store holds one entry per account and no temporary file"

begin_case run-first
in_case "$CLI" run --account nathanvale -- /usr/bin/env bash -c 'gh pr view 1'
assert_result "$OK;live=1" "a first run verifies live once"
exec_pr
assert_result "$OK;live=1" "exec trusts what run remembered"

begin_case entry
in_case bash -c 'umask 000; exec "$@"' _ "$CLI" exec --account nathanvale -- pr view 1
only_entry
for folder in "$CACHE" "$SUITE" "$STORE"; do
  assert_equals "drwx------" "$(mode_of "$folder")" "an open umask still gives a private ${folder#"$CASE/"} folder"
done
assert_equals "-rw-------" "$(mode_of "$ENTRY")" "an open umask still gives a private entry"
assert_equals "$CLOCK" "$(< "$ENTRY")" "the entry holds the time of the check and nothing else"
if [[ "${ENTRY##*/}" =~ ^[0-9a-f]{64}$ ]]; then
  pass "the entry is named by a SHA-256"
else
  fail "the entry is named by a SHA-256" "got: ${ENTRY##*/}"
fi

begin_case default-home
in_case HOME="$CASE/home" env -u XDG_CACHE_HOME "$CLI" exec --account nathanvale -- pr view 1
assert_equals "1" "$(count_files "$CASE/home/.cache/nathanvale.com/ghh")" "without XDG_CACHE_HOME the store is under HOME/.cache"
CACHE="relative-cache"
# From inside the case folder, so a regression writes there and is counted.
# shellcheck disable=SC2016 # the inner shell expands these
in_case HOME="$CASE/home" bash -c 'cd "$1" && shift && exec "$@"' _ "$CASE" \
  "$CLI" exec --account nathanvale -- pr view 1
assert_result "$OK;live=1" "a relative XDG_CACHE_HOME falls back to HOME/.cache"
assert_equals "0" "$(count_files "$CASE/$CACHE")" "a relative XDG_CACHE_HOME stores nothing in the working folder"

begin_case changed-token
exec_pr
exec_pr GHH_TEST_TOKEN=rotated GHH_TEST_LOGIN=nathanvale
assert_result "$OK;live=2" "a changed token is verified live"

# Joined without a delimiter, both calls would hash the same text.
begin_case delimiter
in_case GHH_TEST_TOKEN=valetoken GHH_TEST_LOGIN=nathan "$CLI" exec --account nathan -- pr view 1
in_case GHH_TEST_TOKEN=token GHH_TEST_LOGIN=nathanvale "$CLI" exec --account nathanvale -- pr view 1
assert_result "$OK;live=2" "an account and token that join to the same text stay apart"

# Age, on both sides of each boundary.
while read -r age live name; do
  begin_case "age-$age"
  exec_pr
  NOW=$((CLOCK + age))
  exec_pr
  assert_result "$OK;live=$live" "$name"
done <<EOF
0 1 an entry from this second is trusted
$DAY 1 an entry exactly 24 hours old is trusted
$((DAY + 1)) 2 an entry one second past 24 hours is verified live
-1 2 an entry from the future is verified live
EOF

begin_case renewed
exec_pr
NOW=$((CLOCK + DAY + 1))
exec_pr
NOW=$((CLOCK + DAY + DAY))
exec_pr
assert_result "$OK;live=2" "a live check after expiry is remembered again"

begin_case bad-clock
exec_pr
NOW="not-a-time"
exec_pr
assert_result "$OK;live=2" "an unreadable clock verifies live"

# Malformed entries. Each value carries the current time where it can, so only
# its shape can refuse it.
malformed_number=0
for content in '' ' ' "$CLOCK " " $CLOCK" "+$CLOCK" "-$CLOCK" "0$CLOCK" "$CLOCK.0" \
  "${CLOCK}x" "x$CLOCK" "$CLOCK"$'\n'"$CLOCK" "$CLOCK"$'\n'x "$CLOCK"$'\n' \
  "99999999999999999999$CLOCK" "NOW" "a[\$(echo injected >&2)]"; do
  malformed_number=$((malformed_number + 1))
  begin_case "malformed-$malformed_number"
  exec_pr
  only_entry
  printf '%s\n' "$content" > "$ENTRY"
  exec_pr
  assert_result "$OK;live=2" "malformed entry $malformed_number is verified live"
done
assert_equals "16" "$malformed_number" "every malformed entry ran"

# The exact bytes of an entry, as a printf format. The clock's own text is the
# control; each other row breaks one rule. The wrapped row is 2^64 plus the
# clock: 64-bit arithmetic reads it as the current time without a length bound.
while IFS='|' read -r bytes live name; do
  begin_case "bytes-$name"
  exec_pr
  only_entry
  # shellcheck disable=SC2059 # the row is the format
  printf "$bytes" > "$ENTRY"
  exec_pr
  assert_result "$OK;live=$live" "entry bytes: $name gives $live live checks"
done <<EOF
$CLOCK\\n|1|the clock and one newline
$CLOCK|2|a missing final newline
$CLOCK\\nx|2|content after the first line without a newline
18446744075509551616\\n|2|a number that wraps to the clock
\\0$CLOCK\\n|2|a NUL before the time
18000\\00000\\n|2|a NUL that joins two halves
$CLOCK\\0\\n|2|a NUL before the newline
$CLOCK\\n\\0|2|a NUL after the newline
$CLOCK\\n\\0x|2|text after a NUL
$CLOCK\\n\\n|2|a second newline
$CLOCK\\r\\n|2|a carriage return
EOF

begin_case unreadable
exec_pr
only_entry
chmod 000 "$ENTRY"
if [[ -r "$ENTRY" ]]; then
  skip "an unreadable entry is verified live: this user reads every file"
else
  exec_pr
  assert_result "$OK;live=2" "an unreadable entry is verified live"
fi

begin_case linked-entry
exec_pr
only_entry
mv "$ENTRY" "$CASE/elsewhere"
ln -s "$CASE/elsewhere" "$ENTRY"
exec_pr
assert_result "$OK;live=2" "an entry that is a symbolic link is verified live"

begin_case linked-folder
exec_pr
only_entry
mv "$STORE" "$CASE/elsewhere"
ln -s "$CASE/elsewhere" "$STORE"
exec_pr
assert_result "$OK;live=2" "a store folder that is a symbolic link is verified live"
begin_case linked-empty-folder
mkdir -p "$SUITE" "$CASE/elsewhere"
ln -s "$CASE/elsewhere" "$STORE"
exec_pr
assert_equals "0" "$(count_files "$CASE/elsewhere")" "nothing is written through a linked store folder"
begin_case linked-suite
exec_pr
mv "$SUITE" "$CASE/elsewhere"
ln -s "$CASE/elsewhere" "$SUITE"
exec_pr
assert_result "$OK;live=2" "a suite folder that is a symbolic link is verified live"
begin_case linked-empty-suite
mkdir -p "$CACHE" "$CASE/elsewhere"
ln -s "$CASE/elsewhere" "$SUITE"
exec_pr
assert_equals "" "$(ls -A "$CASE/elsewhere")" "nothing is created through a linked suite folder"
begin_case open-suite
mkdir -p "$SUITE"
chmod 777 "$SUITE"
exec_pr
assert_equals "" "$(ls -A "$SUITE")" "nothing is created inside a suite folder others can write"

for linked in nathanvale.com nathanvale.com/ghh; do
  begin_case "linked-removal-${linked//\//-}"
  exec_pr
  mv "$CACHE/$linked" "$CASE/elsewhere"
  ln -s "$CASE/elsewhere" "$CACHE/$linked"
  exec_pr GHH_TEST_IDENTITY_OVERRIDE=nobody
  assert_equals "69;1" "$STATUS;$(count_files "$CASE/elsewhere")" "nothing is removed through a linked $linked folder"
done

begin_case folder-as-entry
exec_pr
only_entry
rm "$ENTRY"
mkdir "$ENTRY"
exec_pr
assert_result "$OK;live=2" "a folder in place of the entry is verified live"
assert_equals "0" "$(count_files "$STORE")" "a folder in place of the entry collects no files"

# Every mode that lets the group or others write, on the entry and the folder,
# next to the read-only modes that stay trusted.
for group in 0 2 4 6; do
  for other in 0 2 4 6; do
    expected=2
    [[ "$group$other" == *[26]* ]] || expected=1
    begin_case "entry-mode-6$group$other"
    exec_pr
    only_entry
    chmod "6$group$other" "$ENTRY"
    exec_pr
    assert_result "$OK;live=$expected" "entry mode 6$group$other gives $expected live checks"
    begin_case "folder-mode-7$group$other"
    exec_pr
    only_entry
    chmod "7$group$other" "$STORE"
    exec_pr
    assert_result "$OK;live=$expected" "folder mode 7$group$other gives $expected live checks"
    begin_case "suite-mode-7$group$other"
    exec_pr
    chmod "7$group$other" "$SUITE"
    exec_pr
    assert_result "$OK;live=$expected" "suite folder mode 7$group$other gives $expected live checks"
  done
done

# Ownership without root: this find answers for GHH_TEST_FOREIGN as if the
# person asking were another user, and for every other path as the real find.
# It proves ghh asks about each path; the sudo cases below change real owners.
OWNER_BIN="$TEST_DIR/owner"
mkdir -p "$OWNER_BIN"
cat > "$OWNER_BIN/find" <<EOF
#!/bin/bash
"$(command -v find)" "\$@" || exit
asked=false
expression=()
for argument in "\$@"; do
  case "\$argument" in
    "\$GHH_TEST_FOREIGN") asked=true ;;
    /*) ;;
    $(id -u)) expression+=($(($(id -u) + 1))) ;;
    *) expression+=("\$argument") ;;
  esac
done
[[ "\$asked" == false ]] || "$(command -v find)" "\$GHH_TEST_FOREIGN" "\${expression[@]}"
EOF
chmod +x "$OWNER_BIN/find"
for owned in none suite store entry; do
  begin_case "owner-$owned"
  exec_pr
  only_entry
  expected=2
  case "$owned" in
    none) foreign="$CASE/none"; expected=1 ;;
    suite) foreign="$SUITE" ;;
    store) foreign="$STORE" ;;
    entry) foreign="$ENTRY" ;;
  esac
  CASE_PATH="$OWNER_BIN:$CASE_PATH"
  exec_pr GHH_TEST_FOREIGN="$foreign"
  assert_result "$OK;live=$expected" "another user owning $owned gives $expected live checks"
done

# Another owner needs root, which a hosted runner grants and a laptop does not.
if [[ "${CI:-}" == "true" && "$(id -u)" != 0 ]] && sudo -n true 2>/dev/null; then
  begin_case foreign-entry
  exec_pr
  only_entry
  chmod 644 "$ENTRY"
  sudo -n chown 0 "$ENTRY"
  exec_pr
  assert_result "$OK;live=2" "an entry owned by another user is verified live"
  begin_case foreign-folder
  exec_pr
  chmod 755 "$STORE"
  sudo -n chown 0 "$STORE"
  exec_pr
  assert_result "$OK;live=2" "a store folder owned by another user is verified live"
  sudo -n chown "$(id -u)" "$STORE"
  begin_case foreign-suite
  exec_pr
  chmod 755 "$SUITE"
  sudo -n chown 0 "$SUITE"
  exec_pr
  assert_result "$OK;live=2" "a suite folder owned by another user is verified live"
  sudo -n chown "$(id -u)" "$SUITE"
else
  skip "an entry really owned by another user: needs a hosted runner with sudo"
  skip "a store folder really owned by another user: needs a hosted runner with sudo"
  skip "a suite folder really owned by another user: needs a hosted runner with sudo"
fi

# A PATH holding only the named tools, so one can be missing or broken.
# Each records its arguments and environment before running the system's own
# tool: a wrapper earlier on the caller's PATH may need tools this PATH hides.
make_tools() {
  local tool real
  TOOLS="$CASE/tools"
  mkdir -p "$TOOLS"
  for tool in env bash dirname basename head grep cat wc tr find mkdir mktemp mv chmod rm "$@"; do
    real="$(PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH" command -v "$tool")"
    {
      echo '#!/bin/bash'
      echo "{ printf 'ran $tool'; printf ' %s' \"\$@\"; echo; export -p; } >> '$CASE/spy'"
      case "$tool" in
        sha256sum|shasum) echo "'$(command -v tee)' '$CASE/hashed' | '$real' \"\$@\"" ;;
        *) echo "exec '$real' \"\$@\"" ;;
      esac
    } > "$TOOLS/$tool"
    chmod +x "$TOOLS/$tool"
  done
  # bash and env start gh with the token on purpose, so they are not recorded.
  printf '#!/bin/bash\nexec %q "$@"\n' "$(command -v env)" > "$TOOLS/env"
  printf '#!/bin/bash\nexec %q "$@"\n' "$BASH" > "$TOOLS/bash"
  CASE_PATH="$CLOCK_BIN:$FAKE_BIN:$TOOLS"
}

hash_programs=0
for hash_program in sha256sum shasum; do
  if ! command -v "$hash_program" > /dev/null; then
    skip "$hash_program is not installed here"
    continue
  fi
  hash_programs=$((hash_programs + 1))
  begin_case "hash-$hash_program"
  make_tools "$hash_program"
  # The caller exports the name ghh uses inside; the token must not ride on it.
  exec_pr TOKEN=ambient token=ambient ghh_token=ambient
  exec_pr TOKEN=ambient token=ambient ghh_token=ambient
  assert_result "$OK;live=1" "$hash_program alone is enough to remember"
  assert_contains "$(cat "$CASE/hashed" 2>/dev/null | tr '\0' '\n')" "$SECRET" "$hash_program reads the token from stdin"
  assert_contains "$(< "$CASE/spy")" "ran $hash_program" "the recording covers $hash_program"
  assert_contains "$(< "$CASE/spy")" "ran mv" "the recording covers the store"
  assert_not_contains "$(< "$CASE/spy")" "$SECRET" "no helper gets the token in arguments or environment with $hash_program"
  if grep -rFq -- "$SECRET" "$CASE/cache" 2>/dev/null; then
    fail "the store holds no token with $hash_program" "token found under the cache"
  else
    pass "the store holds no token with $hash_program"
  fi
done
if (( hash_programs == 0 )); then
  fail "a hash program ran" "neither sha256sum nor shasum is installed"
fi

begin_case no-hash
make_tools
exec_pr
exec_pr
assert_result "$OK;live=2" "without a hash program every call verifies live"
assert_equals "0" "$(count_files "$STORE")" "without a hash program nothing is stored"

for broken in 'echo garbage' 'exit 1' 'echo ../../escape'; do
  begin_case "broken-hash-${broken//[^a-z]/-}"
  make_tools
  printf '#!/bin/bash\n%s\n' "$broken" > "$TOOLS/sha256sum"
  chmod +x "$TOOLS/sha256sum"
  exec_pr
  exec_pr
  assert_result "$OK;live=2" "a hash program that runs '$broken' verifies live"
  assert_equals "0" "$(count_files "$CACHE")" "a hash program that runs '$broken' stores nothing"
done

begin_case no-find
make_tools shasum
exec_pr
printf '#!/bin/bash\nexit 1\n' > "$TOOLS/find"
exec_pr
assert_result "$OK;live=2" "a permission check that cannot run verifies live"

begin_case no-home
exec_pr
in_case env -u HOME "$CLI" exec --account nathanvale -- pr view 1
assert_result "$OK;live=2" "an unset HOME verifies live"
begin_case no-home-store
in_case env -u HOME "$CLI" exec --account nathanvale -- pr view 1
assert_result "$OK;live=1" "an unset HOME still runs the command quietly"
assert_equals "0" "$(count_files "$CACHE")" "an unset HOME stores nothing"

# Store failures: the command still succeeds and prints only its own output.
begin_case store-blocked
: > "$CACHE"
exec_pr
assert_result "$OK;live=1" "a cache path that is a file changes nothing"
for failing in mkdir mktemp mv; do
  begin_case "store-$failing"
  make_tools shasum
  printf '#!/bin/bash\necho broken\necho broken >&2\nexit 1\n' > "$TOOLS/$failing"
  exec_pr
  assert_result "$OK;live=1" "a failing $failing stays silent"
  assert_equals "0" "$(count_files "$CACHE")" "a failing $failing leaves no file behind"
done

# Only a live match is stored, and a failed live check drops what was there.
begin_case mismatch
exec_pr GHH_TEST_IDENTITY_OVERRIDE=token-myagentdojo
assert_equals "70" "$STATUS" "exec still exits 70 on a mismatch"
assert_equals "0" "$(count_files "$STORE")" "a mismatch is not stored"
begin_case unverifiable
exec_pr GHH_TEST_IDENTITY_OVERRIDE=nobody
assert_equals "69" "$STATUS" "exec still exits 69 when the identity is unverifiable"
assert_equals "0" "$(count_files "$STORE")" "an unverifiable identity is not stored"
for override in token-myagentdojo nobody; do
  begin_case "check-drops-$override"
  exec_pr
  in_case GHH_TEST_IDENTITY_OVERRIDE="$override" "$CLI" check --account nathanvale
  exec_pr
  assert_result "$OK;live=3" "a failed check ($override) is not hidden by an older match"
done

begin_case check
in_case "$CLI" check --account nathanvale
in_case "$CLI" check --account nathanvale
assert_result "0;ghh: verified nathanvale on github.com;live=2" "check always verifies live"
exec_pr
assert_result "$OK;live=2" "exec trusts what check remembered"
NOW=$((CLOCK + DAY))
in_case "$CLI" check --account nathanvale
NOW=$((CLOCK + DAY + DAY))
exec_pr
assert_result "$OK;live=3" "check refreshes the entry"
begin_case check-in-run
in_case "$CLI" run --account nathanvale -- "$CLI" check --account nathanvale
assert_result "0;ghh: verified nathanvale on github.com;live=2" "check inside a run verifies live"

begin_case verify-always
exec_pr
exec_pr GHH_VERIFY=always
assert_result "$OK;live=2" "GHH_VERIFY=always forces a live check"
in_case GHH_VERIFY=always "$CLI" run --account nathanvale -- /usr/bin/true
assert_result "0;;live=3" "GHH_VERIFY=always forces a live check in run"

begin_case verify-always-nested
in_case GHH_VERIFY=always "$CLI" run --account nathanvale -- /usr/bin/env bash -c 'gh pr view 1'
assert_result "$OK;live=2" "GHH_VERIFY=always forces a live check for each call inside a run"

FAILED_OUTPUT="ghh: forwarded gh command failed; retry depends on the forwarded gh command"
begin_case forward-fails
exec_pr
exec_pr GHH_TEST_FORWARD_STATUS=17
assert_equals "17;forwarded:pr view 1
$FAILED_OUTPUT" "$STATUS;$(grep -v 'run_id=' <<< "$OUTPUT")" "a remembered exec keeps the failing status and output"
assert_equals "0" "$(count_files "$STORE")" "a failed remembered exec drops the entry"
exec_pr
assert_result "$OK;live=2" "the call after a failed remembered exec verifies live"

begin_case forward-fails-live
exec_pr GHH_TEST_FORWARD_STATUS=17
exec_pr
assert_result "$OK;live=1" "a command that fails after a live check keeps the entry"

begin_case run-fails
exec_pr
in_case "$CLI" run --account nathanvale -- /usr/bin/env bash -c 'exit 23'
assert_equals "23" "$STATUS" "a remembered run keeps the failing status"
exec_pr
assert_result "$OK;live=2" "the call after a failed remembered run verifies live"

begin_case nested-fails
exec_pr
in_case GHH_TEST_FORWARD_STATUS=17 "$CLI" run --account nathanvale -- /usr/bin/env bash -c 'gh pr view 1 >/dev/null 2>&1 || true'
assert_equals "0" "$STATUS" "a run whose script handles a gh failure succeeds"
exec_pr
assert_result "$OK;live=2" "a gh failure handled inside a remembered run drops the entry"

begin_case nested-run-fails
exec_pr
# shellcheck disable=SC2016 # the inner shell expands this
in_case "$CLI" run --account nathanvale -- bash -c '"$1" run --account nathanvale -- false >/dev/null 2>&1 || true' _ "$CLI"
assert_result "0;;live=1" "a run whose script handles a nested run failure succeeds"
exec_pr
assert_result "$OK;live=2" "a nested run failure inside a remembered run drops the entry"

# A caller's exported variables reach the child as they were, whatever ghh
# calls its own, and the credential reaches a child only as exec's GH_TOKEN.
CALLER_NAMES="TOKEN token HOST VERSION NOW RUN_ID ACCOUNT STATUS GH_BIN SHIM_DIR
IDENTITY_ENTRY VERIFIED_LIVE MAX_DEPTH JSON_OUTPUT FORWARDED_ARGS
account status json host entry store digest actual"
caller_env=()
caller_expected=""
for name in $CALLER_NAMES; do
  caller_env+=("$name=caller-$name")
  caller_expected+="$name=caller-$name"$'\n'
done
caller_pattern="^($(tr -s ' \n' '||' <<< "$CALLER_NAMES" | sed 's/|$//'))="

# assert_child_env <label> <credential lines>, from the child's own env output.
assert_child_env() {
  assert_equals "$(sort <<< "${caller_expected%$'\n'}")" "$(grep -E "$caller_pattern" "$CASE/env" | sort)" "$1 passes the caller's exported variables on unchanged"
  assert_equals "$2" "$(grep -F -- "$SECRET" "$CASE/env" || true)" "$1 gives its child the credential only where documented"
}

for warmth in live remembered; do
  begin_case "child-env-$warmth"
  if [[ "$warmth" == remembered ]]; then
    exec_pr
  fi
  exec_pr "${caller_env[@]}" ghh_token=ambient GHH_TEST_ENVLOG="$CASE/env"
  assert_child_env "a $warmth exec" "GH_TOKEN=$SECRET"
  begin_case "child-env-run-$warmth"
  if [[ "$warmth" == remembered ]]; then
    exec_pr
  fi
  # shellcheck disable=SC2016 # the inner shell expands this
  in_case "${caller_env[@]}" ghh_token=ambient "$CLI" run --account nathanvale -- bash -c 'env > "$1"' _ "$CASE/env"
  assert_child_env "a $warmth run" ""
done

begin_case parallel
parallel_pids=()
for _ in 1 2 3 4 5 6 7 8; do
  XDG_CACHE_HOME="$CACHE" PATH="$CASE_PATH" GHH_TEST_NOW="$NOW" \
    GHH_TEST_LOG="$CASE/forward" "$CLI" exec --account nathanvale -- pr view 1 > /dev/null 2>&1 &
  parallel_pids+=("$!")
done
parallel_failures=0
for pid in "${parallel_pids[@]}"; do
  wait "$pid" || parallel_failures=$((parallel_failures + 1))
done
assert_equals "0" "$parallel_failures" "parallel first calls all succeed"
only_entry
assert_equals "$CLOCK" "$(< "$ENTRY")" "parallel first calls leave one whole entry"

echo
echo "$PASSED passed, $FAILED failed, $SKIPPED skipped"

if [[ "$FAILED" -gt 0 ]]; then
  exit 1
fi
