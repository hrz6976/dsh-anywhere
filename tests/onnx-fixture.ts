// Minimal protobuf wire encoder to synthesize a valid ONNX `Op(X, Y) -> Z` model (opset 13, [1, 3]).
function varint(n: number): number[] {
  const out: number[] = []
  let v = n >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return out
}
const pbVarint = (field: number, v: number): number[] => [...varint((field << 3) | 0), ...varint(v)]
const pbBytes = (field: number, bytes: number[] | Uint8Array): number[] => [
  ...varint((field << 3) | 2),
  ...varint(bytes.length),
  ...bytes,
]
const pbStr = (field: number, s: string): number[] => pbBytes(field, [...new TextEncoder().encode(s)])

function buildValueInfo(name: string, dims: readonly number[], elemType: number): number[] {
  const shape = dims.flatMap(d => pbBytes(1, pbVarint(1, d))) // TensorShapeProto.dim[].dim_value
  const tensorType = [...pbVarint(1, elemType), ...pbBytes(2, shape)] // elem_type (FLOAT=1, FLOAT16=10), shape
  const typeProto = pbBytes(1, tensorType) // tensor_type
  return [...pbStr(1, name), ...pbBytes(2, typeProto)]
}

export function buildBinaryOnnxModel(op: 'Add' | 'Sub' = 'Add', elemType = 1): Uint8Array {
  // NodeProto: input=["X","Y"], output=["Z"], op_type=op
  const node = [...pbStr(1, 'X'), ...pbStr(1, 'Y'), ...pbStr(2, 'Z'), ...pbStr(4, op)]
  // GraphProto: node=[node], name="add_graph", input=[X, Y], output=[Z]
  const graph = [
    ...pbBytes(1, node),
    ...pbStr(2, 'add_graph'),
    ...pbBytes(11, buildValueInfo('X', [1, 3], elemType)),
    ...pbBytes(11, buildValueInfo('Y', [1, 3], elemType)),
    ...pbBytes(12, buildValueInfo('Z', [1, 3], elemType)),
  ]
  // OperatorSetIdProto: domain="", version=13
  const opset = [...pbStr(1, ''), ...pbVarint(2, 13)]
  // ModelProto: ir_version=8, graph, opset_import
  return new Uint8Array([...pbVarint(1, 8), ...pbBytes(7, graph), ...pbBytes(8, opset)])
}
