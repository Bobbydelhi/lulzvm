#!/usr/bin/env bash
# Install, upgrade or remove lulzVM as a systemd service from an extracted release (or a git checkout).
# Run as root:  ./deploy/install.sh [--with-lxc] [--bind ADDR] [--port N] [--no-start]
set -euo pipefail

PREFIX="${PREFIX:-/opt/lulzvm}"
DESTDIR="${DESTDIR:-}"
CONFDIR=/etc/lulzvm
DATADIR=/var/lib/lulzvm
UNIT=lulzvm.service
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

WITH_LXC=0
BIND=""
PORT=""
START=1
ACTION=install
PURGE=0
ASSUME_YES=0
PYTHON_BIN=""

usage() {
    cat <<USAGE
Usage: install.sh [options]

  --with-lxc       also install LXC (containers)
  --bind ADDR      listen address (default on a new install: 127.0.0.1)
  --port N         listen port (default on a new install: 8006)
  --no-start       install and enable the service but do not start it
  --upgrade        replace the program files of an existing install; configuration and data are kept
  --uninstall      stop and remove the service and $PREFIX; configuration and data are kept
  --purge          with --uninstall: also delete $CONFDIR and $DATADIR (guest disks!)
  --yes            do not ask for confirmation (needed for --purge without a terminal)
  --python PATH    Python >= 3.12 to build the virtualenv with
  -h, --help       show this help

Environment:
  PREFIX           program directory (default /opt/lulzvm)
  DESTDIR          stage everything under this root without touching the running system: no packages,
                   no systemctl, no root needed (for packaging and tests)
USAGE
}

die() { echo "install.sh: $*" >&2; exit 1; }
info() { echo "==> $*"; }

while [ $# -gt 0 ]; do
    case "$1" in
        --with-lxc) WITH_LXC=1 ;;
        --bind) BIND="${2:?--bind needs an address}"; shift ;;
        --port) PORT="${2:?--port needs a number}"; shift ;;
        --no-start) START=0 ;;
        --upgrade) ACTION=upgrade ;;
        --uninstall) ACTION=uninstall ;;
        --purge) PURGE=1 ;;
        --yes) ASSUME_YES=1 ;;
        --python) PYTHON_BIN="${2:?--python needs a path}"; shift ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown option: $1" ;;
    esac
    shift
done

if [ -n "$PORT" ]; then
    case "$PORT" in *[!0-9]*) die "--port must be a number" ;; esac
    { [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ]; } || die "--port must be 1-65535"
fi
if [ -n "$BIND" ] && ! printf '%s' "$BIND" | grep -Eq '^[0-9A-Za-z._-]+$|^[0-9A-Fa-f:.]+$'; then
    die "--bind: invalid address"
fi
[ "$PURGE" -eq 0 ] || [ "$ACTION" = uninstall ] || die "--purge only applies to --uninstall"
if [ -z "$DESTDIR" ] && [ "$(id -u)" -ne 0 ]; then die "must run as root"; fi

root() { echo "${DESTDIR%/}$1"; }
live() { [ -z "$DESTDIR" ]; }
env_file="$(root "$CONFDIR")/lulzvm.env"

guests_running() { pgrep -f 'qemu-system.* -name lulzvm-' >/dev/null 2>&1; }

confirm() {
    [ "$ASSUME_YES" -eq 1 ] && return 0
    [ -t 0 ] || die "$1 Re-run with --yes to confirm."
    read -r -p "$1 Type 'yes' to continue: " answer
    [ "$answer" = yes ] || die "aborted"
}

uninstall() {
    if guests_running; then
        echo "WARNING: QEMU guests are running. They keep running after the service is removed," >&2
        echo "         but nothing will manage them until lulzVM is installed again." >&2
    fi
    if [ "$PURGE" -eq 1 ]; then
        ! guests_running || die "refusing to purge while guests are running; shut them down first"
        confirm "This deletes $CONFDIR and $DATADIR, including all VM disks and the API key."
    fi
    if live; then
        systemctl disable --now "$UNIT" 2>/dev/null || true
    fi
    rm -f "$(root /etc/systemd/system)/$UNIT" "$(root /etc/logrotate.d)/lulzvm"
    rm -rf "$(root "$PREFIX")"
    live && systemctl daemon-reload
    if [ "$PURGE" -eq 1 ]; then
        rm -rf "$(root "$CONFDIR")" "$(root "$DATADIR")"
        info "lulzVM removed, configuration and data deleted"
    else
        info "lulzVM removed; $CONFDIR and $DATADIR were kept"
    fi
}

