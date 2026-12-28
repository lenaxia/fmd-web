#!/usr/bin/env python3
"""Keep the newest line per config in results/SUMMARY.txt (story 31 tidy-up)
and print markdown rows: python3 summarize.py [--write]"""
import re
import sys

lines = [l.strip() for l in open('results/SUMMARY.txt') if l.strip() and not l.startswith('DRIVER')]
latest = {}
for l in lines:
    latest[l.split()[0]] = l
if '--write' in sys.argv:
    open('results/SUMMARY.txt', 'w').write(''.join(latest[k] + '\n' for k in sorted(latest)))
for k in sorted(latest):
    m = re.match(r'(\S+) (\S+) distinct=(\S+) depth=(\S+) trace=(\S+) time=(\S+)', latest[k])
    name, verdict, distinct, depth, trace, t = m.groups()
    v = verdict.replace('VIOLATED(', 'violated: ').replace(')', '').replace('_is_violated', '') \
        .replace('_was_violated', '').replace('Invariant_', '').replace('Temporal_property_', '') \
        .replace('Action_property_', '')
    d = f'{int(distinct):,}' if distinct.isdigit() else distinct
    print(f'| {name} | {v} | {d} | {trace if trace != "0" else "–"} | {t} |')
