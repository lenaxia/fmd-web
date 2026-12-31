#!/usr/bin/env bash
# add-chapter.sh <upstream-dir> <mock-base> <N> — publishes chapter N of the
# fixture series "Alpha Quest" on the offline mock site (e2e/prep.mjs tree;
# the mock serves files per request, so the next favorites check sees it):
# a copy of chapter 3 with its URLs rewritten, listed first (newest) on the
# manga page. From the dry run's add-chapter.sh (story 32).
set -euo pipefail
UP=$1 MOCK_BASE=$2 N=$3
M="$UP/site/manga/alpha-quest"
[ -d "$M/ch/3" ] || { echo "add-chapter: no fixture chapter 3 under $M" >&2; exit 1; }
[ ! -e "$M/ch/$N" ] || { echo "add-chapter: chapter $N already published" >&2; exit 1; }
cp -R "$M/ch/3" "$M/ch/$N"
sed -i "s#/ch/3/#/ch/$N/#g" "$M/ch/$N"/page/*.html
sed "s#/ch/3/#/ch/$N/#g; s#chapter 3#chapter $N#; s#Chapter 3#Chapter $N#" "$M/ch/3.html" > "$M/ch/$N.html"
sed -i "0,/<ul id=\"chapters\">/s##<ul id=\"chapters\">\n    <li><a href=\"$MOCK_BASE/manga/alpha-quest/ch/$N\">Chapter $N: Soak $N</a></li>#" "$UP/site/manga/alpha-quest.html"
grep -q "/manga/alpha-quest/ch/$N\"" "$UP/site/manga/alpha-quest.html" || { echo "add-chapter: manga page not updated" >&2; exit 1; }
echo "$(date -u +%FT%TZ) published chapter $N ($(ls "$M/ch/$N/page" | wc -l) pages)"
