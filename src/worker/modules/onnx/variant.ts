// The JSPI build of ONNX Runtime also uses exnref. Chromium's JSPI flag alone
// doesn't enable it. Match the JS bindings, on-demand download and dsh-get.
// (module (type (func (result exnref))))
export const onnxVariant = WebAssembly.validate(new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 0x69,
])) ? 'jspi' : 'asyncify'