os_family() {
    local id="" like=""
    if [ -r /etc/os-release ]; then
        # shellcheck disable=SC1091
        id="$(. /etc/os-release && echo "${ID:-}")"
        # shellcheck disable=SC1091
        like="$(. /etc/os-release && echo "${ID_LIKE:-}")"
    fi
    case " $id $like " in
        *" debian "*|*" ubuntu "*) echo debian ;;
        *" rhel "*|*" fedora "*|*" centos "*) echo rhel ;;
        *) echo unknown ;;
    esac
}

install_packages() {
    live || return 0
    local family
    family="$(os_family)"
    info "Installing system packages ($family)"
    case "$family" in
        debian)
            export DEBIAN_FRONTEND=noninteractive
            apt-get update -qq
            apt-get install -y --no-install-recommends \
                qemu-system-x86 qemu-utils ovmf iproute2 python3 python3-venv ca-certificates
            if [ "$WITH_LXC" -eq 1 ]; then apt-get install -y --no-install-recommends lxc gnupg xz-utils; fi
            ;;
        rhel)
            dnf install -y qemu-kvm qemu-img edk2-ovmf iproute ca-certificates
            if ! command -v qemu-system-x86_64 >/dev/null 2>&1 && [ -x /usr/libexec/qemu-kvm ]; then
                ln -sf /usr/libexec/qemu-kvm /usr/local/bin/qemu-system-x86_64
            fi
            if [ "$WITH_LXC" -eq 1 ]; then
                dnf install -y lxc lxc-templates gnupg2 xz || echo "WARNING: LXC packages are not available (EPEL?)" >&2
            fi
            ;;
        *) die "unsupported distribution: install qemu-system-x86, qemu-utils, OVMF, iproute2 and Python >= 3.12 yourself" ;;
    esac
}

python_ok() { "$1" -c 'import sys, venv; sys.exit(sys.version_info < (3, 12))' 2>/dev/null; }

find_python() {
    if [ -n "$PYTHON_BIN" ]; then python_ok "$PYTHON_BIN" || die "$PYTHON_BIN is not Python >= 3.12 with venv"; return; fi
    local candidate
    for candidate in python3.14 python3.13 python3.12 python3; do
        if command -v "$candidate" >/dev/null 2>&1 && python_ok "$candidate"; then
            PYTHON_BIN="$(command -v "$candidate")"; return
        fi
    done
    if live && [ "$(os_family)" = rhel ]; then
        dnf install -y python3.12
        PYTHON_BIN="$(command -v python3.12)"; return
    fi
    die "Python >= 3.12 with the venv module is required (Debian 12 ships 3.11: use Debian 13, Ubuntu 24.04+, or pass --python)"
}

set_env() {
    local key="$1" value="$2" tmp
    tmp="$(mktemp "$env_file.XXXXXX")"
    if grep -q "^$key=" "$env_file"; then
        sed "s|^$key=.*|$key=$value|" "$env_file" >"$tmp"
    else
        { cat "$env_file"; echo "$key=$value"; } >"$tmp"
    fi
    chmod 600 "$tmp"
    mv "$tmp" "$env_file"
}

write_config() {
    install -d -m 750 "$(root "$CONFDIR")" "$(root "$DATADIR")"
    NEW_KEY=""
    if [ ! -e "$env_file" ]; then
        NEW_KEY="$("$PYTHON_BIN" -c 'import secrets; print(secrets.token_urlsafe(32))')"
        umask 077
        cat >"$env_file" <<ENV
# lulzVM configuration; restart after editing: systemctl restart lulzvm
LULZVM_HOST=${BIND:-127.0.0.1}
LULZVM_PORT=${PORT:-8006}
LULZVM_API_KEY=$NEW_KEY
# Trust X-Forwarded-* only from your reverse proxy (addresses or CIDRs, comma separated):
#LULZVM_TRUSTED_PROXIES=127.0.0.1
#LULZVM_LOG_FORMAT=json
#LULZVM_NODE_NAME=lulzvm
ENV
        umask 022
        info "Wrote $CONFDIR/lulzvm.env"
    else
        info "Keeping existing $CONFDIR/lulzvm.env"
        chmod 600 "$env_file"
        [ -z "$BIND" ] || set_env LULZVM_HOST "$BIND"
        [ -z "$PORT" ] || set_env LULZVM_PORT "$PORT"
    fi
}

