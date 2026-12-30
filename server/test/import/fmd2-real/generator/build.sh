#!/usr/bin/env bash
# Build the FMD2 export generator and write a real FMD2 userdata folder.
#
#   bash build.sh <out-dir> [site-base-url] [module-id]
#
# Needs: FPC 3.2.2 (FPC=/path/to/fpc, default /tmp/opencode/fpc-3.2.2/bin/fpc),
# the pinned FMD2 sources (FMD2_SRC, default the sibling FMD2/ checkout),
# DCPcrypt (DCPCRYPT_SRC — https://github.com/NDXDeveloper/dcpcrypt-lazarus,
# the package FMD2's README links) and libsqlite3 at run time.
# The four FMD2 data-writer units are copied VERBATIM (sha256 printed).
set -euo pipefail

OUT="${1:?usage: build.sh <out-dir> [site-base-url] [module-id]}"
BASE="${2:-http://127.0.0.1:8091}"
MODULE_ID="${3:-e2ee000000000000000000000000ca7a}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FPC="${FPC:-/tmp/opencode/fpc-3.2.2/bin/fpc}"
FMD2_SRC="${FMD2_SRC:-/workspace/FMD2}"
DCPCRYPT_SRC="${DCPCRYPT_SRC:?set DCPCRYPT_SRC to a dcpcrypt-lazarus checkout}"
FPC_ROOT="$(cd "$(dirname "$FPC")/.." && pwd)"
UNITS="$FPC_ROOT/lib/fpc/3.2.2/units/aarch64-linux"
[[ -d "$UNITS" ]] || UNITS="$(ls -d "$FPC_ROOT"/lib/fpc/3.2.2/units/*-linux | head -1)"

BUILD="$(mktemp -d)"
trap 'rm -rf "$BUILD"' EXIT
for unit in SQLiteData FavoritesDB DownloadsDB DownloadedChaptersDB; do
  cp "$FMD2_SRC/baseunits/$unit.pas" "$BUILD/"
done
(cd "$BUILD" && sha256sum SQLiteData.pas FavoritesDB.pas DownloadsDB.pas DownloadedChaptersDB.pas)
cp "$HERE"/shims/*.pas "$HERE/fmd2export.lpr" "$BUILD/"
# FPC 3.2.2's cprt0.o (cthreads programs link libc) still calls the
# __libc_csu_* hooks glibc 2.34 removed: empty stand-ins, linked in.
printf 'void __libc_csu_init(void){}\nvoid __libc_csu_fini(void){}\n' >"$BUILD/csu.c"
cc -c -o "$BUILD/csu.o" "$BUILD/csu.c"

PATH="$(dirname "$FPC"):$PATH" "$FPC" -Mobjfpc -Sh -Sc -Si -O1 -vw- -n \
  -Fu"$UNITS/*" -Fu"$UNITS/rtl" \
  -Fu"$DCPCRYPT_SRC/src" -Fu"$DCPCRYPT_SRC/src/Ciphers" -Fu"$DCPCRYPT_SRC/src/Hashes" \
  -Fi"$DCPCRYPT_SRC/src" -k"$BUILD/csu.o" -Fu"$BUILD" -FU"$BUILD" -o"$BUILD/fmd2export" "$BUILD/fmd2export.lpr" >"$BUILD/fpc.log" 2>&1 \
  || { cat "$BUILD/fpc.log"; exit 1; }

# sqlite3dyn dlopens libsqlite3.so; distros often ship only the .so.0 soname.
LIBDIR="$BUILD/lib"
mkdir -p "$LIBDIR"
SONAME="$(ldconfig -p 2>/dev/null | awk '/libsqlite3\.so\.0 /{print $NF; exit}')"
[[ -n "$SONAME" ]] && ln -sf "$SONAME" "$LIBDIR/libsqlite3.so"

rm -rf "$OUT"
LD_LIBRARY_PATH="$LIBDIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$BUILD/fmd2export" "$OUT" "$BASE" "$MODULE_ID"
(cd "$OUT" && sha256sum ./*)
