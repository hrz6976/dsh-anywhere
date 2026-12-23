/** API presence for flag guidance and EasyTier. Startup also tests suspension and resumption. */
export function hasJspiApi(): boolean {
  const wasm = globalThis.WebAssembly as { Suspending?: unknown; promising?: unknown } | undefined
  return typeof wasm?.Suspending === 'function' && typeof wasm.promising === 'function'
}
