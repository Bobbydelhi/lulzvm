# Deploying lulzVM on a server

lulzVM is a single-node, single-tenant web console. It runs as root on the hypervisor host, starts QEMU and LXC through the host's own tools, and keeps its state in TOML files. Run it natively under systemd for production; Docker is supported but ties the guests' lifetime to the container.

## Host requirements

- x86_64 Linux with systemd: Ubuntu 24.04+, Debian 13+, RHEL/Rocky/Alma 9+ (Python 3.12 is installed from AppStream). Debian 12 ships Python 3.11, which is too old; pass `--python` with a 3.12+ interpreter.
- Hardware virtualisation (`/dev/kvm`). Without it guests fall back to TCG emulation, which is very slow.
- Root access, `qemu-system-x86_64`, `qemu-img`, `ip` (iproute2), OVMF for UEFI guests, optionally LXC.
- Disk space for images under `/var/lib/lulzvm` (or other storage pools you configure).

## Native install

```bash
VERSION=3.0.0
curl -LO https://github.com/Bobbydelhi/lulzvm/releases/download/v$VERSION/lulzvm-$VERSION.tar.gz
curl -LO https://github.com/Bobbydelhi/lulzvm/releases/download/v$VERSION/lulzvm-$VERSION.tar.gz.sha256
sha256sum -c lulzvm-$VERSION.tar.gz.sha256
tar -xzf lulzvm-$VERSION.tar.gz && cd lulzvm-$VERSION
sudo ./deploy/install.sh            # add --with-lxc for containers
```

The installer is idempotent. It installs the system packages (apt or dnf), creates `/opt/lulzvm` with a virtualenv, writes `/etc/lulzvm/lulzvm.env` (mode 600) with a random API key, installs and starts `lulzvm.service`, and prints the key once. The service listens on `127.0.0.1:8006` by default; put a TLS proxy in front (below).

| Flag | Effect |
|---|---|
| `--with-lxc` | install LXC as well |
| `--bind ADDR`, `--port N` | listen address and port (stored in `lulzvm.env`) |
| `--no-start` | install and enable, do not start |
| `--upgrade` | replace program files; configuration and data are kept |
| `--uninstall` | remove the service and `/opt/lulzvm`; configuration and data are kept |
| `--uninstall --purge` | also delete `/etc/lulzvm` and `/var/lib/lulzvm` (asks for confirmation) |
| `--python PATH` | interpreter (>= 3.12) for the virtualenv |

`DESTDIR=/some/dir ./deploy/install.sh` stages the files under that root without installing packages or touching systemd.

> **Note:** the `release.yml` workflow (tag push → version check → tarball → container image published to GHCR) has only been checked by reading it, not by actually pushing a `vX.Y.Z` tag on GitHub. Before cutting the first real release, confirm: the repository (or organization) grants the workflow's `GITHUB_TOKEN` `contents: write` (to attach the tarball to the GitHub Release) and `packages: write` (to push the image to `ghcr.io/bobbydelhi/lulzvm`); that `backend/app/__init__.py`'s `__version__` matches the tag being pushed, since the workflow aborts otherwise; and that GHCR package visibility/permissions are what you expect once the first image lands.

Layout: program in `/opt/lulzvm`, configuration in `/etc/lulzvm` (`lulzvm.env`, `vms/`, `containers/`, `storage.toml`, `network.toml`), state in `/var/lib/lulzvm` (images, ISOs, UEFI variables, task history), pidfiles and sockets in `/run/lulzvm`. Service logs go to journald: `journalctl -u lulzvm -f`.

## Configuration

Set in `/etc/lulzvm/lulzvm.env`; restart with `systemctl restart lulzvm`.

| Variable | Default | Meaning |
|---|---|---|
| `LULZVM_HOST`, `LULZVM_PORT` | `127.0.0.1`, `8006` | Listen address. The Docker image sets `0.0.0.0`. |
| `LULZVM_API_KEY` | none | Required on every API call (`X-API-Key` or `Authorization: Bearer`) and WebSocket. |
| `LULZVM_ALLOW_NO_AUTH` | off | The service refuses to start on a non-loopback address without an API key; `1` overrides this and logs a warning. |
| `LULZVM_TRUSTED_PROXIES` | none | Addresses or CIDRs whose `X-Forwarded-*` headers are honoured. Leave empty without a proxy. |
| `LULZVM_LOG_FORMAT`, `LULZVM_LOG_LEVEL` | `text`, `INFO` | `json` emits one JSON object per line. |
| `LULZVM_ENABLE_DOCS` | off | `1` serves `/docs` and `/openapi.json` without authentication. |
| `LULZVM_MAX_BODY_BYTES` | 1 MiB | Limit for JSON requests (413 above it). |
| `LULZVM_MAX_ISO_UPLOAD_BYTES` | 8 GiB | Limit for ISO uploads. |
| `LULZVM_NODE_NAME` | `lulzvm` | Name shown in the UI and task ids. |
| `LULZVM_CONFIG_DIR`, `LULZVM_DATA_DIR`, `LULZVM_RUN_DIR`, `LULZVM_LXC_DIR` | `/etc/lulzvm`, `/var/lib/lulzvm`, `/run/lulzvm`, `/var/lib/lxc` | |

