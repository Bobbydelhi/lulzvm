# lulzVM - Arquitectura y contrato de trabajo (v3)

Documento de trabajo para los tres desarrolladores (A backend, B CSS, C frontend) y para QA.
Convenciones: `ruta:línea` referido al commit actual (60223a9). "PVE" = Proxmox VE.

Objetivo: UI indistinguible a primera vista de la consola de PVE (3 zonas, densidad ExtJS) y backend sin bugs ni código inflado.

---

## 0. Decisiones de arquitectura (cerradas, no se discuten en implementación)

1. UI solo en inglés, sin catálogo i18n (PVE por defecto tampoco lo tiene en este contexto). Se borra `i18n.js` y todo `data-i18n`.
2. Un solo ID space para guests: un `vmid` no puede existir a la vez como VM y CT (como PVE). El tree usa `type/id` (`qemu/100`, `lxc/200`).
3. Operaciones que tocan el hipervisor o tardan devuelven `202 {"upid": "UPID:..."}` y corren como tarea en background. El cliente consulta `/api/tasks/{upid}/...`. Config pura (crear/editar VM, bridges) es síncrona, pero también deja una tarea terminada en el historial.
4. Unidades: endpoints nuevos usan estilo PVE (bytes, `cpu` como fracción 0..1, epoch en segundos). Endpoints legacy conservan GB/porcentajes tal cual (no se rompen).
5. Se elimina todo "modo simulado" de producción (`strict_hypervisor`, `dev-simulated`, `ftruncate` en vez de `qemu-img`, rmtree en vez de `lxc-destroy`). Sin qemu/lxc el error es `503`. Para desarrollar sin qemu existe `LULZVM_DEV_FAKE=1` (ver 4.A).
6. Errores: siempre `{"detail": "<texto>"}` (422 de pydantic: `{"detail":[{loc,msg,type}]}`), manejados por UN exception handler (ver 1.3).
7. Auth se mantiene (header `X-API-Key`/`Authorization: Bearer`, CSRF `X-Requested-With`), pero simplificada.

---

## 1. Auditoría backend (prioridad P0 = roto/pérdida de datos, P1 = incorrecto, P2 = calidad, P3 = limpieza)

### 1.1 Bugs reales

| Pri | Dónde | Problema | Arreglo |
|---|---|---|---|
| P0 | `main.py:92-101`, `api/vms.py:162,172`, `containers.py:28,36`, `nodes.py:143`, `storage.py:368` | Rutas definidas con `"/"`: `GET /api/vms`, `/api/nodes`, `/api/storage` dan **404** (el mount estático en `/` captura antes que el redirect de slash). Verificado. | Definir ruta canónica sin barra + alias con barra (`include_in_schema=False`). |
| P0 | `qemu/qemu_adapter.py:244-258` | NIC: `-netdev tap,...,script=no` crea el tap pero **nadie lo mete en el bridge** ni lo levanta. Las VMs no tienen red. `NICConfig.bridge`/`vlan` nunca se usan en el comando. | Tras arrancar qemu: `ip link set tap<vmid>i<n> master <bridge>` + `up`; si el bridge no existe, fallar el start con mensaje claro. `vlan`: implementar (`bridge vlan add`) o borrar el campo. |
| P0 | `services/vm_service.py:395-411` + `static/app.js:696` | `create` solo escribe el TOML; el disco lo crea el frontend con otra llamada (`/storage/create-disk`). Si falla la 2ª llamada o se llama solo la API, `start` revienta (`qemu_adapter.py:217`). Disco huérfano si falla la 1ª. | `POST /api/vms` crea los discos (`qemu-img`) dentro de la tarea/operación y revierte si falla. Frontend deja de llamar `create-disk`. |
| P0 | `system/node_monitor.py:415-424` | `create_disk` **sobrescribe** un disco existente (`qemu-img create` y `O_TRUNC`) sin comprobar. Pérdida de datos. | `409` si existe (`O_EXCL`/`exists()`). |
| P0 | `api/storage.py:509-536`, `node_monitor.py:435-441` | Se puede borrar un ISO/disco **referenciado por una VM** (incluso en ejecución). | `409` si algún VM lo referencia (disks[].file o boot.cdrom). |
| P1 | `models.py:211-294` (`CreateVMRequest.to_domain`), `api/vms.py:172` | `cdrom` acepta cualquier string (verificado `../../etc/passwd` → 201). Falla recién en `start`. Tampoco se valida que exista. | Validar contra el listado de ISOs del pool en create/update (`400`). |
| P1 | `qemu_adapter.py:137` + compose `/run/lulzvm` tmpfs | NVRAM UEFI (`ovmf-vars-<id>.fd`) vive en `run_dir` (tmpfs) → se pierde en cada reinicio del contenedor. | Guardar en `data_dir/vms/<id>/ovmf-vars.fd`; borrar al destruir la VM. |
| P1 | `vm_service.py:514-522` | `delete` deja ficheros de disco y vars OVMF. | `?purge=true` (default) borra discos propios (`vm-<id>-disk-*`) y vars. |
| P1 | `qemu_adapter.py:312-351`, `api/vms.py:270` | `stop` graceful **bloquea la petición HTTP hasta 30 s** (60×0.5 s) y mantiene el lock; si QMP falla hace SIGKILL inmediato aunque el usuario pidió "graceful". | Mover a tarea; si QMP falla → error de tarea, no kill silencioso; `force` = kill explícito. |
| P1 | `qemu_adapter.py:260-261`, `vm_service.py:364`, `models.py:361` | VNC port = `5900 + vmid % 55000`: colisiones (100 y 55100), duplicado en 3 sitios, `vnc_port ge=5900 le=65535` incoherente con vmid hasta 999 999 999. | `-vnc unix:<run_dir>/vnc-<vmid>.sock` y el proxy WS usa `asyncio.open_unix_connection`. Campo `vnc_port` queda `null` en respuestas (compat) y se elimina de `UpdateVMRequest`. |
| P1 | `qemu_adapter.py:238-242` | `-cdrom` + `-boot order=dc` junto a `bootindex` en discos: `-boot order` se ignora/avisa. Con `-nodefaults` el cdrom implícito es frágil. | `-drive if=none,id=cd0,media=cdrom,readonly=on,file=...` + `-device ide-cd,drive=cd0,bootindex=0` (o sata en q35). |
| P1 | `node_monitor.py:706-709` | Plantilla CT mal mapeada: `debian-12-standard` → release `"12"`, `ubuntu-24.04-standard` → `"24.04"`; el template `download` de LXC exige `bookworm`/`noble`. **Crear CT falla** salvo alpine. | Tabla servidor `{template: (dist, release, label)}`; endpoint `GET /api/containers/templates`. |
| P1 | `node_monitor.py:652` | `lxc.cgroup2.cpuset.cpus = 0-{cores-1}`: falla al arrancar si cores > CPUs del host (validación llega a 256). | Usar `lxc.cgroup2.cpu.max` o clamp a `os.cpu_count()`. |
| P1 | `node_monitor.py:734,749` | `_write_lxc_config` **reescribe** el `config` que `lxc-create` ya generó (pierde `lxc.arch`, includes de la plantilla). | Anexar/parchear solo las claves gestionadas. |
| P1 | `node_monitor.py:614-621`, llamado en `get_all` por cada CT (`:681`) desde handlers `async` (`api/containers.py:28`) | `subprocess.run` bloqueante (timeout 2 s ×N) dentro del event loop. | `asyncio.create_subprocess_exec` o `run_in_executor`; una sola llamada `lxc-ls -f` para todos. |
| P1 | `docker-compose.yml:2-25`, `Dockerfile` | Compose: `cap_drop: ALL`, `read_only: true`, sin `SYS_ADMIN` ni cgroups, `/var/cache/lxc` no escribible → **LXC no puede funcionar** como está desplegado. `README` dice "Privileged container" (falso). `/var/log/lulzvm` tmpfs → se pierden logs y tareas. VMs con bridge requieren `network_mode: host` (el bridge dentro del netns del contenedor no tiene uplink). | Separar perfil: compose por defecto solo VMs (+`NET_ADMIN`, host network documentado); perfil `lxc` con `privileged`/cgroup rw y `/var/cache/lxc` volumen. Tareas y logs a `data_dir` (volumen). `hostname: lulzvm`. |
| P1 | `node_monitor.py:216,248`, `NodeMonitor` | `hostname=socket.gethostname()` en Docker = id de contenedor aleatorio → nombre de nodo cambia. | Settings `node_name` (env `LULZVM_NODE_NAME`, default `lulzvm`). |
| P1 | `vm_service.py:401-409`, `:413-460`, `:462-481` | **Carreras**: create (check-then-save) sin lock; `update` (read-modify-write) concurrente con `start` (que guarda `status`) pierde cambios. Lock de adapter solo cubre start/stop/reset. | Lock `asyncio.Lock` por `vmid` en `VMService` (o serializar por vmid en el `TaskManager`) y **no persistir `status`**. |
| P1 | `toml_repository.py:235`, `vm_service.py:380-381` | `status` se persiste en TOML pero siempre se sobreescribe en lectura con el estado vivo → campo muerto; `VMStatus.ERROR`/`PAUSED` nunca visibles (`:475`). | Quitar `status` del TOML. Estado = derivado (pid vivo + QMP `query-status` para `paused`). |
| P1 | Nada implementa `onboot` / `autostart` | Se guardan pero ningún código arranca guests al iniciar. | En `lifespan`: tarea de arranque secuencial de guests con `onboot`. |
| P1 | `vms.py:174-196` y similares | Mapeo de errores por **substring del mensaje** (`"already exists"`, `"not found"`, `"running"`) → frágil. `except FileNotFoundError` en start/stop (`:251,282,312`) es código muerto (el servicio ya lo envuelve en `HypervisorOperationError`) o mapea mal a 404. | Ver 1.3. |
| P2 | `qemu_adapter.py:312` | `_locks` dict crece sin límite; `IHypervisor.get_running_vmids` hace stat de pidfile + lectura `/proc` por VM en cada listado (OK, pero ver `get_stats`). | Limpiar locks al destruir. |
| P2 | `qemu_adapter.py:219` | Formato de disco inferido por extensión; `DiskConfig` no tiene `format`. `DiskBus` tiene `scsi` y `virtio-scsi` duplicados. Id por defecto `scsi0` con bus `virtio` (`models.py:101-102`, `:233`). | `DiskConfig.format`, ids `virtio0/scsi0/sata0/ide0` según bus; un único valor `scsi`. |
| P2 | `models.py:128-130` (`BootConfig.order`), `:154` (`VMOptions.agent`) | Campos sin efecto. | Borrar o implementar (`order` → bootindex; `agent` → `-device virtio-serial` + chardev qga). |
| P2 | `api/storage.py:451-499` | Upload sobrescribe (`os.replace`) un ISO existente (posiblemente montado). Nombres que empiezan por `.` pasan. | `409` si existe; rechazar nombres ocultos. |
| P2 | `storage.py:515-516` | `delete_iso` hace `resolve_safe_path` y luego `delete_disk` que lo repite. Ruta `DELETE /isos/{filename}` sombrea `pool_id=="isos"`. | Una sola ruta `DELETE /api/storage/{pool}/{filename}` (la legacy queda como alias). |
| P2 | `node_monitor.py:308-338` | `storage.toml` corrupto → `TOMLDecodeError` → 500 sin mensaje. `NetworkService.list_bridges` igual. | Capturar y devolver 500 con detalle legible (o recrear). |
| P2 | `node_monitor.py:507-537` | `apply_bridges` solo crea/sube; **no elimina** bridges borrados de config; errores de `ip` se ignoran (`_run_net_cmd` sin check, `:573-583`); `delete_bridge` no avisa si hay VMs/CTs usando el bridge. `_SKIP_IFACE_PREFIXES` oculta `lulzbr*`/`vmbr*` de `/interfaces` pero el UI quiere verlos. | `apply` reconcilia (crea/actualiza/elimina gestionados) y reporta cada fallo en el log de tarea; `409` al borrar bridge en uso. |
| P2 | `node_monitor.py:209-214` | `mem_used_gb` usa `psutil.used` pero `mem_percent` usa `psutil.percent` (definiciones distintas → barra y texto no cuadran). | `used = total - available` para ambos. |
| P2 | `vm_service.py:530` + falta endpoint | `VMService.get_stats` y `QemuAdapter.get_vm_stats` no se exponen (código muerto). | Sustituir por `/api/vms/{id}/status` (sección 3). |
| P3 | `version "2.0.0"` en `main.py:65`, `node_monitor.py:260`, `models.py:530` | Triplicado. | `app/__init__.py: __version__`. |

