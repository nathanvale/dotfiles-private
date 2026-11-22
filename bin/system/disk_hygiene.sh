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
NOTIFY_STAMP="$STATE_DIR/last-notify.epoch"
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
  raw="${raw%/}"
  case "$raw" in
    /var/folders/*/T|/private/var/folders/*/T) printf '%s\n' "$raw" ;;
    *) printf '' ;;
  esac
}

disk_stats() {
  df -k /System/Volumes/Data 2>/dev/null | awk 'NR==2 {
    printf "%s %s %.1f %d", $4, $6, $4/1048576, $5+0
  }'
}

compile_cache_dir_bytes() {
  local td="$1"
  [ -n "$td" ] && [ -d "$td/node-compile-cache" ] || { echo 0; return; }
  local sum=0 sz
  for sub in "$td/node-compile-cache"/*; do
    [ -d "$sub" ] || continue
    sz="$(stat -f '%z' "$sub" 2>/dev/null || echo 0)"
    sum=$((sum + sz))
  done
  echo "$sum"
}

if [ "$MODE" = "--hook" ]; then
  read -r free_kb iused free_gib used_pct <<< "$(disk_stats)"
  td="$(resolve_tmpdir)"
  ncc_bytes="$(compile_cache_dir_bytes "$td")"
  alerts=()
  if awk -v f="$free_gib" -v w="$WARN_GIB" 'BEGIN {exit !(f < w)}'; then
    alerts+=("free space is ${free_gib} GiB (${used_pct}% used), below ${WARN_GIB} GiB")
  fi
  if [ "$ncc_bytes" -gt 327680 ]; then
    alerts+=("node-compile-cache index is $((ncc_bytes / 1024)) KiB (~$((ncc_bytes / 32)) files)")
  fi
  if [ "${#alerts[@]}" -gt 0 ]; then
    joined="${alerts[0]}"
    for ((i = 1; i < ${#alerts[@]}; i++)); do
      joined="${joined}; ${alerts[$i]}"
    done
    printf 'Disk warning: %s. Run disk_hygiene.sh --sweep or check ~/.local/state/disk-hygiene/usage.jsonl.\n' "$joined"
  fi
  exit 0
fi

mkdir -p "$STATE_DIR"
USER_TMPDIR="$(resolve_tmpdir)"

open_paths_file="$(mktemp "${USER_TMPDIR:-/tmp}/disk-hygiene-open.XXXXXX")"
trap 'rm -f "$open_paths_file"' EXIT HUP INT TERM

collect_open_paths() {
  lsof -n -P -F n -u "$(id -u)" 2>/dev/null \
    | sed -n 's/^n//p' \
    | grep -E '^(/private/tmp/|/var/folders/|/private/var/folders/)' \
    | sort -u > "$open_paths_file" || true
}

path_is_open() {
  local target="$1"
  [ -s "$open_paths_file" ] || return 1
  grep -Fq -- "$target" "$open_paths_file"
}

safe_delete_dir() {
  local target="$1"
  [ -e "$target" ] || return 0
  [ ! -L "$target" ] || return 0
  case "$target" in
    /private/tmp/?*|/var/folders/*/T/?*|/private/var/folders/*/T/?*) ;;
    *) return 0 ;;
  esac
  if path_is_open "$target"; then
    return 0
  fi
  local renamed="${target}.reclaim.$$"
  if mv "$target" "$renamed" 2>/dev/null; then
    rm -rf "$renamed" 2>/dev/null || true
  fi
}

swept_count=0
if [ "$MODE" = "--sweep" ]; then
  collect_open_paths

  # 1. Reclaim any prior interrupted .reclaim.* directories left by a crash.
  if [ -n "$USER_TMPDIR" ]; then
    for stale in "$USER_TMPDIR"/*.reclaim.* "$USER_TMPDIR"/.node-compile-cache-reclaim.*; do
      [ -e "$stale" ] || continue
      [ ! -L "$stale" ] || continue
      rm -rf "$stale" 2>/dev/null || true
    done
  fi
  for stale in /private/tmp/*.reclaim.*; do
    [ -e "$stale" ] || continue
    [ ! -L "$stale" ] || continue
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

  # 3. Sweep disposable test/review scratch folders in $TMPDIR older than TMPDIR_MAX_AGE_HOURS.
  if [ -n "$USER_TMPDIR" ]; then
    while IFS= read -r -d '' entry; do
      safe_delete_dir "$entry"
      swept_count=$((swept_count + 1))
    done < <(find "$USER_TMPDIR" -maxdepth 1 -mindepth 1 -mmin +$((TMPDIR_MAX_AGE_HOURS * 60)) \
      \( -name 'fault-replay-*' -o -name 'fallow-audit-base-cache-*' -o -name 'kernel-t2-*' \
         -o -name 'template-*' -o -name 'verify-*' -o -name 'bun-cache-*' \
         -o -name 'bootstrap-cli-*' -o -name 'check-commits-*' -o -name 'kernel-lockfile-*' \
         -o -name 'kernel-trial-*' -o -name 'pinned-commit-*' \) -print0 2>/dev/null)
  fi

  # 4. Sweep disposable agent scratchpads in /private/tmp older than TMP_MAX_AGE_HOURS.
  while IFS= read -r -d '' entry; do
    safe_delete_dir "$entry"
    swept_count=$((swept_count + 1))
  done < <(find /private/tmp -maxdepth 1 -mindepth 1 -mmin +$((TMP_MAX_AGE_HOURS * 60)) \
    \( -name 'pr*' -o -name 'verify-*' -o -name 'kernel-trial-*' -o -name 'comments-*' \) -print0 2>/dev/null)

  if [ -d /private/tmp/claude-501 ]; then
    while IFS= read -r -d '' sess; do
      safe_delete_dir "$sess"
      swept_count=$((swept_count + 1))
    done < <(find /private/tmp/claude-501 -maxdepth 2 -mindepth 2 -type d -mmin +$((TMP_MAX_AGE_HOURS * 60)) -print0 2>/dev/null)
  fi
fi

read -r free_kb iused free_gib used_pct <<< "$(disk_stats)"
ncc_bytes="$(compile_cache_dir_bytes "$USER_TMPDIR")"
tmp_entries="$(find /private/tmp -maxdepth 1 -mindepth 1 2>/dev/null | wc -l | tr -d ' ')"

wt_total=0
for gitdir in "$HOME"/code/*/.git; do
  [ -e "$gitdir" ] || continue
  repo="$(dirname "$gitdir")"
  cnt="$(git -C "$repo" worktree list --porcelain 2>/dev/null | grep -c '^worktree ' || true)"
  if [ "$cnt" -gt 1 ]; then
    wt_total=$((wt_total + cnt - 1))
  fi
done

ts="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
printf '{"ts":"%s","mode":"%s","free_gib":%s,"used_pct":%s,"inodes_used":%s,"ncc_dir_bytes":%s,"tmp_entries":%s,"linked_worktrees":%s,"swept":%s}\n' \
  "$ts" "$MODE" "$free_gib" "$used_pct" "$iused" "$ncc_bytes" "$tmp_entries" "$wt_total" "$swept_count" >> "$LOG_FILE"

# Cap log size idempotently using atomic temp-file rename.
line_count="$(wc -l < "$LOG_FILE" | tr -d ' ')"
if [ "$line_count" -gt "$MAX_LOG_LINES" ]; then
  tmp_log="$LOG_FILE.tmp.$$"
  tail -n "$MAX_LOG_LINES" "$LOG_FILE" > "$tmp_log" && mv "$tmp_log" "$LOG_FILE"
fi

# Notify on low disk with cooldown so we never spam macOS Notification Center.
if awk -v f="$free_gib" -v w="$WARN_GIB" 'BEGIN {exit !(f < w)}'; then
  now="$(date +%s)"
  last="$(cat "$NOTIFY_STAMP" 2>/dev/null || echo 0)"
  if [ $((now - last)) -ge "$NOTIFY_COOLDOWN_SEC" ]; then
    level="Low disk space"
    if awk -v f="$free_gib" -v u="$URGENT_GIB" 'BEGIN {exit !(f < u)}'; then
      level="Urgent: disk almost full"
    fi
    osascript -e "display notification \"${free_gib} GiB free (${used_pct}% used). Linked worktrees: ${wt_total}.\" with title \"${level}\"" 2>/dev/null || true
    printf '%s\n' "$now" > "$NOTIFY_STAMP"
  fi
fi

echo "disk_hygiene ($MODE): free=${free_gib}GiB (${used_pct}%), inodes=${iused}, ncc_index=${ncc_bytes}B, tmp_entries=${tmp_entries}, worktrees=${wt_total}, swept=${swept_count}"
