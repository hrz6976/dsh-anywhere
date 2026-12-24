# Handoff Note — 240122 · gpt · checked-onnx-webgpu

## Inherited context

See 240120-gpt-declared-image-input.md. In Chrome 126 with just JSPI, ORT failed while reading subgroupMinSize from a missing GPUDevice.adapterInfo.

## Work done this session

- [x] Gate automatic WebGPU selection on the capability used by the packaged ONNX bindings. Exercise an old WebGPU implementation in the compatibility test.

## Current state

The new test failed before the change. Both ONNX compatibility cases now pass. Real Chrome 126 produced the PDF, WAV and expected ONNX tensor on a mounted folder, then enforced read-only permissions.

## Open tasks for the next agent

Finish browser checks on the other engines.

## Key decisions

Use the existing Wasm execution provider when adapter information is unavailable.

## Blockers

None.

## Suggested next step

Check VM command persistence.
