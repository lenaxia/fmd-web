#!/usr/bin/env bash
# Runs every config; prints one summary line per config (verdict, states, depth, time).
# Usage: ./run_all.sh [cfg ...]   (default: all MC*.cfg). Logs go to /tmp/opencode/joblife-<cfg>.log
set -u
cd "$(dirname "$0")"
[ -f /workspace/.local/fmd-dev-env.sh ] && . /workspace/.local/fmd-dev-env.sh
mkdir -p /tmp/opencode
cfgs=("$@")
[ ${#cfgs[@]} -eq 0 ] && cfgs=(MC*.cfg)
for cfg in "${cfgs[@]}"; do
  name="${cfg%.cfg}"
  log="/tmp/opencode/joblife-$name.log"
  start=$(date +%s)
  timeout 1500 "${TLC:-../tlc}" -config "$cfg" -metadir "/tmp/opencode/tlc-$name" JobLifecycle.tla >"$log" 2>&1
  secs=$(( $(date +%s) - start ))
  verdict=$(grep -oE "No error has been found|Invariant [A-Za-z]+ is violated|Temporal properties were violated|Action property [A-Za-z]+ of .* is violated|Error: .*" "$log" | head -1)
  states=$(grep -E "states generated" "$log" | tail -1 | sed 's/ states left on queue.*//')
  depth=$(grep -oE "depth of the complete state graph search is [0-9]+" "$log" | grep -oE "[0-9]+$")
  trace=$(grep -cE "^State [0-9]+:" "$log")
  echo "$name | ${verdict:-TIMEOUT/unknown} | $states | depth=${depth:-?} | trace=$trace | ${secs}s"
done
rm -f ./*_TTrace_*.tla ./*_TTrace_*.bin
