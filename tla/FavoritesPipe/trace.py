#!/usr/bin/env python3
"""Condense a TLC counterexample from results/<name>.out.

Usage: python3 trace.py results/<name>.out [var ...]
Prints one line per state: number, action, and the variables that changed
(or only the named variables). Loops ("Back to state N") are marked.
"""
import re
import sys


def parse(path):
    states, cur, name, var = [], None, None, None
    for line in open(path, encoding='utf-8', errors='replace'):
        m = re.match(r'^State (\d+): (.*)$', line)
        if m:
            if cur is not None:
                states.append((name, cur))
            name, cur, var = m.group(2), {}, None
            continue
        m = re.match(r'^Back to state (\d+): (.*)$', line)
        if m:
            if cur is not None:
                states.append((name, cur))
            states.append(('LOOP back to state ' + m.group(1) + ': ' + m.group(2), None))
            cur = None
            continue
        if cur is None:
            continue
        m = re.match(r'^/\\ (\w+) = (.*)$', line.rstrip('\n'))
        if m:
            var = m.group(1)
            cur[var] = m.group(2).strip()
        elif var is not None and line.strip():
            cur[var] += ' ' + line.strip()
    if cur is not None:
        states.append((name, cur))
    return states


def main():
    path, only = sys.argv[1], sys.argv[2:]
    prev = {}
    n = 0
    for name, st in parse(path):
        if st is None:
            print(name)
            continue
        n += 1
        action = re.sub(r' line \d+.*', '', name)
        if only:
            diff = {k: st[k] for k in only if k in st}
        else:
            diff = {k: v for k, v in st.items() if prev.get(k) != v}
        print(f'{n:3} {action}')
        for k, v in diff.items():
            print(f'      {k} = {re.sub(" +", " ", v)}')
        prev = st


if __name__ == '__main__':
    main()
