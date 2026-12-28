# app.db written by fmd-web v0.4.4

`app.sql` is the `sqlite3 .dump` of the `app.db` the **v0.4.4 runtime** (tag `v0.4.4`,
commit `6f6231f`) wrote. Used by `server/test/runtime/favorites-upgrade-seed.test.ts`
(v0.5.0 release audit GAP 1: favorites carried over from 0.4.4 flooded their backlog).

Contents, as 0.4.4 left them (stub module `6666…6666`, 3 live chapters per series):

| favorite | 0.4.4 history | known list |
|---|---|---|
| `…/manga/never-checked` | added (auto-download on), never checked | empty |
| `…/manga/checked-auto` | added (auto-download on), check-now: 3 jobs queued + dual-written, jobs then deleted | 3 chapters |
| `…/manga/checked-badge` | added (auto-download off), check-now: badge 3 new | empty |

Plus the 6 `inbox_event` rows those two checks wrote and the `downloaded_chapters` row of
`checked-auto`. The only edit after the dump: the random `api.token` hash is replaced by zeros.

## Regenerating

```sh
git -C /workspace/fmd-web worktree add --detach /tmp/opencode/fmd-044 v0.4.4
cd /tmp/opencode/fmd-044
# node_modules: link every entry of a current checkout's node_modules except @fmd,
# then link @fmd/contract -> ../../contract and @fmd/server -> ../../server;
# build the 0.4.4 contract: (cd contract && ../node_modules/.bin/tsc -b)
cp <current>/server/test/runtime/boot-gated-stub.ts server/test/runtime/
cp <this dir>/gen-044-db.ts.txt server/test/runtime/gen-044-db.ts
(cd server && ../node_modules/.bin/tsx test/runtime/gen-044-db.ts /tmp/opencode/fmd-044-data)
sqlite3 /tmp/opencode/fmd-044-data/app.db .dump > app.sql   # then zero the api.token value
```