### 1.2 Validación faltante

- `CreateVMRequest` (`models.py:177`): `name` acepta cualquier unicode salvo control (PVE exige DNS-name). Nuevo: `^[A-Za-z0-9]([A-Za-z0-9.-]{0,62})$`.
- `vmid` único cross-guest (VM vs CT): hoy `vmid=100` VM y `ctid=100` CT coexisten.
- `disks[].file` y `storage`: validar que `storage` existe y `file` no colisiona; `size_gb` vs espacio libre del pool (`507` → `400`).
- `memory_mb` vs RAM del host, `cores*sockets` vs CPUs: solo warning en log de tarea (no bloquear).
- `bridge` debe existir (`/sys/class/net/<br>`) al **start**, no al crear (puede crearse después).
- `ip_cidr` inválido: `ipaddress.ip_interface` lanza `ValueError` dentro de `field_validator` → OK a 422, pero el mensaje es críptico; envolver con texto claro.
- `UpdateVMRequest.cdrom`: `""` borra, `None` ignora (modelo `:145`/`:318`): ambigüedad. Contrato nuevo: `cdrom: null` y `cdrom: ""` ambos = quitar, clave ausente = no tocar (usar `exclude_unset`, ya existe).

### 1.3 Manejo de errores (reducir ~150 líneas repetitivas)

`api/vms.py:156-353`, `containers.py:76-127`, `storage.py`, `network.py`: ~25 bloques `try/except` casi idénticos.

Nuevo: `app/core/errors.py`

```python
class LulzError(Exception): status = 500
class NotFound(LulzError): status = 404
class Conflict(LulzError): status = 409
class BadRequest(LulzError): status = 400
class Unavailable(LulzError): status = 503   # qemu/lxc/ip no instalados
class OperationFailed(LulzError): status = 500
```

Un `@app.exception_handler(LulzError)` → `JSONResponse({"detail": str(exc)}, status)`. Los routers quedan en 1-3 líneas por endpoint. Se borran `VMNotFoundError`, `ContainerNotFoundError`, `HypervisorOperationError`, `ContainerOperationError`, etc.

### 1.4 Tipos de respuesta inconsistentes

- Lifecycle: VM → 204; CT → 204; `network/apply` → `{"status":"ok"}`; `bridges` POST → `{"status":"ok","count":n}`; delete bridge → `{"status":"deleted","name"}`; upload → `ISOUploadResponse(status="uploaded")`; create-disk → `status:"created"`. Cinco formas distintas de "ok".
- Listas: `/storage/isos` devuelve `list[str]` (sin tamaño ni fecha).
- Unidades mezcladas: `memory_mb`, `mem_used_gb`, `rootfs_gb`, `size_bytes`, `uptime_seconds`.
- `/api/nodes/` (plural, con barra) devuelve un solo objeto.
- `VMResponse` duplica campos planos y anidados (`bridge`, `cdrom`, `onboot` + `hardware`, `boot`, `options`).
- Nuevo estándar: contrato de la sección 3.

### 1.5 Código muerto / sobreingeniería (qué borrar)

| Qué | Dónde | Acción |
|---|---|---|
| Puertos/ABCs con una sola implementación | `app/ports/*` (3 ficheros) | Borrar. Servicios reciben objetos duck-typed; tests usan fakes. |
| Serializador TOML puro | `toml_repository.py:52-161` (~110 líneas) | Borrar; `tomli-w` es dependencia dura (`requirements.txt:6`). |
| Formato TOML legado de contenedores | `toml_repository.py:329-354` | Borrar. |
| Caché por mtime en repos | `toml_repository.py:206,247-262,291-293` (y duplicado en CT) | Borrar (decenas de ficheros pequeños; leer es barato). Un solo `TomlRepo[T]` genérico en vez de dos clases copiadas. |
| Fallback sin psutil | `node_monitor.py:58-122,153-175,208-214,479-511` (~130 líneas) | Borrar; `psutil` es dependencia dura. |
| Fallback sin pydantic-settings | `config.py:11-17,53-60,65-80` (`_load_env_fallback`) | Borrar; dependencia dura. |
| `strict_hypervisor` | `config.py`, `dependencies.py`, 6 sitios en `node_monitor.py` | Borrar (decisión 5). |
| `QMPClient`: `savevm/loadvm/migrate/device_add/device_del/on_event/query_cpus/query_block/stop/cont` | `qmp_client.py:389-394,534-547,557-563,571-612` (~100 líneas) | Borrar; solo se usan `system_powerdown`, `system_reset`, `query_status`, `query_memory`. |
| `VMService.update(**kwargs)` y `create(VirtualMachine\|Request)` duales | `vm_service.py:413-423, 395-400` | Una sola firma. |
| `_to_vm_response`/`_to_container_response` isinstance + `coerce_from_domain` + `from_domain` | `api/vms.py:156`, `containers.py:22`, `models.py:345-384,485-512` | Respuestas = `model_dump` de un modelo; sin validadores "before". |
| Request VM dual (plano + anidado `hardware/boot/options`) | `models.py:177-294` (120 líneas) | Solo plano (sección 3). Los tests se adaptan. |
| CORS | `main.py:74-85`, `config.allowed_origins` + validador | Borrar (UI mismo origen). |
| Rate limiter por IP | `guard.py:252-333` | Borrar: detrás de proxy todos comparten IP y el UI hace polling; el límite puede tumbar la propia UI. (Si se quiere conservar: default `0`.) |
| Subprotocolos de credencial | `guard.py:16-24,75-99,145-159,162-180` | Reducir a un único formato: el frontend envía `bearer.<token>` (`app.js:932`). Borrar los otros 6 prefijos y la comparación del propio key como subprotocolo. |
| HSTS / COOP / Permissions-Policy | `guard.py:225-244` | Dejar `nosniff`, `X-Frame-Options`, CSP, `no-store` en `/api/`. |
| `auth_required` + `api_key` (2 flags + 503 `guard.py:118-122`) | `config.py`, `guard.py`, `auth.py` | Un solo criterio: auth activa ⇔ `LULZVM_API_KEY` definido. Quitar `LULZVM_AUTH_REQUIRED` de compose. `GET /api/auth/status` conserva forma `{auth_required, authenticated, mode}`. |
| `sys.path.insert` en app | `main.py:9-11` | Borrar (PYTHONPATH ya está en Dockerfile). |
| `guard.py` (nombre) | 333 líneas mezclando auth, paths, ISO, headers, rate limit | Repartir: `core/security.py` (auth + headers, ~90 líneas), `core/paths.py` (`resolve_safe_path`), `core/iso.py` (magic bytes). |
| `node_monitor.py` (835 líneas) alberga `StorageService`, `NetworkService`, `ContainerService` | | Partir en `services/node.py`, `storage.py`, `network.py`, `containers.py`; `infrastructure/lxc.py` (subprocess). Nombre honesto. |
| Tests: cliente ASGI casero | `tests/test_lulzvm_suite.py:63-232` (170 líneas), hack pyenv `:33-43` | Usar `fastapi.testclient.TestClient` (httpx ya en requirements). Partir el fichero de 855 líneas por área. |

