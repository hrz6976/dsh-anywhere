/** Internal bridge between the loaded Cordis plugin and the Worker Linux VM. */
import { execInVm, getLinuxVm } from './boot.ts'

export { execInVm, getLinuxVm }
const bridge = { execInVm, getLinuxVm }
export const vmBridgeModule = { ...bridge, __esModule: true, default: bridge }
