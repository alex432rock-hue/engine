#!/bin/bash
# Process Supervisor & Lifecycle Runner
# Ensures background services run stably, prevents crash loops, and handles clean teardown.

STREMIO_DIR="/home/runner/stremio"
LOG_FILE="${STREMIO_DIR}/stremio.log"
mkdir -p "$STREMIO_DIR"
ulimit -n 65535 2>/dev/null || true
cd "$STREMIO_DIR" || exit 1

# Lightweight Node heap cap (512 MB) for the EngineFS-to-TorrServer pass-through adapter.
TOTAL_MEM=$(free -m | awk '/^Mem:/{print $2}')
NODE_HEAP=512

log() {
  echo "[$(date -u '+%Y-%m-%d %H:%M:%S UTC')] [SUPERVISOR] $1" >> "$LOG_FILE"
}

# Signal trap for clean workflow termination
SHUTDOWN=0
cleanup() {
  SHUTDOWN=1
  log "Termination signal caught. Stopping service gracefully..."
  pkill -15 -P $$ 2>/dev/null || true
  pkill -15 -f "node engine-adapter.js" 2>/dev/null || true
  sleep 1
  pkill -9 -P $$ 2>/dev/null || true
  pkill -9 -f "node engine-adapter.js" 2>/dev/null || true
  log "Supervisor shut down cleanly."
  exit 0
}
trap cleanup SIGTERM SIGINT SIGHUP

log "Service runner initialized. Total RAM: ${TOTAL_MEM}MB. Node Heap: ${NODE_HEAP}MB."

while [ "$SHUTDOWN" -eq 0 ]; do
  if ! pgrep -f "node engine-adapter.js" > /dev/null; then
    log "Launching EngineFS-to-TorrServer adapter..."

    env NODE_OPTIONS="--max-old-space-size=${NODE_HEAP}" node engine-adapter.js >> "$LOG_FILE" 2>&1 &
    SERVER_PID=$!
    echo "$SERVER_PID" > "${STREMIO_DIR}/server.pid"

    log "Service started with PID ${SERVER_PID}."
    wait "$SERVER_PID" 2>/dev/null
    EXIT_CODE=$?

    if [ "$SHUTDOWN" -eq 1 ]; then
      break
    fi

    log "Service exited with status ${EXIT_CODE}."

    # Cooldown and memory cleanup before next respawn
    rm -rf /tmp/torrent-stream* /tmp/stremio* 2>/dev/null || true
    sync
    echo 3 | sudo tee /proc/sys/vm/drop_caches 2>/dev/null || true
    sleep 3
  else
    sleep 5
  fi
done
