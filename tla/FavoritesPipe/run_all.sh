#!/usr/bin/env bash
# Run TLC on MC_*.cfg configs; outputs to results/<name>.out and a summary line
# per config in results/SUMMARY.txt.  Usage: ./run_all.sh [name ...]  (default: all)
# Runs at most $PAR configs at once (each TLC uses 2 workers).
set -u
cd "$(dirname "$0")"
[ -f /workspace/.local/fmd-dev-env.sh ] && . /workspace/.local/fmd-dev-env.sh
mkdir -p results
PAR=${PAR:-1}   # resource policy: ONE TLC at a time
if [ $# -gt 0 ]; then names=("$@"); else names=($(ls MC_*.cfg | sed 's/^MC_//; s/\.cfg$//')); fi

run_one() {
  local n=$1
  local start=$(date +%s)
  timeout "${TLC_TIMEOUT:-1800}" "${TLC:-../tlc}" -noGenerateSpecTE -config "MC_$n.cfg" \
    -metadir "/tmp/opencode/tlc-favpipe-$n" FavoritesPipe.tla > "results/$n.out" 2>&1
  local rc=$?
  local secs=$(( $(date +%s) - start ))
  local verdict
  if grep -q "Model checking completed. No error has been found" "results/$n.out"; then verdict=PASS
  elif grep -q "is violated" "results/$n.out"; then verdict="VIOLATED($(grep -o 'Invariant [A-Za-z_]* is violated\|Temporal properties were violated\|Action property [A-Za-z_]* is violated' "results/$n.out" | head -1 | tr ' ' '_'))"
  elif grep -q "Temporal properties were violated" "results/$n.out"; then verdict="VIOLATED(temporal)"
  else verdict="ERROR(rc=$rc)"; fi
  local states=$(grep -o '[0-9,]* distinct states found' "results/$n.out" | tail -1 | tr -d ',' | awk '{print $1}')
  local depth=$(grep -o 'depth of the complete state graph search is [0-9]*' "results/$n.out" | awk '{print $NF}')
  local trace=$(grep -c '^State [0-9]*:' "results/$n.out")
  echo "$n $verdict distinct=${states:-?} depth=${depth:-?} trace=$trace time=${secs}s" | tee -a results/SUMMARY.txt
  rm -rf "/tmp/opencode/tlc-favpipe-$n"
}

i=0
for n in "${names[@]}"; do
  run_one "$n" &
  i=$((i+1))
  if [ $((i % PAR)) -eq 0 ]; then wait; fi
done
wait
