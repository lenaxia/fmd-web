#!/usr/bin/env python3
"""Print a TLC counterexample as per-step diffs (only changed variables)."""
import re, sys
txt = open(sys.argv[1]).read()
states = re.split(r'\n(?=State \d+:)', txt)
prev = {}
for blk in states:
    m = re.match(r'State (\d+): (.*)', blk)
    if not m: continue
    cur = {}
    for vm in re.finditer(r'^/\\ (\w+) = (.*?)(?=\n/\\ |\n\n|\Z)', blk, re.S | re.M):
        cur[vm.group(1)] = ' '.join(vm.group(2).split())
    ch = {k: v for k, v in cur.items() if prev.get(k) != v}
    act = m.group(2).split(' line')[0]
    print(f"{m.group(1)}: {act}")
    for k in sorted(ch):
        if prev or k in ('jar','st','srv'):
            print(f"     {k} = {ch[k]}")
    prev = cur
