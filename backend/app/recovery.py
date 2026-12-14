import logging

from app.errors import LulzError

log = logging.getLogger("lulzvm.recovery")


async def reconcile(svc) -> None:
    """After a service or host restart: re-create saved bridges and report guests that kept running.

    QEMU runs detached and tracks itself in pidfiles under the run directory, so a VM whose process is alive is
    simply `running` again; stale pidfiles and sockets of dead processes are dropped by the runtime. Tasks left
    `running` by the previous process are marked interrupted when the task history is loaded.
    """
    live = svc.runtime.running_vmids()
    unknown = live - svc.vms.repo.ids()
    if live:
        log.info("Adopted %d running VM(s): %s", len(live), ", ".join(map(str, sorted(live))))
    if unknown:
        log.warning("QEMU is running for VM(s) without a configuration: %s", ", ".join(map(str, sorted(unknown))))
    if svc.network.bridges():
        try:
            await svc.tasks.run("srvreload", "networking", svc.network.apply)
        except LulzError as exc:
            log.error("Applying the saved network configuration failed: %s", exc)
