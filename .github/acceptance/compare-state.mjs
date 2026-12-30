// compare-state.mjs <before-prefix> <after-prefix> <before-mock.json> <after-mock.json>
// The upgrade job's state comparison (.github/workflows/acceptance.yml): the
// snapshots written by lib.sh `snapshot` before (old release) and after (the
// image under test, same volume). Expected: only ADDITIVE changes —
//   settings   every value the old release returned is unchanged (new keys ok)
//   favorites  the same favorites, same url/title/currentChapter/autoDownload
//   library    the same files (id, name, bytes, relative path)
//   jobs       every job the old release listed keeps its state
//   inbox      the same entries
//   mock       no chapter page/image and no module zipball fetched again
// Prints one PASS/FAIL line per check; exit 1 on any FAIL.
import fs from 'node:fs';

const [before, after, beforeMock, afterMock] = process.argv.slice(2);
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
let failed = false;
const report = (ok, what) => {
  console.log(`${ok ? 'PASS' : '::error::FAIL'} ${what}`);
  if (!ok) failed = true;
};

function changedLeaves(a, b, path = '') {
  const out = [];
  if (a !== null && typeof a === 'object') {
    for (const key of Object.keys(a)) out.push(...changedLeaves(a[key], b?.[key], `${path}${path ? '.' : ''}${key}`));
  } else if (JSON.stringify(a) !== JSON.stringify(b)) {
    out.push(`${path}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
  }
  return out;
}

const settings = changedLeaves(read(`${before}-settings.json`), read(`${after}-settings.json`));
report(settings.length === 0, `settings: every pre-upgrade value kept${settings.length ? ` — ${settings.join('; ')}` : ''}`);

const pick = (list, keys) => list.map((x) => Object.fromEntries(keys.map((k) => [k, x[k]]))).sort((x, y) => String(x[keys[0]]).localeCompare(String(y[keys[0]])));
const same = (what, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  report(ok, `${what}: ${a.length} before, ${b.length} after${ok ? ', identical' : ` — before ${JSON.stringify(a)} after ${JSON.stringify(b)}`}`);
};
same('favorites', pick(read(`${before}-favorites.json`).favorites, ['id', 'url', 'title', 'currentChapter', 'autoDownload']),
  pick(read(`${after}-favorites.json`).favorites, ['id', 'url', 'title', 'currentChapter', 'autoDownload']));
same('library', pick(read(`${before}-library.json`).files, ['id', 'fileName', 'bytes', 'path']),
  pick(read(`${after}-library.json`).files, ['id', 'fileName', 'bytes', 'path']));
same('inbox', pick(read(`${before}-inbox.json`).entries ?? [], ['chapterKey', 'seenAt']),
  pick(read(`${after}-inbox.json`).entries ?? [], ['chapterKey', 'seenAt']));
const jobsAfter = new Map(read(`${after}-jobs.json`).jobs.map((j) => [j.id, j.state]));
const jobsBefore = read(`${before}-jobs.json`).jobs;
const lost = jobsBefore.filter((j) => jobsAfter.get(j.id) !== j.state).map((j) => `${j.id}:${j.state}→${jobsAfter.get(j.id) ?? 'missing'}`);
report(jobsBefore.length > 0 && lost.length === 0, `jobs: ${jobsBefore.length} kept their state${lost.length ? ` — ${lost.join(', ')}` : ''}`);

const watched = (stats) => Object.fromEntries(Object.entries(stats.paths).filter(([p]) => /^\/codeload\/|\/manga\/alpha-quest\/ch\/\d+\/(page|image)\//.test(p)));
const refetched = changedLeaves(watched(read(beforeMock)), watched(read(afterMock)));
const added = Object.keys(watched(read(afterMock))).filter((p) => !(p in watched(read(beforeMock))));
report(refetched.length === 0 && added.length === 0, `mock: no chapter refetched, no module re-sync${refetched.length + added.length ? ` — ${[...refetched, ...added].join('; ')}` : ''}`);

process.exit(failed ? 1 : 0);