Objetivo de tamaño: backend < 2 500 líneas (hoy ~3 500 sin tests).

---

## 2. Auditoría frontend (qué delata IA y qué se borra)

Estado: `static/app.js` 1 686 + `js/*.js` 2 669 + `index.html` 635 + `style.css` 1 658 líneas.

| Señal | Evidencia | Acción |
|---|---|---|
| JSDoc en cada función + `// @ts-check` | 258 `@param/@returns`, 77 comentarios de bloque solo en `app.js` | Borrar. Comentarios solo donde el porqué no es obvio. |
| Capa "dom-guard" paranoica | `dom-guard.js` 648 líneas: factory `el()` con lista blanca SVG/URLs (`:61-205`), validadores de payload que duplican al backend (`:297-620`), almacenamiento de token con fallback en memoria (`:206-295`) | Borrar el fichero. Sustituir por `h(tag, attrs, ...children)` de ~25 líneas usando `textContent` (XSS resuelto por construcción). Validación = atributos HTML (`required/min/max/pattern`) + 422 del backend. Token en `sessionStorage` dentro de `api.js`. |
| i18n inflado | `i18n.js` 568 líneas, claves duplicadas (`view_dashboard`=`dashboard`, `auth_title`=`auth_settings_title`) | Borrar (decisión 1). |
| Marketing | `index.html:10-33` (keywords, OG, Twitter, canonical), `robots.txt` con `Allow: /` en una consola admin, banner "Together we build something powerful" (`:128-135`), títulos tipo "Open Source Hypervisor Platform", "Node Overview", presets Nano/Standard/Compute | Borrar todo. `<title>` = `lulzVM - <nodo>`. `robots.txt` → `Disallow: /`. |
| Estructura inflada | `app.js` monolítico con 40+ funciones `handleX/openXModal`, `state.js` `AppState` con TTL caché + AbortController por vista, `setButtonLoading` con WeakMap | Reescribir con la estructura de 4.C. |
| Navegación de producto SaaS | Sidebar de 5 vistas (Dashboard/VMs/Containers/Storage/Network) con iconos SVG repetidos 5× inline | Reemplazar por árbol de recursos (PVE). |
| CSS repetitivo | `style.css`: 14 `!important`, patrón `.btn-sm`+6 variantes+`.btn-primary/secondary/danger-solid`, override final `:1652` (`background-image:none !important`) que anula gradientes definidos arriba, glass/backdrop-blur, radios 12-16 px, `radial-gradient` en `body`, `Inter` | Borrar entero; reemplazar por `static/css/*` (sección 4.B). |
| Toasts, pulse-dot, pills, skeletons | `showToast`, `.pulse-dot`, `.filter-pill`, `.preset-btn` | PVE usa message boxes y la fila de la tabla de tareas. Fuera. |
| Nombres genéricos | `components.js`, `state.js`, `renderSummaryStrip`, `handleVMAction(btn, vmid, action, vmName)` | Nombres por dominio (`tree.js`, `vm-panel.js`, ...). |
| noVNC desde CDN | `dom-guard.js:7`, CSP `guard.py:32` y meta CSP duplicada en `index.html:8` | Vendorizar noVNC en `static/vendor/novnc/` (C), CSP solo `'self'` (A actualiza `security.py`). Sin meta CSP (la cabecera ya existe). |
| Auto-refresh toggle global | `btn-toggle-autorefresh` | Polling fijo (4.C), sin botón; botón "Reload" por panel como PVE. |
| README | emojis (3), badges, "Docker Architecture" con árbol de ficheros inexistente (`main.py`, `config.py`, `models.py` en raíz), "Privileged container" falso, "Dashboard" | A reescribe: sobrio, 60 líneas, sin badges ni emojis. |

CSP a respetar (header en `security.py`): `style-src 'self'` bloquea `style="..."` en HTML y `setAttribute('style')`. Se permite `el.style.width = '40%'` (CSSOM). Prohibidos inline styles/handlers y scripts inline.

---

## 3. CONTRATO API definitivo

Base: `/api`. JSON UTF-8. Mutaciones requieren `X-Requested-With: XMLHttpRequest` (o credencial). Con API key: `X-API-Key: <key>`.
Todas las rutas aceptan con y sin `/` final (la variante sin barra es la canónica).
`[=]` = existe hoy y se conserva compatible. `[+]` = nuevo. `[~]` = cambia.

### 3.0 Convenciones

- Error: `{"detail": "texto"}`. Códigos: 400 petición semánticamente inválida, 401, 403 (CSRF), 404, 409 (estado/duplicado/en uso), 422 (esquema), 500 (fallo de operación, con mensaje), 503 (qemu/lxc/ip no disponible).
- IDs de recurso: `qemu/<vmid>`, `lxc/<ctid>`, `node/<name>`, `storage/<node>/<id>`.
- `status` de guest: `"running"|"stopped"|"paused"`.
- Fechas: epoch segundos (enteros) en endpoints nuevos; `created` ISO-8601 legado se mantiene en VM/CT.
- UPID: `UPID:<node>:<pid:08X>:<pstart:08X>:<starttime:08X>:<type>:<id>:<user>:` (ej. `UPID:lulzvm:0000012A:00004F31:675D2A10:qmstart:100:root@pam:`). `user` fijo `root@pam`.

### 3.1 Sistema

| Método | Ruta | Respuesta |
|---|---|---|
| GET `[=]` | `/api/health` | `{"status":"ok"}` |
| GET `[+]` | `/api/version` | `{"version":"3.0.0","node":"lulzvm","qemu":"QEMU emulator version 8.2.0","hypervisor_mode":"kvm\|tcg","kvm_available":true,"lxc_available":false}` |
| GET `[=]` | `/api/auth/status` | `{"auth_required":false,"authenticated":true,"mode":"lan_csrf\|api_key"}` |

### 3.2 Árbol de recursos y estado de nodo

**GET `/api/cluster/resources`** `[+]` (alimenta el árbol y las tablas de Summary). Query opcional `type=node|qemu|lxc|storage`.

```json
[
 {"id":"node/lulzvm","type":"node","node":"lulzvm","name":"lulzvm","status":"online",
"cpu":0.07,"maxcpu":8,"mem":3221225472,"maxmem":16777216000,"disk":52000000000,"maxdisk":250000000000,"uptime":86400},
 {"id":"qemu/100","type":"qemu","vmid":100,"name":"web01","node":"lulzvm","status":"running",
"template":0,"cpu":0.02,"maxcpu":2,"mem":734003200,"maxmem":2147483648,"disk":0,"maxdisk":21474836480,"uptime":3600},
 {"id":"lxc/200","type":"lxc","vmid":200,"name":"ct-dns","node":"lulzvm","status":"stopped",
"cpu":0,"maxcpu":1,"mem":0,"maxmem":536870912,"disk":0,"maxdisk":8589934592,"uptime":0},
 {"id":"storage/lulzvm/local","type":"storage","storage":"local","node":"lulzvm","status":"available",
"content":"iso,images,rootdir","disk":1200000000,"maxdisk":250000000000}
]
```

