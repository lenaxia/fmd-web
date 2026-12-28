#!/usr/bin/env bash
# run.sh MC_x.cfg  -> full TLC log in out/MC_x.log, condensed trace on stdout
set -uo pipefail
cd "$(dirname "$0")"; [ -f /workspace/.local/fmd-dev-env.sh ] && . /workspace/.local/fmd-dev-env.sh >/dev/null 2>&1
mkdir -p out; cfg=$1; log=out/${cfg%.cfg}.log
start=$(date +%s)
timeout "${TLC_TIMEOUT:-1200}" "${TLC:-../tlc}" -nowarning -config "$cfg" WsBackfill.tla >"$log" 2>&1
echo "== $cfg ($(( $(date +%s) - start ))s)"
grep -E "^Error:|violated|No error|states generated|depth of the complete" "$log" | grep -v "^Error: The following"
python3 trace.py "$log"
rm -rf WsBackfill_TTrace_* states
