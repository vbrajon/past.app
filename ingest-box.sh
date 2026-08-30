#!/usr/bin/env bash
# Copy a source onto the Hetzner Storage Box. Resume-safe.
#   ./ingest-box.sh gdrive: ingest/gdrive
#   ./ingest-box.sh gphotos:media/all ingest/gphotos
#   ./ingest-box.sh ~/Takeout ingest/takeout
set -euo pipefail

SRC=${1:?usage: ingest-box.sh <src> <dest-prefix-on-box>}
DEST=${2:?usage: ingest-box.sh <src> <dest-prefix-on-box>}
TRANSFERS=${TRANSFERS:-6}
CHECKERS=${CHECKERS:-2}
LOGDIR=${LOGDIR:-data/ingest}
mkdir -p "$LOGDIR"
STAMP=$(date +%Y%m%d-%H%M%S)
NAME=$(printf '%s' "$DEST" | tr '/:' '--')
LOG="$LOGDIR/${NAME}-${STAMP}.log"

START=$(date +%s)
{
  echo "src=$SRC dest=box:$DEST transfers=$TRANSFERS checkers=$CHECKERS start=$(date -Iseconds)"
} | tee "$LOG"

set +e
rclone copy "$SRC" "box:$DEST" \
  --progress \
  --stats 15s \
  --stats-one-line \
  --transfers "$TRANSFERS" \
  --checkers "$CHECKERS" \
  --retries 8 \
  --low-level-retries 10 \
  --sftp-chunk-size 128Ki \
  --fast-list \
  --log-level INFO \
  2>&1 | tee -a "$LOG"
RC=${PIPESTATUS[0]}
set -e

ELAPSED=$(( $(date +%s) - START ))
echo "elapsed_s=$ELAPSED rc=$RC log=$LOG" | tee -a "$LOG"
exit "$RC"