Origen de métricas por guest (A): VM = `/proc/<pid>/stat` (CPU delta/elapsed, `starttime` → `uptime`) y `VmRSS` → `mem`; `maxmem = memory_mb*1MiB`; `maxdisk` = suma de `size_gb` de discos. CT = `cgroup` (`cpu.stat`, `memory.current`) con fallback 0. Guest parado: `cpu=0, mem=0, uptime=0`.

**GET `/api/node/status`** `[+]`

```json
{"node":"lulzvm","uptime":86400,"cpu":0.07,
 "cpuinfo":{"cpus":8,"model":"AMD Ryzen 7 5700G"},
 "loadavg":[0.15,0.2,0.1],
 "memory":{"used":3221225472,"total":16777216000,"free":13555990528},
 "swap":{"used":0,"total":2147483648},
 "rootfs":{"used":52000000000,"total":250000000000,"avail":198000000000},
 "kversion":"6.8.0-45-generic","version":"3.0.0","qemu":"8.2.0","hypervisor_mode":"kvm"}
```

`[=]` `GET /api/nodes` (y `/api/nodes/`) se conserva con el esquema legado `NodeStatsResponse` (GB/porcentaje).

**GET `/api/node/rrd`**, `/api/vms/{id}/rrd`, `/api/containers/{id}/rrd` `[+]` (P2, gráficas de Summary): ring buffer en memoria, muestreo 10 s, 360 puntos.
`{"interval":10,"data":[{"t":1734170000,"cpu":0.05,"mem":734003200,"maxmem":2147483648}]}`.

**GET `/api/cluster/nextid`** `[+]` → `{"vmid":101}` (menor libre ≥100 en el espacio común VM+CT).

### 3.3 VMs

Modelo de respuesta `VM` (superset del `VMResponse` actual; se mantienen los campos legados):

```json
{"vmid":100,"name":"web01","status":"running","created":"2025-12-14T10:00:00+00:00",
 "description":"","ostype":"l26",
 "memory_mb":2048,"cores":2,"sockets":1,"cpu_type":"host","machine":"q35","bios":"seabios",
 "bridge":"lulzbr0","cdrom":"debian-12.iso","onboot":false,"vnc_port":null,
 "hardware":{"memory_mb":2048,"cores":2,"sockets":1,"cpu_type":"host","machine":"q35","bios":"seabios",
 "disks":[{"id":"virtio0","bus":"virtio","storage":"local","file":"vm-100-disk-0.qcow2","format":"qcow2","size_gb":20,"cache":"none","aio":"io_uring"}],
 "nics":[{"id":"net0","model":"virtio","bridge":"lulzbr0","mac":"52:54:00:AA:BB:CC","vlan":0}]},
 "boot":{"order":["virtio0"],"cdrom":"debian-12.iso"},
 "options":{"onboot":false,"agent":false,"tablet":true},
 "cpu":0.02,"mem":734003200,"maxmem":2147483648,"uptime":3600,"pid":4242}
```

(`cpu/mem/maxmem/uptime/pid` `[+]`, en 0/null si parada. `memory_mb` etc. planos `[=]`.)

| Método | Ruta | Request | Respuesta |
|---|---|---|---|
| GET `[=]` | `/api/vms` | - | `VM[]` |
| POST `[~]` | `/api/vms` | ver abajo | **201** `VM` (crea discos; deja tarea `qmcreate` terminada) |
| GET `[=]` | `/api/vms/{vmid}` | - | `VM` / 404 |
| PUT `[~]` | `/api/vms/{vmid}` | campos parciales | 200 `VM` (tarea `qmconfig`). Cambios hardware con VM en marcha se guardan y aplican en el siguiente arranque; la respuesta incluye `"pending_restart":true` si estaba running |
| DELETE `[~]` | `/api/vms/{vmid}?purge=true` | - | **204**; 409 si running (tarea `qmdestroy`) |
| GET `[+]` | `/api/vms/{vmid}/status` | - | `{"vmid":100,"status":"running","qmpstatus":"running","cpu":0.02,"cpus":2,"mem":734003200,"maxmem":2147483648,"uptime":3600,"pid":4242,"name":"web01"}` |
| POST `[~]` | `/api/vms/{vmid}/start` | - | **202** `{"upid":"..."}` (409 si ya running) |
| POST `[+]` | `/api/vms/{vmid}/shutdown` | `?timeout=30` | **202** upid (ACPI `system_powerdown`; la tarea falla con "timeout" si no apaga, no mata) |
| POST `[~]` | `/api/vms/{vmid}/stop` | `?force=true` | **202** upid. `force=true` = SIGKILL. Sin `force` (compat) = igual a `shutdown`. El frontend siempre envía `force=true` en "Stop" |
| POST `[+]` | `/api/vms/{vmid}/reboot` | - | **202** upid (`system_reset`) |
| POST `[=]` | `/api/vms/{vmid}/reset` | - | alias de `reboot` |
| WS `[=]` | `/api/vms/{vmid}/vnc` | subprotocolos `binary`, `bearer.<token>` | proxy RFB (unix socket) |

`POST /api/vms` (plano; se elimina la forma anidada):

```json
{"vmid":100,"name":"web01","description":"","ostype":"l26",
 "memory_mb":2048,"cores":2,"sockets":1,"cpu_type":"host","machine":"q35","bios":"seabios",
 "disks":[{"bus":"virtio","storage":"local","size_gb":20,"format":"qcow2","cache":"none"}],
 "nics":[{"model":"virtio","bridge":"lulzbr0","vlan":0}],
 "cdrom":"debian-12.iso","onboot":false}
```

`disks[].id/file`, `nics[].id/mac` opcionales (se generan: `virtio0`, `vm-<id>-disk-0.qcow2`, `net0`, MAC `52:54:00:xx:xx:xx`). Atajo legado `disk_gb` y `bridge` se aceptan si `disks`/`nics` ausentes `[=]`. `ostype ∈ l26|win10|win11|other` (informativo). `vnc_port` ya no se acepta.

Hardware tab (solo VM parada, si no 409) `[+]` P1:
`POST /api/vms/{id}/disks` (mismo objeto disco; crea imagen) → 201 `Disk`; `DELETE /api/vms/{id}/disks/{diskid}?delete_file=false`; `POST /api/vms/{id}/disks/{diskid}/resize {"size_gb":40}` (solo crecer); `POST /api/vms/{id}/nics`; `PUT /api/vms/{id}/nics/{nicid}`; `DELETE /api/vms/{id}/nics/{nicid}`.

### 3.4 Contenedores

Modelo `CT` (actual `ContainerResponse` + runtime): `ctid, name, status, template, memory_mb, cores, rootfs_gb, bridge, ip_cidr, autostart, unprivileged, created, runtime:"lxc", description, cpu, mem, maxmem, uptime`.

| Método | Ruta | Respuesta |
|---|---|---|
| GET `[=]` | `/api/containers` | `CT[]` |
| GET `[+]` | `/api/containers/templates` | `[{"template":"debian-12-standard","label":"Debian 12 (bookworm)","dist":"debian","release":"bookworm"},{"template":"alpine-3.20",...},{"template":"ubuntu-24.04-standard","release":"noble",...}]` |
| POST `[~]` | `/api/containers` | request = `CreateContainerRequest` actual; **202** `{"upid"}` (tarea `vzcreate`, descarga plantilla; el CT aparece en listados al terminar) |
| GET `[=]` | `/api/containers/{ctid}` | `CT` |
| PUT `[+]` | `/api/containers/{ctid}` | `{name?,memory_mb?,cores?,autostart?,description?}` → 200 `CT` (CT parado, si no 409) |
| POST `[~]` | `/api/containers/{ctid}/start` | **202** upid (`vzstart`) |
| POST `[+]` | `/api/containers/{ctid}/shutdown` | **202** (`lxc-stop -t 30`) |
| POST `[~]` | `/api/containers/{ctid}/stop` | **202** (`lxc-stop -k`) |
| POST `[+]` | `/api/containers/{ctid}/reboot` | **202** (`lxc-stop -r`) |
| DELETE `[~]` | `/api/containers/{ctid}` | **202** (`vzdestroy`), 409 si running |

Console de CT: fuera de alcance (la pestaña no existe en CT).

### 3.5 Tareas y eventos

Objeto `Task`:

```json
{"upid":"UPID:lulzvm:0000012A:00004F31:675D2A10:qmstart:100:root@pam:",
 "node":"lulzvm","pid":298,"pstart":20273,"starttime":1734167056,
 "type":"qmstart","id":"100","user":"root@pam",
 "status":"running","exitstatus":null,"endtime":null}
```

`status ∈ running|stopped`; al terminar `exitstatus` = `"OK"` o el mensaje de error; `endtime` epoch.

