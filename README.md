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

## Run with Docker

```bash
docker compose up -d --build   # virtual machines; UI on http://<host>:8006
```

The default service runs VMs only. VM bridges need the host network namespace to reach your LAN, so on a Linux server replace `ports` with `network_mode: host` in `docker-compose.yml`. The host needs `/dev/kvm` (the VMs fall back to TCG emulation without it) and `/dev/net/tun`.

LXC containers need a privileged service with access to the host cgroups:

```bash
docker compose --profile lxc up -d lulzvm-lxc
```

Volumes: `lulzvm_data` (`/var/lib/lulzvm`: disk images, ISOs, task history, UEFI NVRAM), `lulzvm_config` (`/etc/lulzvm`: VM, container, storage and network TOML), and for LXC `lulzvm_lxc` and `lulzvm_lxc_cache`.

## Configuration

Environment variables, all optional:

| Variable | Default | Meaning |
|---|---|---|
| `LULZVM_API_KEY` | empty | When set, every API call needs `X-API-Key: <key>` (or `Authorization: Bearer`). Empty means LAN mode: mutations only require `X-Requested-With: XMLHttpRequest`. |
| `LULZVM_NODE_NAME` | `lulzvm` | Node name shown in the UI and in task ids. |
| `LULZVM_LOG_LEVEL` | `INFO` | |
| `LULZVM_CONFIG_DIR`, `LULZVM_DATA_DIR`, `LULZVM_RUN_DIR`, `LULZVM_LXC_DIR` | `/etc/lulzvm`, `/var/lib/lulzvm`, `/run/lulzvm`, `/var/lib/lxc` | |
| `LULZVM_MAX_ISO_UPLOAD_BYTES` | 8 GiB | |

Without an API key anyone who can reach port 8006 controls the host. Keep it on a trusted network or behind an authenticating reverse proxy.

## Networking

Create a bridge under *Network* on the node, attach a physical interface if the guests need the LAN, then apply the configuration. Applying reconciles the kernel with the saved bridges and logs every `ip` command in the task. A VM refuses to start if one of its bridges does not exist.

## API

Interactive reference at `/docs`; the contract is described in `docs/ARCHITECTURE.md`. Operations that touch the hypervisor (start, stop, container create, network apply) answer `202 {"upid": ...}` and run as tasks: poll `/api/tasks/{upid}/status` and `/api/tasks/{upid}/log`. Errors are always `{"detail": "..."}`.

## Development

```bash
pip install -r requirements-dev.txt
python -m pytest -q tests
ruff check backend tests
```

The UI and the API can be developed without qemu or LXC. In dev-fake mode the hypervisors are replaced by an in-memory fake with seeded data (3 VMs, 2 containers, one storage pool, tasks that take 1-3 seconds, a placeholder VNC screen):

```bash
LULZVM_DEV_FAKE=1 LULZVM_CONFIG_DIR=/tmp/lz/c LULZVM_DATA_DIR=/tmp/lz/d LULZVM_RUN_DIR=/tmp/lz/r \
  LULZVM_LXC_DIR=/tmp/lz/lxc python -m uvicorn main:app --app-dir backend --port 8006
```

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

Layout: `backend/app/routers` (HTTP), `services` (business rules and tasks), `runtime` (qemu, QMP, LXC and `ip` calls), `storage_repo.py` (TOML files), `dev_fake.py`.

## License

MIT, see [LICENSE](LICENSE).
