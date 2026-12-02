#!/usr/bin/env bash
# fallow-gate merge-result audit tests.
#
# Runs the Claude Code PreToolUse hook against disposable repositories with a
# bare origin. FALLOW_GATE_HOOK names another copy of the hook (for example the
# previous version) and FALLOW_GATE_TEST_BIN names the fallow binary; the
# default is this repository's pinned node_modules/.bin/fallow.

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(CDPATH='' cd "$SCRIPT_DIR/../.." && pwd -P)"
HOOK="${FALLOW_GATE_HOOK:-$REPO_ROOT/config/agents/claude/hooks/fallow-gate.sh}"
FALLOW="${FALLOW_GATE_TEST_BIN:-$REPO_ROOT/node_modules/.bin/fallow}"
TEST_DIR="$(mktemp -d)"
PASSED=0
FAILED=0

cleanup() {
  rm -rf "$TEST_DIR"
}
trap cleanup EXIT

pass() {
  echo "ok - $1"
  PASSED=$((PASSED + 1))
}

fail() {
  echo "not ok - $1"
  echo "  $2"
  FAILED=$((FAILED + 1))
}

if [ ! -x "$FALLOW" ]; then
  echo "fallow-gate-test: $FALLOW is missing. Repair: run bun install --frozen-lockfile, or set FALLOW_GATE_TEST_BIN to a fallow binary." >&2
  exit 1
fi

# The hook finds fallow on PATH first, so a PATH with only this fallow, jq and
# git makes the binary under test certain.
mkdir -p "$TEST_DIR/bin" "$TEST_DIR/home"
ln -s "$FALLOW" "$TEST_DIR/bin/fallow"
HOOK_PATH="$TEST_DIR/bin:$(dirname "$(command -v jq)"):$(dirname "$(command -v git)"):/usr/bin:/bin"

fixture_git() {
  local dir="$1"
  shift
  GIT_CONFIG_NOSYSTEM=1 HOME="$TEST_DIR/home" git -C "$dir" -c user.name=fixture -c user.email=fixture@example.invalid \
    -c init.defaultBranch=main -c commit.gpgSign=false "$@"
}

# Builds <dir>/repo on branch feat, pushed with an upstream. After feat was
# pushed, main changed a config line and gained an unused export, so main's
# own lines are findings when compared with the old common ancestor.
make_fixture() {
  local dir="$1" repo="$1/repo"
  mkdir -p "$dir"
  fixture_git "$dir" init -q --bare origin.git
  fixture_git "$dir" init -q repo
  mkdir -p "$repo/src"
  printf '{ "name": "fixture", "private": true, "type": "module", "main": "src/index.ts" }\n' >"$repo/package.json"
  printf '{\n  "audit": { "gate": "all" },\n  "ignoreDependencies": []\n}\n' >"$repo/.fallowrc.json"
  printf 'import { used } from "./lib";\nconsole.log(used());\n' >"$repo/src/index.ts"
  printf 'export function used(): number {\n  return 1;\n}\n' >"$repo/src/lib.ts"
  fixture_git "$repo" add package.json .fallowrc.json src/index.ts src/lib.ts
  fixture_git "$repo" commit -q -m init
  fixture_git "$repo" remote add origin ../origin.git
  fixture_git "$repo" push -q -u origin main
  fixture_git "$repo" remote set-head origin main
  fixture_git "$repo" switch -q -c feat
  printf 'console.log("feature");\n' >>"$repo/src/index.ts"
  fixture_git "$repo" commit -q -a -m feature
  fixture_git "$repo" push -q -u origin feat
  fixture_git "$repo" switch -q main
  printf '{\n  "audit": { "gate": "all" },\n  "ignoreDependencies": ["left-pad"]\n}\n' >"$repo/.fallowrc.json"
  printf 'export function spare(): number {\n  return 3;\n}\n' >>"$repo/src/lib.ts"
  fixture_git "$repo" commit -q -a -m "main moves on"
  fixture_git "$repo" push -q origin main
  fixture_git "$repo" switch -q feat
}

plant_problem() {
  local repo="$1"
  printf 'export const stray = 1;\n' >"$repo/src/stray.ts"
  fixture_git "$repo" add src/stray.ts
}

# Prints the hook's exit status, then its stderr. The hook gets a private
# TMPDIR so the leftover check below sees every temporary file it made.
run_hook() {
  local repo="$1" tmp="$2" status
  mkdir -p "$tmp"
  set +e
  printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git commit -m merge"},"cwd":"%s"}' "$repo" |
    env -i HOME="$TEST_DIR/home" PATH="$HOOK_PATH" TMPDIR="$tmp" GIT_CONFIG_NOSYSTEM=1 bash "$HOOK" >/dev/null 2>"$tmp.err"
  status=$?
  set -e
  printf '%s\n' "$status"
}