| Método | Ruta | Respuesta |
|---|---|---|
| GET `[+]` | `/api/tasks?limit=50&start=0&vmid=100&errors=0&source=all\|active` | `Task[]` orden descendente por `starttime`; cabecera `X-Total-Count` |
| GET `[+]` | `/api/tasks/{upid}/status` | `Task` (404 si desconocido) |
| GET `[+]` | `/api/tasks/{upid}/log?start=0&limit=500` | `{"total":42,"lines":[{"n":1,"t":"Starting VM 100"},...]}`; la última línea es `TASK OK` o `TASK ERROR: <msg>` |
| DELETE `[+]` | `/api/tasks/{upid}` | 204: cancela una tarea en curso (si es cancelable); 409 si ya terminó |
| GET `[+]` | `/api/events?since=<id>&limit=100` | `{"last_id":57,"events":[{"id":57,"time":1734167056,"node":"lulzvm","user":"root@pam","pri":"info","tag":"qmstart","vmid":100,"upid":"UPID:...","msg":"VM 100 started"}]}`. Eventos: inicio/fin de tarea (`pri:"error"` si falla) y cambios de estado detectados. Ring de 500. `since` ausente → últimos 100 |

Tipos de tarea que emite el backend (`type` / `id`): `qmcreate|qmconfig|qmdestroy|qmstart|qmstop|qmshutdown|qmreboot` (id = vmid); `vzcreate|vzstart|vzstop|vzshutdown|vzreboot|vzdestroy` (id = ctid); `imgcreate` (id = `<pool>:<archivo>`), `imgupload`, `imgdelete`; `srvreload` (id = `networking`).

Semántica (A, `services/tasks.py`):
- `TaskManager.run(type, id, coro_fn)` → crea UPID, lanza `asyncio.create_task`, `log.write(line)` desde la corrutina. Excepción → `exitstatus=str(exc)`, línea `TASK ERROR: ...`.
- Exclusión por `id`: si hay tarea `running` sobre el mismo guest → `409 "Another task is running for 100"` (evita start+stop concurrentes).
- Persistencia: `data_dir/tasks/index.jsonl` (una línea por tarea terminada) + `data_dir/tasks/<UPID>.log`. Al arrancar, tareas sin fin se marcan `ERROR "interrupted by restart"`. Retención: últimas 1 000.
- Las tareas síncronas (crear VM, upload) se registran ya terminadas.

### 3.6 Storage

Pool: `[=]` `{id,name,type,path,enabled,total_gb,used_gb,free_gb}` + `[+]` `content:["iso","images"]`, `active:true`.

| Método | Ruta | Respuesta |
|---|---|---|
| GET `[=]` | `/api/storage` | `Pool[]` |
| GET `[+]` | `/api/storage/{pool}/content?content=iso\|images` | `[{"volid":"local:iso/debian-12.iso","name":"debian-12.iso","content":"iso","format":"iso","size":658505728,"ctime":1734100000,"vmid":null,"used_by":[]}, {"volid":"local:images/vm-100-disk-0.qcow2","name":"vm-100-disk-0.qcow2","content":"images","format":"qcow2","size":21474836480,"ctime":...,"vmid":100,"used_by":[100]}]`. Clasificación por extensión (`.iso` → iso; resto → images); `vmid` parseado de `vm-<id>-disk-*` |
| GET `[=]` | `/api/storage/isos` | `list[str]` (legacy) |
| POST `[=]` | `/api/storage/upload-iso` (multipart `file`) | 201 `{"filename","size_bytes","status":"uploaded"}`; `[+]` alias `POST /api/storage/{pool}/upload`; 409 si existe |
| POST `[=]` | `/api/storage/create-disk` | `{pool_id,filename,size_gb,format}` → 201 `{pool_id,filename,path,status:"created",format,size_gb}`; 409 si existe |
| DELETE `[=]` | `/api/storage/{pool}/{filename}` | 204; 409 si `used_by` no vacío. `DELETE /api/storage/isos/{filename}` queda como alias |

### 3.7 Red

| Método | Ruta | Respuesta |
|---|---|---|
| GET `[=]` | `/api/network/interfaces` | `[{"name","isup","speed","ip","mac"}]` (físicas) |
| GET `[=]` | `/api/network/bridges` | `[{"name","address","autostart","interfaces":[]}]` |
| GET `[+]` | `/api/network` | lista unificada estilo PVE para la pestaña Network del nodo: `[{"iface":"eth0","type":"eth","active":true,"autostart":true,"address":"192.168.1.5/24","bridge_ports":null,"speed":1000,"mac":"..."},{"iface":"lulzbr0","type":"bridge","active":true,"autostart":true,"address":"10.0.0.1/24","bridge_ports":"eth0","used_by":[100,200]}]` |
| PUT `[+]` | `/api/network/bridges/{name}` | body `BridgeConfig` (upsert) → 200 `BridgeConfig` |
| POST `[=]` | `/api/network/bridges` | `{"bridges":[...]}` reemplazo total (legacy, **no usar desde el frontend**: read-modify-write racy) → `{"status":"ok","count":n}` |
| DELETE `[~]` | `/api/network/bridges/{name}` | 204; 409 si lo usa algún guest |
| POST `[~]` | `/api/network/apply` | **202** `{"upid"}` (`srvreload`; reconcilia y registra cada comando `ip` en el log) |

### 3.8 Compatibilidad: qué cambia de código de respuesta

Start/stop/reset de VM y CT: 204 → **202 + upid**. Delete CT: 204 → 202. Create CT: 201 → 202. Delete VM, create VM, create-disk, upload: sin cambio. `network/apply`: `{"status":"ok"}` → 202+upid. Los tests se actualizan en consecuencia (A).

---

## 4. Reparto de trabajo disjunto

Propiedad exclusiva por fichero. Nadie edita ficheros ajenos; los cambios de contrato se piden al arquitecto.

### 4.A Backend dev - `backend/**`, `tests/**`, `requirements.txt`, `Dockerfile`, `docker-compose.yml`, `README.md`, `.github/**`

Estructura destino:

```
backend/main.py
backend/app/__init__.py            (__version__)
backend/app/config.py
backend/app/errors.py
backend/app/security.py            (auth, CSRF, headers, WS token)
backend/app/models.py              (pydantic: dominio + requests + responses; sin validadores 'before' de conversión)
backend/app/storage_repo.py        (TomlRepo genérico + atomic_write)
backend/app/routers/{system,resources,vms,containers,tasks,storage,network}.py
backend/app/services/{vms,containers,tasks,events,node,storage,network,metrics}.py
backend/app/runtime/{qemu.py,qmp.py,lxc.py,netlink.py}
backend/app/dev_fake.py            (LULZVM_DEV_FAKE=1)
```

Hitos:
1. **M0 (primero, desbloquea a C y QA):** rutas con/sin barra, `/api/cluster/resources`, `/api/node/status`, `/api/tasks*`, `/api/events`, `/api/cluster/nextid`, `/api/version` y `LULZVM_DEV_FAKE=1` (fake hipervisor/LXC en memoria, seed de 3 VMs, 2 CTs, 1 pool, métricas sintéticas, tareas con retardo de 1-3 s). Arranque dev: `LULZVM_DEV_FAKE=1 LULZVM_CONFIG_DIR=/tmp/lz/c ... uvicorn main:app --app-dir backend --port 8006`.
2. M1: TaskManager + lifecycle 202 + errores centralizados + P0 de 1.1.
3. M2: resto de P1 (red/tap, VNC unix socket, delete purge, storage content, hardware endpoints, onboot).
4. M3: limpieza 1.5, README/compose/Dockerfile, rrd.

Tests: partir en `tests/test_{api_vms,api_ct,tasks,storage,network,security,qemu_cmd}.py`, `TestClient`, fakes por duck typing. Mantener ≥ los 14 casos actuales (adaptados) + nuevos de aceptación (sección 5).

### 4.B Diseñador - `static/css/*` (solo)

Ficheros (orden de carga):

```
static/css/tokens.css      variables
static/css/base.css        reset, body, scrollbars, utilidades (.is-hidden, .mono, .num)
static/css/layout.css      #topbar #viewport #tree-panel #content-panel #task-panel splitters
static/css/components.css  botones, toolbar, menús, tabs, panel, fieldset, gauge, propgrid, status
static/css/grid.css        table.x-grid
static/css/tree.css        .x-tree
static/css/forms.css       .x-form .x-field .x-input
static/css/window.css      .x-mask .x-window .x-wizard .x-msgbox
static/css/icons.css       iconos como background-image SVG data-URI (CSP permite img-src data:)
```

B no toca `index.html` ni JS. B entrega `static/css/preview.html` (página estática con TODOS los componentes y estados, usando exactamente las clases del contrato) para validar sin backend. C no depende de él.

Tokens (valores iniciales, B puede afinar con capturas de PVE 8):

