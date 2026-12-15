/** Internal bridge between the loaded Cordis plugin and the Worker Linux VM. */
import { spawnPtc } from '../modules/edge/index.ts'
import { execInVm, getLinuxVm } from './boot.ts'

const bridge = { execInVm, getLinuxVm, spawnPtc }
export const vmBridgeModule = { ...bridge, __esModule: true, default: bridge }
