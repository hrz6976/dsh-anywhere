import { IOS_APP } from '../../../src/shared/protocol.ts'

type Feedback = 'selection' | 'approval' | 'success' | 'error'
interface NativeHandler {
  postMessage(action: Feedback | 'scanInstance'): Promise<unknown>
}

// Keep the WebKit transport private to this plugin. Neither the worker nor
// the model gets a device API.
const bridge = IOS_APP
  ? (window as Window & { webkit?: { messageHandlers?: { dshNative?: NativeHandler } } }).webkit?.messageHandlers?.dshNative
  : undefined
export const hasNative = bridge !== undefined

const preference = 'dsh-browser:haptics'
let enabled = true
if (bridge) {
  try { enabled = localStorage.getItem(preference) !== 'off' } catch { /* Session only. */ }
}

export function hapticsEnabled() { return enabled }

export function setHaptics(on: boolean) {
  enabled = on
  try { localStorage.setItem(preference, on ? 'on' : 'off') } catch { /* Session only. */ }
  if (on) void feedback('selection')
}

export async function feedback(kind: Feedback) {
  if (!bridge || !enabled || document.visibilityState !== 'visible') return
  // A feedback failure must never turn a successful import into an error.
  try { await bridge.postMessage(kind) } catch { /* Best effort. */ }
}

export async function scanInstance() {
  if (!bridge) throw new Error('unavailable')
  return bridge.postMessage('scanInstance')
}
