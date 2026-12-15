/** Internal bridge between the loaded Cordis plugin and the Worker Linux VM. */
import { spawnPtc } from '../modules/edge/index.ts'
import { execInVm, getLinuxLauncher } from './boot.ts'

const bridge = { execInVm, getLinuxLauncher, spawnPtc }
export const vmBridgeModule = { ...bridge, __esModule: true, default: bridge }
