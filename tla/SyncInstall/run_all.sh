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
  timeout "${TLC_TIMEOUT:-1800}" "${TLC:-../tlc}" -config "$cfg" SyncInstall.tla > "results/$name.log" 2>&1
  end=$(date +%s)
  verdict=$(grep -m1 -E "^Error: (Invariant .* is violated|Temporal properties were violated|Action property .* is violated)|No error has been found|^Error:" "results/$name.log")
  states=$(grep -E "^[0-9,]+ states generated, [0-9,]+ distinct states found" "results/$name.log" | tail -1 | sed -E 's/^([0-9,]+) states generated, ([0-9,]+) distinct.*/\2 distinct/')
  depth=$(grep -cE "^State [0-9]+:" "results/$name.log")
  echo "$name | ${states:-?} | $((end-start))s | trace=${depth} | ${verdict}" | tee -a results/summary.txt
  rm -f SyncInstall_TTrace_*.tla
done