Health probes: `GET /api/health` is liveness only. `GET /api/ready` answers 503 until the directories are writable, `qemu-img`, `qemu-system-x86_64` and `ip` exist and startup recovery finished; `/dev/kvm` and LXC are reported but optional. Neither endpoint needs a key and neither reports paths or versions.

Custom storage pools outside `/var/lib/lulzvm` must be writable for the sandboxed service. Add a drop-in with `systemctl edit lulzvm`:

```ini
[Service]
ReadWritePaths=/mnt/vmstore
```

## Reverse proxy and TLS

Do not expose port 8006 directly: lulzVM speaks plain HTTP. Use [`deploy/Caddyfile.example`](../deploy/Caddyfile.example) (automatic certificates) or [`deploy/nginx.conf.example`](../deploy/nginx.conf.example). Both proxy the VNC WebSocket (`/api/vms/<id>/vnc`), allow ISO uploads above 8 GiB, use long timeouts and forward `X-Forwarded-*`. Then set `LULZVM_TRUSTED_PROXIES=127.0.0.1` (the proxy's address as lulzVM sees it) and restart. The nginx example also rate-limits `/api`.

The app itself also limits failed API-key attempts: 10 invalid keys from the same client IP within 60 seconds get a `429` with `Retry-After` until the window clears, independently of any proxy-level limit. This is an in-memory, per-process counter (it resets on restart and is not shared across replicas), so it is not a substitute for `limit_req` in front of the whole app, just a backstop against key-guessing that reaches the backend. If you also set `limit_req` in nginx (or an equivalent in Caddy), keep it looser than or roughly matched to this budget rather than much stricter — a nginx limit tighter than ~10 req/60s on `/api/*` will make legitimate clients hit the proxy's `429` first and mask the app's own message, while a nginx limit much looser than the app's only matters for non-auth endpoints. There is no need to special-case the API-key path in the proxy config for this to work correctly.

## API key

The installer generates a 256-bit key. The UI asks for it on first use and keeps it in the browser session. Rotate it by editing `LULZVM_API_KEY` and restarting the service; all clients must sign in again. Treat `lulzvm.env` and backups as secrets.

## Firewall

Only the proxy's ports need to be open (80 and 443). Port 8006 stays on loopback. Consoles are tunnelled through the WebSocket over a Unix socket, so no VNC ports are opened on the host. Example:

```bash
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw enable
```

## Networks and bridges

Guests attach to Linux bridges. A VM, NIC or bridge change that names a bridge that does not exist is rejected when saved. A bridge counts as existing if it is defined under *Network* (and applied) or already present on the host, for example one created by netplan or NetworkManager.

- Isolated bridge: create it under *Network* with an address and no ports, then *Apply*.
- Guests on the LAN: the uplink must be a port of the bridge, and the host's IP address must move to the bridge. Doing this over SSH on the same interface cuts the connection. Prefer defining the host bridge in netplan/NetworkManager (so the host owns its own addressing) and select it for guests; do any change from the console.

Saved bridges are re-applied automatically whenever the service starts.

## Restarts and recovery

QEMU runs detached from the service, and the unit uses `KillMode=process`, so `systemctl restart lulzvm` and upgrades do not stop guests. After a restart the service re-adopts running VMs from their pidfiles, marks tasks that were running as interrupted, re-applies saved bridges and starts guests with *start at boot* that are not already running. `SIGTERM` stops only the service.

A host shutdown or reboot terminates QEMU processes abruptly (no ACPI shutdown). Shut guests down first. Guests marked start at boot come back when the host does.

## Backups and restore

```bash
sudo /opt/lulzvm/deploy/backup.sh --keep 14          # /var/backups/lulzvm/lulzvm-<host>-<date>.tar.gz
sudo /opt/lulzvm/deploy/backup.sh --with-images      # also disks and ISOs (large)
```

The archive holds `/etc/lulzvm` (including the API key, mode 600) and `/var/lib/lulzvm` without `images/`: guest definitions, UEFI variables and task history. Disk images, and storage pools elsewhere, need their own backup (filesystem or LVM snapshots, or shut the VM down and copy); `--with-images` copies disks of running guests without quiescing them.

To restore on a fresh install, stop the service, then:

```bash
sudo systemctl stop lulzvm
sudo tar -xzpf lulzvm-host-20260101-030000.tar.gz -C /
sudo systemctl start lulzvm
```

Schedule it with cron, for example `0 3 * * * root /opt/lulzvm/deploy/backup.sh --keep 14`.

## Upgrade and uninstall

```bash
tar -xzf lulzvm-NEW.tar.gz && cd lulzvm-NEW && sudo ./deploy/install.sh --upgrade
sudo /opt/lulzvm/deploy/install.sh --uninstall           # keeps /etc/lulzvm and /var/lib/lulzvm
```

Running guests keep running through an upgrade or uninstall.

## Docker

```bash
cp .env.example .env     # set LULZVM_API_KEY
docker compose up -d --build
```

The image (`ghcr.io/bobbydelhi/lulzvm`) runs as root inside the container: tap devices, bridges and `/dev/kvm` need `CAP_NET_ADMIN` and device access that an unprivileged user does not get without file capabilities. `docker-compose.yml` drops all other capabilities, sets `no-new-privileges`, mounts the root filesystem read-only, passes `/dev/kvm` and `/dev/net/tun`, rotates logs (10 MiB x 5) and uses an init process to reap QEMU processes. The LXC profile is privileged and uses the host network and cgroups.

Docker caveats: stopping or removing the container stops every guest; bridges created in a container with bridge networking are not on your LAN (use `network_mode: host` for that, which also makes `LULZVM_BIND` the listen address on the host). The port is published on `127.0.0.1` by default.

With automatic HTTPS:

```bash
docker compose -f deploy/docker-compose.proxy.yml --env-file .env up -d --build
```

This adds Caddy on 80/443 for `LULZVM_DOMAIN` and does not publish the lulzVM port.

## Troubleshooting

| Symptom | Check |
|---|---|
| Service exits at start: "Refusing to listen ... without LULZVM_API_KEY" | Set a key, or bind to `127.0.0.1`. |
| `/api/ready` returns 503 | Read the failing check name in the response, e.g. `qemu-img` missing or `data_dir` not writable. |
| VM starts slowly, `hypervisor_mode` is `tcg` | `/dev/kvm` missing: enable virtualisation in firmware, or nested virtualisation in the parent hypervisor. |
| "Bridge ... does not exist" | Create the bridge under *Network* and apply it, or define it on the host. |
| Console fails behind a proxy | The proxy must forward `Upgrade`/`Connection` for `/api/vms/*/vnc` (see the examples). |
| ISO upload fails with 413 or hangs | Raise `client_max_body_size`/`max_size` and `LULZVM_MAX_ISO_UPLOAD_BYTES`. |
| JSON requests fail with 413 | Increase `LULZVM_MAX_BODY_BYTES`. |
| Client addresses in logs are the proxy's | Set `LULZVM_TRUSTED_PROXIES`. |
| Logs | `journalctl -u lulzvm`; guest logs in `/var/lib/lulzvm/vms/<id>/qemu.log`; task logs in the UI. |

## Security model and limits

- One shared API key grants full control of the host: there are no users, roles or audit trail. The service runs as root, so a key leak is a host compromise. Keep it behind TLS and a firewall.
- The key is compared in constant time. The app also rate-limits repeated failed keys per client IP (10 failures / 60s, in-memory, per process); see [Reverse proxy and TLS](#reverse-proxy-and-tls) for how this interacts with a proxy-level `limit_req`. This limiter covers the regular HTTP API only: the VNC console WebSocket (`/api/vms/<id>/vnc`) checks the API key but does not go through it, so a brute-force attempt sent over the WebSocket upgrade is not throttled by the app. Put the proxy-level `limit_req` (or equivalent) in front of that path too if that matters for your deployment.
- Without a key (loopback only) mutating requests need `X-Requested-With: XMLHttpRequest` as CSRF protection; anyone with local access can still use the API.
- `X-Forwarded-*` headers are ignored unless `LULZVM_TRUSTED_PROXIES` lists the sender. Trust is decided purely by the direct peer's IP address matching that list, there is no shared secret between lulzVM and the proxy; anyone who can reach lulzVM directly from a trusted IP (e.g. another process on the proxy host) can forge `X-Forwarded-For`/`X-Forwarded-Proto`. This is the same trust model used by nginx/Caddy's own `real_ip`/`trusted_proxies` settings and is fine as long as `LULZVM_TRUSTED_PROXIES` is kept narrow and the host isn't shared with untrusted processes.
- The systemd unit applies `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp` and `NoNewPrivileges`; it cannot drop root, use `PrivateDevices`, or forbid writable-executable memory (TCG), because QEMU and LXC need them. LXC under this sandbox is untested.
- Single node, single process: no clustering, live migration or HA. Task history and events are kept in memory and files, not a database.
- Interactive API docs are disabled unless `LULZVM_ENABLE_DOCS=1`.