```
--x-font: Arial, "Helvetica Neue", Helvetica, sans-serif;  --x-fs: 12px; --x-fs-lg: 13px; --x-mono: "DejaVu Sans Mono", Menlo, Consolas, monospace
--x-top-bg:#2c2f33;      --x-top-fg:#e6e6e6;   --x-top-h:36px
--x-bg:#f5f5f5;          --x-panel-bg:#ffffff; --x-border:#c4c4c4; --x-border-light:#dcdcdc
--x-accent:#3b7ebf;      --x-accent-dark:#2d6399; --x-accent-fg:#ffffff
--x-sel-bg:#cfe2f5;      --x-hover-bg:#eaf2fb;
--x-head-bg:#f0f0f0;     --x-head-border:#c4c4c4   (cabecera de grid/panel, degradado mínimo permitido solo aquí)
--x-ok:#21a366; --x-warn:#e8a200; --x-crit:#d9534f; --x-muted:#7a7a7a
--x-gauge-bg:#e3e3e3; --x-gauge-ok:#4a9ddb; --x-gauge-warn:#e8a200; --x-gauge-crit:#d9534f
--x-radius:2px; --x-row-h:22px; --x-tree-w:260px; --x-task-h:220px
```

Reglas de estilo: radio máx 3 px; sin sombras salvo `.x-window`, `.x-menu`; sin `transition` > 100 ms; sin blur/glass; sin `!important`; tamaño de fuente ≤ 13 px; botones planos con borde 1 px, hover gris claro; foco con outline 1 px punteado accent.

#### Contrato de markup (compartido B ↔ C) - NO se renombra sin avisar

Todas las clases llevan prefijo `x-`; estados con `is-*`; IDs para zonas únicas.

**Layout** (C escribe el HTML, B lo estila):

```html
<body class="x-body">
<header id="topbar" class="x-topbar">
  <img class="x-logo" src="/logo.png" alt="lulzVM">
  <span class="x-brand">lulzVM</span><span class="x-version" id="app-version">3.0</span>
  <div class="x-search"><input id="global-search" class="x-input" type="search" placeholder="Search"></div>
  <span class="x-spacer"></span>
  <button id="btn-create-vm" class="x-btn">Create VM</button>
  <button id="btn-create-ct" class="x-btn">Create CT</button>
  <button id="btn-user" class="x-btn x-btn--flat">root@pam</button>
</header>
<div id="viewport" class="x-viewport">
  <aside id="tree-panel" class="x-panel x-tree-panel">
    <div class="x-panel-header"><span class="x-panel-title">Server View</span></div>
    <div class="x-panel-body"><ul id="resource-tree" class="x-tree" role="tree"></ul></div>
  </aside>
  <div id="splitter-v" class="x-splitter x-splitter--v"></div>
  <main id="content-panel" class="x-content">
    <div id="content-header" class="x-toolbar x-toolbar--title">
      <span id="content-title" class="x-toolbar-title"></span>
      <span class="x-toolbar-fill"></span>
      <div id="content-actions" class="x-toolbar-group"></div>
    </div>
    <div id="tab-strip" class="x-tabbar" role="tablist"></div>
    <div id="tab-body" class="x-tabbody"></div>
  </main>
</div>
<div id="splitter-h" class="x-splitter x-splitter--h"></div>
<section id="task-panel" class="x-panel x-task-panel">
  <div class="x-tabbar" id="task-tabs"><button class="x-tab is-active" data-tab="tasks">Tasks</button><button class="x-tab" data-tab="log">Cluster log</button></div>
  <div class="x-grid-wrap"><table id="task-table" class="x-grid"></table></div>
</section>
<div id="modal-root"></div>
</body>
```

Grid CSS de zona: `#viewport` flex row; `#tree-panel` ancho `--x-tree-w`; `#task-panel` altura `--x-task-h`; `#content-panel` flex:1 con overflow interno. Body `height:100vh; overflow:hidden`.

**Árbol**

```html
<ul class="x-tree">
<li class="x-tree-node is-open" data-type="dc" data-id="dc">
  <div class="x-tree-row"><span class="x-tree-toggle"></span><span class="x-icon x-icon--dc"></span><span class="x-tree-label">Datacenter</span></div>
  <ul class="x-tree-children">
    <li class="x-tree-node is-open" data-type="node" data-id="lulzvm">
      <div class="x-tree-row is-selected">...<span class="x-icon x-icon--node"></span><span class="x-tree-label">lulzvm</span></div>
      <ul class="x-tree-children">
        <li class="x-tree-node is-running" data-type="qemu" data-id="100">
          <div class="x-tree-row"><span class="x-tree-toggle is-leaf"></span><span class="x-icon x-icon--vm"></span><span class="x-tree-id">100</span><span class="x-tree-label">(web01)</span></div></li>
        <li class="x-tree-node is-stopped" data-type="lxc" data-id="200"> ... x-icon--ct ...</li>
        <li class="x-tree-node" data-type="storage" data-id="local"> ... x-icon--storage ... </li>
```

Estados en `li`: `is-open`, `is-running`, `is-stopped`, `is-paused`; en `.x-tree-row`: `is-selected`, `is-hover`(CSS puro `:hover`). Orden de hijos del nodo: VMs y CTs por vmid ascendente, luego storage. Icono VM/CT en parado se muestra apagado (B: `.is-stopped > .x-tree-row .x-icon` con desaturado/opacidad; en ejecución muestra un pequeño triángulo verde sobrepuesto vía `.is-running`).

**Iconos** (`.x-icon` 16×16 inline-block): `x-icon--dc, --node, --vm, --ct, --storage, --network, --disk, --cdrom, --cpu, --memory, --nic, --task, --start, --shutdown, --stop, --reboot, --console, --refresh, --add, --remove, --edit, --upload, --ok, --error, --warning, --info, --question, --spinner`.

**Botones / toolbar / menú**

```html
<div class="x-toolbar"> <button class="x-btn"><span class="x-icon x-icon--start"></span>Start</button>
<span class="x-toolbar-sep"></span>
<div class="x-btn-split"><button class="x-btn">Shutdown</button><button class="x-btn x-btn--arrow" aria-haspopup="menu"></button>
  <ul class="x-menu"><li class="x-menu-item">Shutdown</li><li class="x-menu-item">Stop</li><li class="x-menu-sep"></li></ul></div>
<span class="x-toolbar-fill"></span><button class="x-btn">Console</button></div>
```

Modificadores: `.x-btn--primary` (acción por defecto en diálogos), `.x-btn--danger` (Remove/Destroy), `.x-btn--flat`, `.x-btn--arrow`, `[disabled]`/`.is-disabled`, `.x-menu-item.is-disabled`, `.x-menu.is-open`.

**Pestañas** (mismas clases en contenido y en panel inferior y en wizards):
`.x-tabbar` > `button.x-tab[data-tab]` (+`.is-active`, `.is-disabled`); contenedor de cuerpo `.x-tabbody` > `.x-tabpanel` (`.is-active` visible, resto `display:none`).

**Grid**

```html
<div class="x-grid-wrap"><table class="x-grid">
 <thead><tr><th class="is-sortable is-sorted-asc">Name</th><th class="num">Memory</th></tr></thead>
 <tbody><tr class="is-selected" data-id="100"><td><span class="x-icon x-icon--vm"></span>web01</td><td class="num">2.00 GiB</td></tr></tbody>
</table></div>
```

`td.num` alinea a la derecha con `font-variant-numeric: tabular-nums`; `tr.is-selected`; `tr:hover`; filas alternas por CSS (`:nth-child(even)`). Celda de estado: `<span class="x-status x-status--running">running</span>`; variantes `--running --stopped --paused --ok --error --warn --busy` (punto de color + texto).

Tabla de tareas (`#task-table`): columnas fijas **Start Time | End Time | Node | User name | Description | Status**; `tr.x-task-row[data-upid]`; `tr.is-error` (texto rojo en Status), `tr.is-running` (spinner `x-icon--spinner` en Status). Doble clic abre el visor de tarea (`.x-window--task`).

**Property grid** (Summary → Status, Hardware, Options):

```html
<table class="x-propgrid"><tr class="x-prop"><th class="x-prop-key">Status</th><td class="x-prop-val">running</td></tr></table>
```

En Hardware/Options el `tr` añade `data-key` y es seleccionable (`.is-selected`); la toolbar encima (`Add ▾ | Remove | Edit | Resize`).

**Gauge**

```html
<div class="x-gauge-row"><span class="x-gauge-label">CPU usage</span>
<div class="x-gauge x-gauge--ok"><div class="x-gauge-bar"></div><span class="x-gauge-text">7.1% of 8 CPU(s)</span></div></div>
```

C fija `bar.style.width = pct+'%'` y la clase `--ok` (<70), `--warn` (70-89), `--crit` (≥90). Alto 18 px, texto centrado sobre la barra (B).

**Summary** (nodo y guest):

```html
<div class="x-summary"><div class="x-summary-col x-summary-status"> <div class="x-panel"><div class="x-panel-header">Status</div><div class="x-panel-body">propgrid + gauges</div></div></div>
 <div class="x-summary-col x-summary-graphs"> <div class="x-panel"><div class="x-panel-header">CPU usage</div><div class="x-panel-body"><canvas class="x-chart" width="480" height="120"></canvas></div></div> ... </div></div>
```

**Formularios**

