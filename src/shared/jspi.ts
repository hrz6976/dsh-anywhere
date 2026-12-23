/** API presence for flag guidance and EasyTier. Startup also tests suspension and resumption. */
export function hasJspiApi(): boolean {
  const wasm = globalThis.WebAssembly as { Suspending?: unknown; promising?: unknown } | undefined
  return typeof wasm?.Suspending === 'function' && typeof wasm.promising === 'function'
}

/** The JSPI build of ONNX Runtime also needs Wasm exception references. */
export function hasExnref(): boolean {
  // (module (type (func (result exnref))))
  return WebAssembly.validate(new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 0x69,
  ]))
}
