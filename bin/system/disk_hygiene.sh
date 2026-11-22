#!/usr/bin/env bash
set -euo pipefail

# Disk hygiene and early-warning watchdog for macOS developer hosts.
# Modes:
#   --check  Read-only disk/tmp/worktree check + JSONL log + optional notification.
#   --sweep  Safe idempotent cleanup of disposable tmp/compile-cache + --check.
#   --hook   Fast (<0.3s) SessionStart warning check, always exits 0.

MODE="${1:---check}"
WARN_GIB="${DISK_HYGIENE_WARN_GIB:-30}"
URGENT_GIB="${DISK_HYGIENE_URGENT_GIB:-15}"
TMP_MAX_AGE_HOURS="${DISK_HYGIENE_TMP_AGE_HOURS:-48}"
TMPDIR_MAX_AGE_HOURS="${DISK_HYGIENE_TMPDIR_AGE_HOURS:-24}"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/disk-hygiene"
LOG_FILE="$STATE_DIR/usage.jsonl"
NOTIFY_STATE="$STATE_DIR/last-notify.state"
LOCK_DIR="$STATE_DIR/sweep.lock"
NOTIFY_COOLDOWN_SEC=7200
MAX_LOG_LINES=2000

case "$MODE" in
  --check|--sweep|--hook) ;;
  *)
    echo "Usage: $0 [--check|--sweep|--hook]" >&2
    exit 2
    ;;
esac

resolve_tmpdir() {
  local raw="${TMPDIR:-}"
  if [ -z "$raw" ] && command -v getconf >/dev/null 2>&1; then
    raw="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"
  fi
  [ -n "$raw" ] && [ -d "$raw" ] || return 0
  local canon
  canon="$(cd "$raw" 2>/dev/null && pwd -P)" || return 0
  canon="${canon%/}"
  case "$canon" in
    /private/var/folders/*/*/T) printf '%s\n' "$canon" ;;
    *) printf '' ;;
  esac
}

disk_stats() {
  local out
  out="$(df -k /System/Volumes/Data 2>/dev/null | awk 'NR==2 {
    if ($4 ~ /^[0-9]+$/ && $6 ~ /^[0-9]+$/) {
      printf "%s %s %.1f %d", $4, $6, $4/1048576, $5+0
    }
  }')"
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
  else
    printf '0 0 0.0 0\n'
  fi
}