```html
<form class="x-form"><div class="x-field x-field--required"><label class="x-label" for="f-vmid">VM ID:</label><input id="f-vmid" class="x-input" type="number">
 <span class="x-hint">Next free ID</span></div>
 <fieldset class="x-fieldset"><legend>Advanced</legend>...</fieldset>
 <label class="x-checkbox"><input type="checkbox"><span>Start at boot</span></label></form>
```

Etiqueta a la izquierda (ancho 130 px), `.x-input` altura 22 px; error: `.x-field.is-invalid` + `.x-field-error` (texto rojo bajo el campo); `select.x-input`, `textarea.x-input`; `.x-input[readonly]` fondo gris.

**Ventanas / wizard / msgbox**

```html
<div class="x-mask"><div class="x-window x-window--wizard" role="dialog" aria-labelledby="win-title">
<div class="x-window-header"><span id="win-title" class="x-window-title">Create: Virtual Machine</span><button class="x-window-close" aria-label="Close"></button></div>
<div class="x-window-body">
  <div class="x-wizard">
    <div class="x-wizard-tabs"><button class="x-wizard-tab is-active" data-step="general">General</button><button class="x-wizard-tab" data-step="os">OS</button>...<button class="x-wizard-tab" data-step="confirm">Confirm</button></div>
    <div class="x-wizard-pages"><div class="x-wizard-page is-active" data-step="general">...x-form...</div> ...</div>
  </div></div>
<div class="x-window-footer"><label class="x-checkbox x-footer-left"><input id="wiz-advanced" type="checkbox"><span>Advanced</span></label>
  <span class="x-toolbar-fill"></span>
  <button id="btn-wiz-back" class="x-btn">Back</button><button id="btn-wiz-next" class="x-btn x-btn--primary">Next</button><button id="btn-wiz-finish" class="x-btn x-btn--primary">Finish</button></div>
</div></div>
```

Modificadores de ventana: `.x-window--wizard` (640×440), `--sm` (360), `--task` (700×460, `pre.x-tasklog` monoespaciada, fondo blanco, scroll), `--console` (≈ 80vw×80vh). Pasos del wizard VM, en este orden y con estos `data-step`: `general, os, system, disks, cpu, memory, network, confirm`. Wizard CT: `general, template, disks, cpu, memory, network, dns?(no), confirm` → `general, template, disks, cpu, memory, network, confirm`. Estado de pestañas: `is-active`, `is-done`, `is-disabled`. `.x-wizard-page` con `.is-active` visible. Tabla de confirmación: `table.x-propgrid`. Casilla final `#wiz-start-after` (`.x-checkbox`). En la última página `#btn-wiz-next` se oculta y se muestra `#btn-wiz-finish`.

Message box: `.x-window.x-window--sm.x-msgbox` > `.x-msgbox-icon.x-icon--error|--info|--question|--warning` + `.x-msgbox-text`; footer con `x-btn` (Yes/No/OK). Sustituye a toasts y a `confirm()`.

Consola: pestaña Console de VM = `<div id="console-host" class="x-console">` con toolbar (`Send Ctrl-Alt-Del`, `Reconnect`, `Fullscreen`) y el canvas de noVNC dentro; estado `.x-console-status` ("Connecting...", "Disconnected").

Utilidades: `.is-hidden`, `.mono`, `.num`, `.x-muted`, `.x-spacer`.

### 4.C Frontend dev - `static/index.html`, `static/js/*`, `static/vendor/*`, `static/robots.txt`

Se borran: `static/app.js`, `static/style.css`, `static/js/{dom-guard,i18n,state,components,api-client}.js`.

Estructura destino (ES modules, sin build, sin dependencias salvo noVNC vendorizado; objetivo total ≤ 2 200 líneas, ningún fichero > 350):

```
static/index.html          (≤ 60 líneas: estructura de 4.B, <link> de los 9 css en orden, <script type="module" src="/js/main.js">)
static/js/main.js          bootstrap, router por hash, polling
static/js/api.js           fetch con X-Requested-With + X-API-Key (sessionStorage), ApiError, upload con progreso (XHR), 401 → diálogo de key
static/js/store.js         resources[], tasks[], eventos; emisor mínimo (on/emit)
static/js/util.js          h(), fmtBytes, fmtUptime, fmtDate, pct
static/js/ui/tree.js       #resource-tree (render incremental, selección, menú contextual, buscador global)
static/js/ui/tabs.js       tabbar + tabpanels
static/js/ui/grid.js       tabla ordenable/seleccionable
static/js/ui/window.js     window, msgbox(confirm/error/info), ayuda de formularios
static/js/ui/wizard.js     wizard genérico (pasos, Back/Next/Finish, Advanced)
static/js/ui/charts.js     <canvas> de líneas (rrd), sin librerías
static/js/views/datacenter.js   tabs: Summary (tabla de recursos + totales), Storage
static/js/views/node.js         tabs: Summary (gauges+graphs), Network, Task History
static/js/views/vm.js           tabs: Summary, Console, Hardware, Options, Task History
static/js/views/ct.js           tabs: Summary, Resources, Network, Options, Task History
static/js/views/storage.js      tabs: Summary, Content (ISO Images / Disk Images, Upload)
static/js/dialogs/create-vm.js, create-ct.js, upload-iso.js, bridge.js, hardware-edit.js, task-viewer.js, api-key.js
static/js/tasks.js         tabla inferior + cluster log, polling
static/js/console.js       noVNC wrapper (import desde /vendor/novnc/core/rfb.js)
static/vendor/novnc/       noVNC 1.5.0 (copiar de npm @novnc/novnc, licencia MPL-2.0 incluida)
```

Reglas:
- Rutas hash: `#dc`, `#node/<name>/<tab>`, `#qemu/<vmid>/<tab>`, `#lxc/<ctid>/<tab>`, `#storage/<id>/<tab>`. Pestañas por tipo: dc `summary|storage`; node `summary|network|tasks`; qemu `summary|console|hardware|options|tasks`; lxc `summary|resources|network|options|tasks`; storage `summary|content`.
- Cabecera de contenido (`#content-actions`): qemu → `Start`, `Shutdown` (split: Shutdown / Stop / Reboot), `Console`; lxc → `Start`, `Shutdown` (split: Shutdown / Stop / Reboot); más `More ▾` (Remove). Habilitado según `status`.
- Polling: `GET /api/cluster/resources` cada 4 s; `GET /api/tasks?limit=50` cada 3 s si hay tareas `running`, 10 s si no; `GET /api/events?since=` junto a tasks. Detener con `document.hidden`. Tras `202`, empujar la tarea al panel y refrescar resources al terminar. Gauges/Summary de guest: `GET /api/vms/{id}/status` cada 4 s mientras la pestaña esté activa; graphs: `rrd` cada 10 s.
- Mapeo `type` → texto de la columna Description: `qmstart "VM {id} - Start"`, `qmstop "- Stop"`, `qmshutdown "- Shutdown"`, `qmreboot "- Reboot"`, `qmcreate "- Create"`, `qmconfig "- Update configuration"`, `qmdestroy "- Destroy"`; `vz*` igual con `CT {id}`; `imgcreate "Create disk {id}"`, `imgupload "Upload {id}"`, `imgdelete "Delete {id}"`, `srvreload "Apply network configuration"`.
- Wizard VM → payload de 3.3. Si `#wiz-start-after` marcado, tras 201 hace `POST /start`. No llamar a `create-disk`. Selector de ISO desde `GET /api/storage/{pool}/content?content=iso`; bridges desde `GET /api/network` (`type=bridge`); nextid desde `/api/cluster/nextid`. Wizard CT: plantillas desde `/api/containers/templates`; tras 202 abre el visor de la tarea.
- Errores de API: msgbox de error con `detail`. Errores de tarea: fila roja; doble clic abre `log`.
- Sin `innerHTML` con datos del servidor; sin `style="..."`; sin emojis (iconos = `x-icon`); sin textos de marketing; sin comentarios redundantes ni JSDoc generalizado.
- `<title>`: `lulzVM - <nodo>`; favicon `/logo.png`; `robots.txt`: `User-agent: *\nDisallow: /`.
- C vendoriza noVNC y NO añade hosts externos. (A actualiza la CSP a `'self'`.)

### Dependencias entre roles

- C necesita de A: M0 (fake mode) para desarrollar; de B: nada bloqueante (usa el contrato de clases; valida con `preview.html`).
- B necesita de C: nada. Si C requiere una clase nueva, la pide al arquitecto (se añade a este documento); mientras tanto C usa solo las del contrato.
- A necesita de C: nada.

---

## 5. Criterios de aceptación (QA / tester)

Entorno: `PYTHONPATH=backend python -m pytest -q tests` en verde; servidor fake `LULZVM_DEV_FAKE=1`.

### 5.1 Backend (automatizable con TestClient/curl)

