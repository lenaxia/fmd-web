#!/usr/bin/env bash
# Run TLC over MC_*.cfg (default all; or pass cfg names). Summary -> results/<cfg>.out
set -u
cd "$(dirname "$0")"
mkdir -p results
cfgs=("$@")
if [ ${#cfgs[@]} -eq 0 ]; then cfgs=(MC_*.cfg); fi
for cfg in "${cfgs[@]}"; do
  name="${cfg%.cfg}"
  spec=LibraryLayout.tla
  case "$name" in MC_mig*) spec=LayoutMigration.tla ;; esac
  start=$(date +%s)
  timeout 900 "${TLC:-../tlc}" -config "$cfg" "$spec" > "results/$name.out" 2>&1
  end=$(date +%s)
  verdict=$(grep -m1 -E "is violated|Temporal properties were violated|No error has been found|Error:" "results/$name.out" | head -c 120)
  states=$(grep -E "^[0-9]+ states generated, [0-9]+ distinct states found" "results/$name.out" | tail -1 | sed -E 's/.* ([0-9]+) distinct states found.*/\1/')
  depth=$(grep -m1 -E "depth of the complete state graph" "results/$name.out" | sed -E 's/.*graph search is ([0-9]+).*/\1/')
  tlen=$(grep -cE "^State [0-9]+:" "results/$name.out")
  echo "$name | $((end-start))s | distinct=$states | depth=$depth | traceStates=$tlen | $verdict"
done
rm -rf ./*_TTrace_* states
