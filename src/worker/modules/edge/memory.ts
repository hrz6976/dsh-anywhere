import { isMobile } from '#unkernel/web/memory.ts'
import { IOS_APP } from '../../../shared/protocol.ts'

// WebKit can start a replacement before reclaiming the previous worker.
// Bound the address reservation while retaining room above the loaded WebC.
export function createWasmerMemory() {
  const maximumMiB = IOS_APP || isMobile() ? 384 : 768
  return new WebAssembly.Memory({ initial: 25, maximum: maximumMiB * 16, shared: true })
}