1. `GET /api/vms`, `/api/vms/`, `/api/nodes`, `/api/storage`, `/api/storage/` → 200 (todas las listas, con y sin barra).
2. `GET /api/cluster/resources` devuelve exactamente un `node`, un `qemu` por VM, un `lxc` por CT, un `storage` por pool; cada elemento incluye `id,type,status,maxmem,maxdisk,uptime,cpu`; `cpu ∈ [0,1]`; invariantes `mem ≤ maxmem`.
3. `POST /api/vms` (payload mínimo `{vmid,name}`) → 201; el fichero de disco existe en el pool; `GET /api/tasks?vmid=100` contiene `qmcreate` con `exitstatus:"OK"`.
4. Crear VM con `cdrom:"../../etc/passwd"` o ISO inexistente → 400/422. Crear VM con `vmid` ya usado por un CT → 409. `name` con espacios o `;` → 422.
5. `POST /api/vms/100/start` → 202 con `upid` que cumple `^UPID:[^:]+:[0-9A-F]{8}:[0-9A-F]{8}:[0-9A-F]{8}:qmstart:100:root@pam:$`; `GET /api/tasks/{upid}/status` pasa `running` → `stopped` con `exitstatus:"OK"`; el log termina en `TASK OK`; `GET /api/vms/100` → `status:"running"`.
6. Segundo `start` sobre VM running → 409. Dos `start` concurrentes (hilos) → exactamente uno 202 y uno 409 (sin carreras). `DELETE` VM running → 409; parada → 204 y los ficheros `vm-100-disk-*` ya no existen (`purge=true`), siguen existiendo con `purge=false`.
7. Un fallo simulado del hipervisor produce tarea con `exitstatus` = mensaje y `TASK ERROR:` en el log; `GET /api/events` contiene un evento `pri:"error"`.
8. `shutdown`, `stop?force=true`, `reboot`, `reset` responden 202 y dejan tareas `qmshutdown|qmstop|qmreboot`.
9. Storage: `create-disk` sobre archivo existente → 409. `DELETE` de ISO usado por una VM → 409. `upload-iso` de no-ISO → 400; de ISO válida → 201 y aparece en `/content?content=iso` con `size>0`. Path traversal (`..%2f`, `\\`, ruta absoluta) → 400.
10. Red: `PUT /api/network/bridges/lulzbr0` idempotente; `DELETE` de bridge usado por un guest → 409; `POST /api/network/apply` → 202 y el log de tarea lista cada comando `ip`.
11. Auth: con `LULZVM_API_KEY` definido, sin clave 401, con `X-API-Key` correcta 200, POST sin `X-Requested-With` ni clave 403; WS `/vnc` con `bearer.<key>` conecta, sin clave se cierra 1008.
12. Cabeceras: `/api/*` incluye `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, CSP sin `cdn.jsdelivr.net`.
13. Todas las respuestas de error tienen `Content-Type: application/json` y la clave `detail`. Ningún 500 con traceback.
14. Persistencia: reiniciar la app (nueva instancia con mismos dirs) conserva VMs, CTs, tareas (marcadas `interrupted` si estaban running).
15. Métrica de código: `grep -rn "strict_hypervisor\|dev-simulated\|ports\.\|IHypervisor" backend` → 0 resultados; `wc -l backend/**/*.py` < 2 500; `grep -rn "except (VMNotFoundError"` → 0.
16. Con qemu real en un host con KVM (QA opcional, manual): crear VM con ISO, start, `ip link show master lulzbr0` lista `tap100i0`, conectar por WS `/vnc` y recibir `RFB 003.008`.

### 5.2 Frontend (QA con navegador headless, p. ej. Playwright, contra servidor fake)

Layout (viewport 1440×900):
1. `#topbar` altura 32-40 px, fondo oscuro, contiene `img.x-logo[src="/logo.png"]`.
2. `#tree-panel` ancho 220-300 px; `#task-panel` alto 160-260 px; `#content-panel` ocupa el resto; `body` sin scroll global.
3. Estilos computados: `font-size` del body ≤ 13 px; ningún elemento con `border-radius` > 3 px; ningún `backdrop-filter`; `box-shadow` solo en `.x-window`/`.x-menu`; no hay `linear-gradient` fuera de cabeceras de grid/panel/botón (verificable por grep en `css/`).
4. El árbol muestra `Datacenter` > nodo > guests (orden vmid) > storage; click en un guest cambia hash a `#qemu/100/summary`, selecciona la fila (`.is-selected`) y muestra pestañas `Summary, Console, Hardware, Options, Task History`. Un CT muestra `Summary, Resources, Network, Options, Task History` y NO muestra Console.
5. Recarga con hash `#qemu/100/hardware` restaura selección y pestaña.
6. Summary de nodo: 3 gauges (CPU, Memory, Root FS) con `x-gauge--ok|warn|crit` coherente con el porcentaje (umbrales 70/90) y texto "N% of X CPU(s)" / "X GiB of Y GiB".
7. Click `Start` en VM parada: aparece fila nueva arriba en `#task-table` con spinner y descripción "VM 100 - Start"; al terminar muestra `OK`; el árbol cambia a `is-running` sin recargar. Fallo simulado → fila `is-error` con texto de error y msgbox de error.
8. Doble clic en fila de tarea abre `.x-window--task` con el log y la última línea `TASK OK`/`TASK ERROR`.
9. "Create VM" abre un wizard con pestañas exactas `General, OS, System, Disks, CPU, Memory, Network, Confirm`; Next/Back navegan; Finish solo visible en Confirm; `Advanced` muestra campos extra; el payload enviado coincide con 3.3 (QA lo comprueba interceptando la petición); con `#wiz-start-after` se emite además `POST .../start`. ID inicial = `/api/cluster/nextid`.
10. Wizard CT: pasos `General, Template, Disks, CPU, Memory, Network, Confirm`; plantillas desde `/api/containers/templates`.
11. Hardware: lista discos/NICs con propgrid; Add/Remove/Edit/Resize deshabilitados si la VM corre (según 3.3).
12. Tab Console: conecta noVNC al WS; cerrar pestaña desconecta (sin sockets abiertos: `ss` o contador en el fake).
13. Storage > Content: lista ISO con tamaño; Upload con barra de progreso; borrar ISO en uso muestra el 409 del backend en msgbox.
14. Polling: con la pestaña oculta no hay peticiones (QA cuenta peticiones 10 s con `document.hidden`); con visible ≤ 1 petición a `cluster/resources` cada 4 s ±1.
15. Sin errores en consola del navegador en ningún flujo; sin peticiones a hosts externos (todas `localhost:8006`).

Higiene (grep, falla el criterio si hay coincidencias):
- `grep -rnE "style=\"|\.innerHTML|onclick=|@ts-check|@param|data-i18n" static/index.html static/js` → 0.
- Emojis (rango Unicode `☀-➿`, `\U0001F300-\U0001FAFF`) en `static/`, `README.md`, `.github` → 0.
- Textos: `grep -rniE "powerful|together|open source hypervisor|blazing|seamless|modern|beautiful|dashboard" static README.md` → 0.
- `grep -rn "!important" static/css` → 0.
- Ficheros: `static/style.css`, `static/app.js`, `static/js/{dom-guard,i18n,state,components,api-client}.js` no existen. `wc -l static/js/**/*.js` total ≤ 2 200 y ningún fichero > 350.
- `robots.txt` contiene `Disallow: /`.
- Todas las clases `x-*` y los IDs listados en 4.B existen en `index.html`/CSS (script de QA que extrae las clases del contrato y verifica que cada una aparece en `static/css/*` y que cada ID aparece en `index.html`).

Comparación visual (revisión humana, bloqueante): lado a lado con capturas de PVE 8 de (a) vista general con árbol + Summary de VM + panel de tareas, (b) wizard Create: Virtual Machine, página General, (c) Hardware de VM. Se acepta como "fiel" si zonas, densidad de filas (~22 px), cabeceras de grid gris, selección azul claro, iconos de estado verde/gris y barra superior oscura coinciden.

---

## 6. Orden de entrega y riesgos

- Orden: A.M0 → (B y C en paralelo desde el inicio; C integra con A.M0) → A.M1 → C integra tareas/lifecycle → A.M2 → QA ciclo 1 → A.M3 + pulido B → QA ciclo 2.
- Riesgo: LXC en Docker (cgroups/privilegios) no es verificable en este entorno; el criterio 16 y la ruta real de `lxc-*` quedan como prueba manual. Mitigación: aislar subprocess en `runtime/lxc.py` con tests de comando generado.
- Riesgo: cambio 204 → 202 rompe clientes externos de la API. Aceptado (proyecto sin consumidores externos); documentado en 3.8.
- Riesgo: `cpu`/`mem` por proceso de VM vía `/proc` solo es válido si backend y qemu comparten PID namespace (así es en el contenedor único).
- Fuera de alcance: backups, snapshots, migración, clustering, usuarios/permisos, firewall, consola de CT, HA, SDN.

---

### Critical Files for Implementation
- /home/user/lulzvm/backend/app/infrastructure/qemu/qemu_adapter.py
- /home/user/lulzvm/backend/app/infrastructure/system/node_monitor.py
- /home/user/lulzvm/backend/app/api/vms.py
- /home/user/lulzvm/static/index.html
- /home/user/lulzvm/static/app.js