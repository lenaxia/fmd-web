#!/usr/bin/env bash
# Runs every (or the given) MC_*.cfg and writes results/<cfg>.log + a summary line.
# usage: ./run_all.sh [cfg-glob]   (from tla/SyncInstall/)
set -u
[ -f /workspace/.local/fmd-dev-env.sh ] && . /workspace/.local/fmd-dev-env.sh
cd "$(dirname "$0")"
mkdir -p results
for cfg in ${1:-MC_*.cfg}; do
  name="${cfg%.cfg}"
  start=$(date +%s)
  # disk guard: refuse to start on a disk that is already > 75% full
  used=$(df --output=pcent "${TLC_STATE_ROOT:-/tmp/opencode}" | tail -1 | tr -dc '0-9')
  if [ "$used" -gt "${TLC_MAX_DISK_PCT:-75}" ]; then
    echo "$name | ? | 0s | trace=0 | SKIPPED: disk ${used}% full" | tee -a results/summary.txt
    continue
  fi
  meta="${TLC_STATE_ROOT:-/tmp/opencode}/tlc-syncinstall-$name"
  rm -rf "$meta"
  timeout "${TLC_TIMEOUT:-1800}" "${TLC:-../tlc}" -config "$cfg" -metadir "$meta" SyncInstall.tla > "results/$name.log" 2>&1 &
  tlc_pid=$!
  # state-size watchdog: stop TLC once its state store passes TLC_MAX_STATE_MB
  capped=""
  while kill -0 "$tlc_pid" 2>/dev/null; do
    sleep 10
    mb=$(du -sm "$meta" 2>/dev/null | cut -f1)
    if [ "${mb:-0}" -gt "${TLC_MAX_STATE_MB:-1024}" ]; then
      capped=" (stopped: state store > ${TLC_MAX_STATE_MB:-1024} MB)"
      # `timeout` forwards the TERM to TLC; never kill by parent/pattern
      kill "$tlc_pid"
      break
    fi
  done
  wait "$tlc_pid" 2>/dev/null
  rm -rf "$meta"
  end=$(date +%s)
  verdict=$(grep -m1 -E "^Error: (Invariant .* is violated|Temporal properties were violated|Action property .* is violated)|No error has been found|^Error:" "results/$name.log")
  states=$(grep -E "^[0-9,]+ states generated, [0-9,]+ distinct states found" "results/$name.log" | tail -1 | sed -E 's/^([0-9,]+) states generated, ([0-9,]+) distinct.*/\2 distinct/')
  depth=$(grep -cE "^State [0-9]+:" "results/$name.log")
  echo "$name | ${states:-?} | $((end-start))s | trace=${depth} | ${verdict}${capped}" | tee -a results/summary.txt
  rm -f SyncInstall_TTrace_*.tla
done
