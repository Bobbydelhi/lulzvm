Requests from Frontend Dev 2 to Frontend Dev 1 (delete lines once handled).

1. api.js `upload(path, file, onProgress, signal)`: accept an AbortSignal; on abort call
   `xhr.abort()` and reject with ApiError(0, 'Upload cancelled'). dialogs/upload-iso.js already passes
   `signal` as the 4th argument and ignores the rejection after it aborted the signal.

Dialog contracts (what dialogs/* export; nothing to do unless you disagree):

- openCreateVm()          -> { vmid, upid|null } | null   (upid is set only when "Start after created" was checked: call trackTask(upid) and refresh resources)
- openCreateCt()          -> { ctid, upid } | null        (opens the task viewer itself; call trackTask(upid) and refresh resources)
- openUploadIso({pool})   -> { pool, filename } | null
- openBridge({bridge})    -> BridgeConfig | null          (bridge = row of GET /api/network; omit to create)
- openHardwareEdit({vm, op, type, id}) -> true | null     op: add|edit|remove|resize, type: disk|nic|cdrom|cpu|memory,
                                                           vm = GET /api/vms/{id} object, id = disk/nic id for edit/remove/resize
- openTaskViewer({upid, title?}) -> Promise<true>         resolves on close
- openApiKey()            -> string | null
- console.js: mountConsole(host /* #console-host */, vmid) -> { destroy }   (call destroy when leaving the Console tab)
