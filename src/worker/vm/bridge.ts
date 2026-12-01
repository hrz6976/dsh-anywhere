/**
 * Internal static module (`@dsh-browser/vm-bridge`) exposed to Cordis plugins inside `dsh-host`.
 *
 * Keeps `unkernel` bundled once in `worker.js` while letting `@dsh-browser/linux-runtime`
 * consume the singleton VM, `GuestFsClient`, and guest root constants cleanly.
 */
import { execInVm, getGuestFsClient, getLinuxVm, GUEST_ROOTS } from './boot.ts'
import { GuestFsError, type GuestDirEntry, type GuestFsClient, type GuestStat, type GuestWatchEvent } from './fs-client.ts'
import { clearGuestSyncCallLog, getGuestSyncCallLog, isGuestPath } from './node-fs-router.ts'

export {
  GUEST_ROOTS,
  GuestFsError,
  clearGuestSyncCallLog,
  execInVm,
  getGuestFsClient,
  getGuestSyncCallLog,
  getLinuxVm,
  isGuestPath,
}

export type { GuestDirEntry, GuestFsClient, GuestStat, GuestWatchEvent }

export const vmBridgeModule = Object.freeze({
  __esModule: true,
  GUEST_ROOTS,
  GuestFsError,
  clearGuestSyncCallLog,
  execInVm,
  getGuestFsClient,
  getGuestSyncCallLog,
  getLinuxVm,
  isGuestPath,
  default: Object.freeze({
    GUEST_ROOTS,
    GuestFsError,
    clearGuestSyncCallLog,
    execInVm,
    getGuestFsClient,
    getGuestSyncCallLog,
    getLinuxVm,
    isGuestPath,
  }),
})