compile_cache_dir_bytes() {
  local td="$1"
  [ -n "$td" ] && [ -d "$td/node-compile-cache" ] || { echo 0; return; }
  local sum=0 sz sub
  for sub in "$td/node-compile-cache"/*; do
    [ -d "$sub" ] || continue
    sz="$(/usr/bin/stat -f '%z' "$sub" 2>/dev/null || echo 0)"
    case "$sz" in ''|*[!0-9]*) sz=0 ;; esac
    sum=$((sum + sz))
  done
  echo "$sum"
}

if [ "$MODE" = "--hook" ]; then
  {
    set +e
    [ "$(uname -s)" = "Darwin" ] || exit 0
    [ -d /System/Volumes/Data ] || exit 0
    stats_line="$(disk_stats)"
    read -r free_kb iused free_gib used_pct <<< "$stats_line"
    [ "${free_kb:-0}" -gt 0 ] || exit 0
    td="$(resolve_tmpdir)"
    ncc_bytes="$(compile_cache_dir_bytes "$td")"
    alerts=()
    if awk -v kb="$free_kb" -v w="$WARN_GIB" 'BEGIN {exit !(kb < (w * 1048576))}'; then
      alerts+=("free space is ${free_gib} GiB (${used_pct}% used), below ${WARN_GIB} GiB")
    fi
    if [ "${ncc_bytes:-0}" -gt 327680 ]; then
      alerts+=("node-compile-cache index is $((ncc_bytes / 1024)) KiB (~$((ncc_bytes / 32)) files)")
    fi
    if [ "${#alerts[@]}" -gt 0 ]; then
      joined="${alerts[0]}"
      for ((i = 1; i < ${#alerts[@]}; i++)); do
        joined="${joined}; ${alerts[$i]}"
      done
      printf 'Disk warning: %s. Run disk_hygiene.sh --sweep or check ~/.local/state/disk-hygiene/usage.jsonl.\n' "$joined"
    fi
  } || true
  exit 0
fi

mkdir -p "$STATE_DIR"
USER_TMPDIR="$(resolve_tmpdir)"
UID_NUM="$(id -u)"

open_paths_file="$(mktemp "${USER_TMPDIR:-/tmp}/disk-hygiene-open.XXXXXX")"
LOCK_OWNED=0

cleanup_resources() {
  rm -f "$open_paths_file"
  if [ "$LOCK_OWNED" -eq 1 ]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
    LOCK_OWNED=0
  fi
}
trap 'cleanup_resources' EXIT
trap 'cleanup_resources; exit 129' HUP
trap 'cleanup_resources; exit 130' INT
trap 'cleanup_resources; exit 143' TERM

acquire_sweep_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    LOCK_OWNED=1
    return 0
  fi
  local existing_pid=""
  existing_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  case "$existing_pid" in
    ''|*[!0-9]*) existing_pid="" ;;
  esac
  if [ -n "$existing_pid" ] && kill -0 "$existing_pid" 2>/dev/null; then
    return 1
  fi
  # Stale lock from a dead process: reclaim atomically.
  rm -rf "$LOCK_DIR" 2>/dev/null || true
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    LOCK_OWNED=1
    return 0
  fi
  return 1
}

reclaim_owner_alive() {
  local path="$1"
  local suffix="${path##*.reclaim.}"
  if [ "$suffix" = "$path" ]; then
    suffix="${path##*-reclaim.}"
  fi
  case "$suffix" in
    ''|*[!0-9]*) return 1 ;;
  esac
  kill -0 "$suffix" 2>/dev/null
}

collect_open_paths() {
  local raw_lsof
  if ! raw_lsof="$(lsof -n -P -F n -u "$UID_NUM" 2>/dev/null)"; then
    return 1
  fi
  printf '%s\n' "$raw_lsof" \
    | sed -n 's/^n//p' \
    | sed 's|^/var/folders/|/private/var/folders/|; s|^/tmp/|/private/tmp/|' \
    | grep -E '^(/private/tmp/|/private/var/folders/)' \
    | sort -u > "$open_paths_file" || true
  return 0
}

path_is_open() {
  local target="$1"
  target="${target#/var/folders/}"
  if [ "$target" != "$1" ]; then
    target="/private/var/folders/$target"
  fi
  [ -f "$open_paths_file" ] || return 0
  [ -s "$open_paths_file" ] || return 1
  awk -v p="$target" 'BEGIN { len = length(p) }
    $0 == p || substr($0, 1, len + 1) == p "/" { found = 1; exit }
    END { exit !found }' "$open_paths_file"
}

has_recent_descendant() {
  local dir="$1"
  local mins="$2"
  [ -d "$dir" ] || return 1
  [ -n "$(find "$dir" -mmin "-${mins}" -print -quit 2>/dev/null)" ]
}

# Returns 0 only when the target was moved and removed; returns 1 when skipped.
safe_delete_dir() {
  local target="$1"
  [ -e "$target" ] || return 1
  [ ! -L "$target" ] || return 1
  case "$target" in
    /private/tmp/?*|/private/var/folders/*/*/T/?*) ;;
    *) return 1 ;;
  esac
  if path_is_open "$target"; then
    return 1
  fi
  local renamed="${target}.reclaim.$$"
  if mv "$target" "$renamed" 2>/dev/null; then
    rm -rf "$renamed" 2>/dev/null || true
    return 0
  fi
  return 1
}