install_files() {
    local dest
    dest="$(root "$PREFIX")"
    info "Installing program files to $PREFIX"
    install -d -m 755 "$dest"
    local item
    for item in backend static deploy; do
        rm -rf "${dest:?}/$item"
        cp -a "$SRC/$item" "$dest/$item"
    done
    find "$dest" -name __pycache__ -prune -exec rm -rf {} +
    install -m 644 "$SRC/requirements.txt" "$dest/requirements.txt"
    local version
    version="$(sed -n 's/^__version__ = "\(.*\)"/\1/p' "$SRC/backend/app/__init__.py")"
    echo "$version" >"$dest/VERSION"

    if [ -x "$dest/venv/bin/python" ] && ! python_ok "$dest/venv/bin/python"; then rm -rf "${dest:?}/venv"; fi
    [ -x "$dest/venv/bin/python" ] || "$PYTHON_BIN" -m venv "$dest/venv"
    info "Installing Python dependencies"
    "$dest/venv/bin/pip" install --quiet --disable-pip-version-check --no-cache-dir -r "$dest/requirements.txt"
    "$dest/venv/bin/python" -m compileall -q "$dest/backend"

    install -d "$(root /etc/systemd/system)"
    sed "s|/opt/lulzvm|$PREFIX|g" "$SRC/deploy/lulzvm.service" >"$(root /etc/systemd/system)/$UNIT"
    chmod 644 "$(root /etc/systemd/system)/$UNIT"
    if [ -d "$(root /etc/logrotate.d)" ] || ! live; then
        install -d "$(root /etc/logrotate.d)"
        install -m 644 "$SRC/deploy/lulzvm.logrotate" "$(root /etc/logrotate.d)/lulzvm"
    fi
}

wait_healthy() {
    local port
    port="$(sed -n 's/^LULZVM_PORT=//p' "$env_file")"
    for _ in $(seq 1 30); do
        if "$PREFIX/venv/bin/python" -c "import sys, urllib.request; urllib.request.urlopen('http://127.0.0.1:${port:-8006}/api/health', timeout=2)" 2>/dev/null; then
            return 0
        fi
        sleep 1
    done
    echo "WARNING: the service did not answer on /api/health within 30s; check: journalctl -u lulzvm -n 50" >&2
    return 1
}

install_or_upgrade() {
    if [ "$ACTION" = upgrade ] && [ ! -d "$(root "$PREFIX")/backend" ]; then die "no existing install under $PREFIX"; fi
    install_packages
    find_python
    install_files
    write_config
    if live; then
        systemctl daemon-reload
        systemctl enable "$UNIT" >/dev/null 2>&1
        if [ "$START" -eq 1 ]; then
            systemctl restart "$UNIT"
            wait_healthy || true
        fi
    fi
    summary
}

summary() {
    local host port
    host="$(sed -n 's/^LULZVM_HOST=//p' "$env_file")"
    port="$(sed -n 's/^LULZVM_PORT=//p' "$env_file")"
    echo
    info "lulzVM $(cat "$(root "$PREFIX")/VERSION") installed"
    echo "    Listening on ${host:-127.0.0.1}:${port:-8006} (edit $CONFDIR/lulzvm.env, then systemctl restart lulzvm)"
    if [ -n "$NEW_KEY" ]; then
        echo "    API key:      $NEW_KEY"
        echo "    Save it now; it is stored only in $CONFDIR/lulzvm.env (mode 600)."
    fi
    case "${host:-127.0.0.1}" in
        127.*|localhost|::1|"[::1]") echo "    Put a TLS reverse proxy in front: see docs/DEPLOY.md and deploy/Caddyfile.example" ;;
        *) echo "    This listener is reachable from the network over plain HTTP; use TLS (docs/DEPLOY.md)." ;;
    esac
    if ! live; then echo "    Staged under ${DESTDIR}: no packages were installed and no service was started."; fi
    if live && [ "$START" -eq 0 ]; then echo "    Not started: systemctl start lulzvm"; fi
}

case "$ACTION" in
    uninstall) uninstall ;;
    *) install_or_upgrade ;;
esac
