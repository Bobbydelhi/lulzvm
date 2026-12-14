#!/usr/bin/env bash
# Back up lulzVM configuration (/etc/lulzvm, including the API key) and the small state under /var/lib/lulzvm.
# Disk images and ISOs are skipped unless --with-images is given; running guests are not quiesced.
set -euo pipefail

CONFDIR="${LULZVM_CONFIG_DIR:-/etc/lulzvm}"
DATADIR="${LULZVM_DATA_DIR:-/var/lib/lulzvm}"
OUTDIR=/var/backups/lulzvm
KEEP=0
WITH_IMAGES=0

usage() {
    cat <<USAGE
Usage: backup.sh [-o DIR] [--keep N] [--with-images]

  -o DIR           directory for the archive (default: $OUTDIR)
  --keep N         keep only the N newest archives in DIR (default: keep all)
  --with-images    also archive $DATADIR/images (disks and ISOs: can be very large)

Restore with: tar -xzpf <archive> -C /
USAGE
}

while [ $# -gt 0 ]; do
    case "$1" in
        -o) OUTDIR="${2:?-o needs a directory}"; shift 2 ;;
        --keep) KEEP="${2:?--keep needs a number}"; shift 2 ;;
        --with-images) WITH_IMAGES=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done
case "$KEEP" in *[!0-9]*) echo "--keep expects a number" >&2; exit 2 ;; esac

umask 077
mkdir -p "$OUTDIR"
archive="$OUTDIR/lulzvm-$(hostname -s)-$(date +%Y%m%d-%H%M%S).tar.gz"

excludes=()
if [ "$WITH_IMAGES" -eq 0 ]; then
    excludes+=(--exclude="${DATADIR#/}/images")
fi
paths=()
for p in "$CONFDIR" "$DATADIR"; do
    if [ -e "$p" ]; then paths+=("${p#/}"); fi
done
if [ "${#paths[@]}" -eq 0 ]; then
    echo "Nothing to back up: neither $CONFDIR nor $DATADIR exists" >&2
    exit 1
fi

tar -czpf "$archive" -C / "${excludes[@]}" "${paths[@]}"
echo "$archive"

if [ "$KEEP" -gt 0 ]; then
    # shellcheck disable=SC2012  # names are generated above and contain no whitespace
    ls -1t "$OUTDIR"/lulzvm-*.tar.gz | tail -n +"$((KEEP + 1))" | while read -r old; do
        rm -f -- "$old"
    done
fi