emit_metrics_and_notify() {
  local phase_mode="$1"
  local swept="$2"

  read -r free_kb iused free_gib used_pct <<< "$(disk_stats)"
  ncc_bytes="$(compile_cache_dir_bytes "$USER_TMPDIR")"
  tmp_entries="$(find /private/tmp -maxdepth 1 -mindepth 1 2>/dev/null | wc -l | tr -d ' ')"
  case "$tmp_entries" in ''|*[!0-9]*) tmp_entries=0 ;; esac

  wt_total=0
  for gitdir in "$HOME"/code/*/.git; do
    [ -e "$gitdir" ] || continue
    repo="$(dirname "$gitdir")"
    cnt="$(git -C "$repo" worktree list --porcelain 2>/dev/null | grep -c '^worktree ' || true)"
    case "$cnt" in ''|*[!0-9]*) cnt=0 ;; esac
    if [ "$cnt" -gt 1 ]; then
      wt_total=$((wt_total + cnt - 1))
    fi
  done

  ts="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf '{"ts":"%s","mode":"%s","free_gib":%s,"used_pct":%s,"inodes_used":%s,"ncc_dir_bytes":%s,"tmp_entries":%s,"linked_worktrees":%s,"swept":%s}\n' \
    "$ts" "$phase_mode" "$free_gib" "$used_pct" "$iused" "$ncc_bytes" "$tmp_entries" "$wt_total" "$swept" >> "$LOG_FILE"

  line_count="$(wc -l < "$LOG_FILE" | tr -d ' ')"
  if [ "$line_count" -gt "$MAX_LOG_LINES" ]; then
    tmp_log="$LOG_FILE.tmp.$$"
    tail -n "$MAX_LOG_LINES" "$LOG_FILE" > "$tmp_log" && mv "$tmp_log" "$LOG_FILE"
  fi

  # Notify on low disk. Always allow immediate escalation from warn -> urgent,
  # and only update the cooldown stamp when osascript succeeds.
  if [ "$free_kb" -gt 0 ] && awk -v kb="$free_kb" -v w="$WARN_GIB" 'BEGIN {exit !(kb < (w * 1048576))}'; then
    local severity="warn"
    local title="Low disk space"
    if awk -v kb="$free_kb" -v u="$URGENT_GIB" 'BEGIN {exit !(kb < (u * 1048576))}'; then
      severity="urgent"
      title="Urgent: disk almost full"
    fi
    local now last_epoch=0 last_severity=""
    now="$(date +%s)"
    if [ -f "$NOTIFY_STATE" ]; then
      read -r last_epoch last_severity < "$NOTIFY_STATE" || true
      case "$last_epoch" in ''|*[!0-9]*) last_epoch=0 ;; esac
    fi
    if [ $((now - last_epoch)) -ge "$NOTIFY_COOLDOWN_SEC" ] || { [ "$severity" = "urgent" ] && [ "$last_severity" != "urgent" ]; }; then
      if osascript -e "display notification \"${free_gib} GiB free (${used_pct}% used). Linked worktrees: ${wt_total}.\" with title \"${title}\"" 2>/dev/null; then
        printf '%s %s\n' "$now" "$severity" > "$NOTIFY_STATE"
      fi
    fi
  fi

  echo "disk_hygiene ($phase_mode): free=${free_gib}GiB (${used_pct}%), inodes=${iused}, ncc_index=${ncc_bytes}B, tmp_entries=${tmp_entries}, worktrees=${wt_total}, swept=${swept}"
}

swept_count=0
if [ "$MODE" = "--sweep" ]; then
  # Log and notify BEFORE slow deletes so urgent low-disk alerts are never delayed.
  emit_metrics_and_notify "--sweep-pre" 0 >/dev/null

  if ! acquire_sweep_lock; then
    echo "disk_hygiene (--sweep): skipped, another sweep is already running"
    exit 0
  fi

  # 1. Reclaim prior interrupted .reclaim.<pid> directories only when owning PID is dead.
  if [ -n "$USER_TMPDIR" ]; then
    for stale in "$USER_TMPDIR"/*.reclaim.* "$USER_TMPDIR"/.node-compile-cache-reclaim.*; do
      [ -e "$stale" ] || continue
      [ ! -L "$stale" ] || continue
      reclaim_owner_alive "$stale" && continue
      rm -rf "$stale" 2>/dev/null || true
    done
  fi
  for stale in /private/tmp/*.reclaim.* "/private/tmp/claude-${UID_NUM}"/*/*.reclaim.*; do
    [ -e "$stale" ] || continue
    [ ! -L "$stale" ] || continue
    reclaim_owner_alive "$stale" && continue
    rm -rf "$stale" 2>/dev/null || true
  done

  # 2. Sweep $TMPDIR/node-compile-cache if it grew beyond ~5k files (160 KiB index) or is >24h old.
  if [ -n "$USER_TMPDIR" ] && [ -d "$USER_TMPDIR/node-compile-cache" ] && [ ! -L "$USER_TMPDIR/node-compile-cache" ]; then
    ncc_idx="$(compile_cache_dir_bytes "$USER_TMPDIR")"
    if [ "$ncc_idx" -gt 163840 ] || [ -n "$(find "$USER_TMPDIR/node-compile-cache" -maxdepth 0 -mmin +$((TMPDIR_MAX_AGE_HOURS * 60)) 2>/dev/null)" ]; then
      trash="$USER_TMPDIR/.node-compile-cache-reclaim.$$"
      if mv "$USER_TMPDIR/node-compile-cache" "$trash" 2>/dev/null; then
        rm -rf "$trash" 2>/dev/null || true
        swept_count=$((swept_count + 1))
      fi
    fi
  fi

  # Collect a fresh lsof snapshot right before steps 3 & 4. Fail closed if lsof errors.
  if collect_open_paths; then
    # 3. Sweep disposable test/review scratch folders in $TMPDIR older than TMPDIR_MAX_AGE_HOURS.
    if [ -n "$USER_TMPDIR" ]; then
      while IFS= read -r -d '' entry; do
        if safe_delete_dir "$entry"; then
          swept_count=$((swept_count + 1))
        fi
      done < <(find "$USER_TMPDIR" -maxdepth 1 -mindepth 1 -type d -mmin +$((TMPDIR_MAX_AGE_HOURS * 60)) \
        \( -name 'fault-replay-*' -o -name 'fallow-audit-base-cache-*' -o -name 'kernel-t2-*' \
           -o -name 'template-*' -o -name 'verify-*' -o -name 'bun-cache-*' \
           -o -name 'bootstrap-cli-*' -o -name 'check-commits-*' -o -name 'kernel-lockfile-*' \
           -o -name 'kernel-trial-*' -o -name 'pinned-commit-*' \) -print0 2>/dev/null)
    fi

    # 4. Sweep disposable agent scratchpads in /private/tmp older than TMP_MAX_AGE_HOURS.
    tmp_mins=$((TMP_MAX_AGE_HOURS * 60))
    while IFS= read -r -d '' entry; do
      has_recent_descendant "$entry" "$tmp_mins" && continue
      if safe_delete_dir "$entry"; then
        swept_count=$((swept_count + 1))
      fi
    done < <(find /private/tmp -maxdepth 1 -mindepth 1 -type d -mmin +"$tmp_mins" \
      \( -name 'pr-*' -o -name 'pr[0-9]*' -o -name 'verify-*' -o -name 'kernel-trial-*' -o -name 'comments-*' \) -print0 2>/dev/null)

    if [ -d "/private/tmp/claude-${UID_NUM}" ]; then
      while IFS= read -r -d '' sess; do
        has_recent_descendant "$sess" "$tmp_mins" && continue
        if safe_delete_dir "$sess"; then
          swept_count=$((swept_count + 1))
        fi
      done < <(find "/private/tmp/claude-${UID_NUM}" -maxdepth 2 -mindepth 2 -type d -mmin +"$tmp_mins" -print0 2>/dev/null)
    fi
  else
    echo "disk_hygiene (--sweep): lsof failed; skipping tmp directory sweep to fail closed" >&2
  fi
fi

emit_metrics_and_notify "$MODE" "$swept_count"
