# lulzVM

<p align="center"><img src="static/logo.png" alt="lulzVM" width="300"></p>

Web console for QEMU/KVM virtual machines and LXC containers on a single Linux host, with a Proxmox-like layout (resource tree, tabbed panels, task log) and a modern, themeable interface. FastAPI backend, static ES-module frontend, no database: configuration lives in TOML files.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/datacenter-dark.png">
  <img src="docs/screenshots/datacenter-light.png" alt="Datacenter dashboard with resource tiles and guest list">
</picture>

## Screenshots

The interface follows your system theme and has a manual light/dark switch. These images switch with your GitHub theme.

| | |
|---|---|
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/vm-summary-dark.png"><img src="docs/screenshots/vm-summary-light.png" alt="VM summary"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/vm-hardware-dark.png"><img src="docs/screenshots/vm-hardware-light.png" alt="VM hardware tab"></picture> |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/create-vm-dark.png"><img src="docs/screenshots/create-vm-light.png" alt="Create VM wizard with size presets"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/vm-console-dark.png"><img src="docs/screenshots/vm-console-light.png" alt="VM console (noVNC)"></picture> |

The screenshots run against the built-in demo data (`LULZVM_DEV_FAKE=1`, see Development).

## Quick start

Native install on a Linux server (Ubuntu 24.04+, Debian 13+, RHEL 9+), as root from a [release tarball](https://github.com/Bobbydelhi/lulzvm/releases):

```bash
tar -xzf lulzvm-<version>.tar.gz && cd lulzvm-<version>
sudo ./deploy/install.sh        # installs QEMU, a systemd service and a random API key (printed once)
```

The service listens on `127.0.0.1:8006`. Put a TLS reverse proxy in front ([Caddy](deploy/Caddyfile.example) or [nginx](deploy/nginx.conf.example)) and sign in with the API key.

Docker:

```bash
cp .env.example .env            # set LULZVM_API_KEY
docker compose up -d --build    # UI on http://127.0.0.1:8006
```

Guests run inside the container and stop with it, and VM bridges stay inside its network namespace unless you use `network_mode: host`. LXC containers need `docker compose --profile lxc up -d lulzvm-lxc`. Everything about production setup (proxy, TLS, firewall, bridges, backups, upgrades, security model) is in [docs/DEPLOY.md](docs/DEPLOY.md).

## Configuration

Environment variables, all optional (full list and semantics in [docs/DEPLOY.md](docs/DEPLOY.md#configuration)):

| Variable | Default | Meaning |
|---|---|---|
| `LULZVM_HOST`, `LULZVM_PORT` | `127.0.0.1`, `8006` | Listen address. Listening on another interface without an API key is refused unless `LULZVM_ALLOW_NO_AUTH=1`. |
| `LULZVM_API_KEY` | empty | When set, every API call needs `X-API-Key: <key>` (or `Authorization: Bearer`). Empty means LAN mode: mutations only require `X-Requested-With: XMLHttpRequest`. |
| `LULZVM_TRUSTED_PROXIES` | empty | Proxy addresses whose `X-Forwarded-*` headers are trusted. |
| `LULZVM_NODE_NAME` | `lulzvm` | Node name shown in the UI and in task ids. |
| `LULZVM_LOG_LEVEL`, `LULZVM_LOG_FORMAT` | `INFO`, `text` | `json` for structured logs. |
| `LULZVM_ENABLE_DOCS` | off | Serve `/docs` and `/openapi.json`. |
| `LULZVM_CONFIG_DIR`, `LULZVM_DATA_DIR`, `LULZVM_RUN_DIR`, `LULZVM_LXC_DIR` | `/etc/lulzvm`, `/var/lib/lulzvm`, `/run/lulzvm`, `/var/lib/lxc` | |
| `LULZVM_MAX_ISO_UPLOAD_BYTES`, `LULZVM_MAX_BODY_BYTES` | 8 GiB, 1 MiB | Upload and JSON body limits. |

Without an API key anyone who can reach the port controls the host. Keep it on a trusted network or behind an authenticating reverse proxy.

## Networking

Create a bridge under *Network* on the node, attach a physical interface if the guests need the LAN, then apply the configuration. Applying reconciles the kernel with the saved bridges and logs every `ip` command in the task. A VM, NIC or bridge change naming a bridge that does not exist is rejected when saved, and a VM refuses to start if a bridge disappeared.

## API

Interactive reference at `/docs` when `LULZVM_ENABLE_DOCS=1`. Operations that touch the hypervisor (start, stop, container create, network apply) answer `202 {"upid": ...}` and run as tasks: poll `/api/tasks/{upid}/status` and `/api/tasks/{upid}/log`. Errors are always `{"detail": "..."}`.

## Development

```bash
pip install -r requirements-dev.txt
python -m pytest -q tests
ruff check backend tests
```

The UI and the API can be developed without qemu or LXC, on any OS, including Windows and macOS. In dev-fake mode the hypervisors are replaced by an in-memory fake (tasks take 1-3 seconds, VNC shows a placeholder screen), and the console starts empty, exactly as a fresh install would:

```bash
LULZVM_DEV_FAKE=1 LULZVM_CONFIG_DIR=/tmp/lz/c LULZVM_DATA_DIR=/tmp/lz/d LULZVM_RUN_DIR=/tmp/lz/r \
  LULZVM_LXC_DIR=/tmp/lz/lxc python -m uvicorn main:app --app-dir backend --port 8006 \
  --forwarded-allow-ips=
```

Add `LULZVM_DEV_SEED=1` to start instead with 3 VMs, 2 containers and a storage pool already in place, for a quick look without creating anything by hand (this is what the screenshots above use).

`--forwarded-allow-ips=` stops this bare uvicorn command from trusting `X-Forwarded-For`/`X-Forwarded-Proto` from anyone, which otherwise lets a local client dodge the auth rate limit or get a real IP banned by spoofing those headers. The production entry point (`python -m lulzvm`, see [Deploying on a server](docs/DEPLOY.md)) ties this to `LULZVM_TRUSTED_PROXIES` correctly; use it instead of this bare command for anything beyond local development.

### Testing

```bash
python -m pytest -q tests          # backend, a few seconds, no qemu/LXC needed
ruff check backend tests
```

Browser end-to-end tests (Node + Playwright, not a Python dependency) start their own dev-fake server on a free port with throw-away data directories:

```bash
npm i -g playwright && npx playwright install chromium     # once
NODE_PATH="$(npm root -g)" node tests/e2e/run.mjs           # add --headed to watch, --only=<text> to filter
```

The scenarios cover the VM and container lifecycle, console, hardware editing, ISO upload, bridges, task failures (`/api/dev/fail-next`), API-key login, a server outage with recovery, and polling/WebSocket leaks. Known frontend bugs are marked `xfail` in `tests/e2e/run.mjs`: they must keep failing until fixed, then the flag is removed.

Layout: `backend/app/routers` (HTTP), `services` (business rules and tasks), `runtime` (qemu, QMP, LXC and `ip` calls), `storage_repo.py` (TOML files), `dev_fake.py`, `lulzvm/` (production entry point, `python -m lulzvm` from `backend/`), `deploy/` (installer, systemd unit, proxy examples, backup).

## License

MIT, see [LICENSE](LICENSE).
