#!/usr/bin/env bash
# Run every MC_*.cfg (or the ones given) and summarise into results/.
cd "$(dirname "$0")"
mkdir -p results
[ $# -eq 0 ] && set -- MC_*.cfg SL_*.cfg
for cfg in "$@"; do
  [ -f "$cfg" ] || cfg="$cfg.cfg"
  name="${cfg%.cfg}"
  case "$name" in SL_*) spec=SiteLimiter.tla;; *) spec=EngineState.tla;; esac
  start=$(date +%s)
  timeout 1800 "${TLC:-../tlc}" -noGenerateSpecTE -config "$cfg" \
    -metadir "/tmp/opencode/es/$name" "$spec" > "results/$name.log" 2>&1
  end=$(date +%s)
  verdict=$(grep -oE "Invariant [A-Za-z_0-9]+ is violated|Temporal properties were violated|No error has been found|Error: .*" "results/$name.log" | head -1)
  states=$(grep -E "distinct states found" "results/$name.log" | tail -1 | sed -E 's/.* ([0-9]+) distinct states found.*/\1/')
  tracelen=$(grep -cE "^State [0-9]+:" "results/$name.log")
  echo "$name | ${verdict} | distinct=${states} | trace=${tracelen} | $((end-start))s"
done