assert_status() {
  local expected="$1" actual="$2" name="$3" err="$4"
  if [ "$expected" = "$actual" ]; then
    pass "$name"
  else
    fail "$name" "expected exit $expected, got $actual; stderr: $(head -c 600 "$err")"
  fi
}

assert_clean() {
  local repo="$1" tmp="$2" name="$3" trees leftovers
  trees="$(fixture_git "$repo" worktree list --porcelain | grep -c '^worktree ')"
  # Fallow keeps its own cache stamp in TMPDIR; the hook's files come from
  # mktemp and are named tmp.*.
  leftovers="$(find "$tmp" -mindepth 1 -maxdepth 1 -name 'tmp.*' | head -n 3)"
  if [ "$trees" = 1 ] && [ -z "$leftovers" ]; then
    pass "$name"
  else
    fail "$name" "worktrees: $trees, leftover temporary files: ${leftovers:-none}"
  fi
}

assert_merge_result_audited() {
  local err="$1" name="$2"
  if grep -Fq 'could not build the merge result' "$err"; then
    fail "$name" "stderr: $(head -c 600 "$err")"
  else
    pass "$name"
  fi
}

# (a) A merge of main into the pushed branch, with no change of its own.
make_fixture "$TEST_DIR/a"
fixture_git "$TEST_DIR/a/repo" merge -q --no-ff --no-commit origin/main >/dev/null 2>&1
status="$(run_hook "$TEST_DIR/a/repo" "$TEST_DIR/a/tmp")"
assert_status 0 "$status" "merge of main into a pushed branch passes" "$TEST_DIR/a/tmp.err"
assert_merge_result_audited "$TEST_DIR/a/tmp.err" "merge audit reads the merge result"
assert_clean "$TEST_DIR/a/repo" "$TEST_DIR/a/tmp" "merge audit leaves no temporary worktree or files"

# (b) The same merge with a real new problem staged in the merge commit.
make_fixture "$TEST_DIR/b"
fixture_git "$TEST_DIR/b/repo" merge -q --no-ff --no-commit origin/main >/dev/null 2>&1
plant_problem "$TEST_DIR/b/repo"
status="$(run_hook "$TEST_DIR/b/repo" "$TEST_DIR/b/tmp")"
assert_status 2 "$status" "merge with a new problem of its own is refused" "$TEST_DIR/b/tmp.err"
assert_merge_result_audited "$TEST_DIR/b/tmp.err" "refused merge audit reads the merge result"
if grep -Fq 'stray' "$TEST_DIR/b/tmp.err"; then
  pass "refusal names the staged problem"
else
  fail "refusal names the staged problem" "stderr: $(head -c 600 "$TEST_DIR/b/tmp.err")"
fi
assert_clean "$TEST_DIR/b/repo" "$TEST_DIR/b/tmp" "refused merge audit leaves no temporary worktree or files"

# (c) An ordinary commit with a planted problem.
make_fixture "$TEST_DIR/c"
plant_problem "$TEST_DIR/c/repo"
status="$(run_hook "$TEST_DIR/c/repo" "$TEST_DIR/c/tmp")"
assert_status 2 "$status" "ordinary commit with a new problem is refused" "$TEST_DIR/c/tmp.err"
assert_clean "$TEST_DIR/c/repo" "$TEST_DIR/c/tmp" "ordinary audit leaves no temporary worktree or files"

# (d) Without an origin default branch the hook keeps its earlier audit: no
# base, so fallow compares with the upstream and main's lines still count.
make_fixture "$TEST_DIR/d"
fixture_git "$TEST_DIR/d/repo" merge -q --no-ff --no-commit main >/dev/null 2>&1
fixture_git "$TEST_DIR/d/repo" remote set-head origin --delete
fixture_git "$TEST_DIR/d/repo" update-ref -d refs/remotes/origin/main
status="$(run_hook "$TEST_DIR/d/repo" "$TEST_DIR/d/tmp")"
assert_status 2 "$status" "merge without an origin default branch keeps the upstream comparison" "$TEST_DIR/d/tmp.err"
if grep -Fq 'merge-base with origin/feat' "$TEST_DIR/d/tmp.err"; then
  pass "audit without a default branch compares with the upstream"
else
  fail "audit without a default branch compares with the upstream" "stderr: $(head -c 600 "$TEST_DIR/d/tmp.err")"
fi
assert_clean "$TEST_DIR/d/repo" "$TEST_DIR/d/tmp" "upstream audit leaves no temporary worktree or files"

echo "passed: $PASSED, failed: $FAILED"
[ "$FAILED" -eq 0 ]
