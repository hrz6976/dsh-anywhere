/**
 * Pure-Python `onnxruntime` compatibility shim installed into `/run/dsh-tools/site/onnxruntime/`
 * at VM boot so guest Python scripts (`import onnxruntime as ort`) transparently run on the host
 * `onnxruntime-web` (WebGPU + Wasm SIMD) sub-Worker via `onnx-run`.
 */

const ONNXRUNTIME_VERSION = '1.31.1'

export const ONNXRUNTIME_SHIM_PY = `"""onnxruntime compatibility shim backed by dsh-browser's host onnxruntime-web (WebGPU + Wasm)."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import uuid
from typing import Any, Sequence

import numpy as np

__version__ = "${ONNXRUNTIME_VERSION}"

_SHARED_TMP = "/root/.dsh/cache/tmp"
_SHARED_ROOTS = ("/workspaces", "/root/.dsh")

_TYPE_MAP = {
    "float32": "tensor(float)",
    "float64": "tensor(double)",
    "float16": "tensor(float16)",
    "int8": "tensor(int8)",
    "uint8": "tensor(uint8)",
    "int16": "tensor(int16)",
    "uint16": "tensor(uint16)",
    "int32": "tensor(int32)",
    "uint32": "tensor(uint32)",
    "int64": "tensor(int64)",
    "uint64": "tensor(uint64)",
    "bool": "tensor(bool)",
    "string": "tensor(string)",
}


def _is_shared_path(path: str) -> bool:
    norm = os.path.abspath(path)
    return any(norm == root or norm.startswith(root + "/") for root in _SHARED_ROOTS)


def _onnx_run(args: list[str]) -> str:
    proc = subprocess.run(
        ["/run/kw/bin/onnx-run", *args],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        msg = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()
        raise RuntimeError(msg)
    return proc.stdout


def _provider_flag(providers: Sequence[Any] | None) -> str:
    if not providers:
        return "auto"
    names: list[str] = []
    for p in providers:
        names.append(p[0] if isinstance(p, (tuple, list)) else str(p))
    has_gpu = any(n in ("WebGPUExecutionProvider", "webgpu", "CUDAExecutionProvider") for n in names)
    has_cpu = any(n in ("CPUExecutionProvider", "wasm", "cpu") for n in names)
    if has_gpu and not has_cpu:
        return "webgpu"
    if has_cpu and not has_gpu:
        return "wasm"
    return "auto"


def get_available_providers() -> list[str]:
    info = json.loads(_onnx_run(["info", "--json"]))
    out: list[str] = []
    for p in info.get("providers", []):
        if p == "webgpu":
            out.append("WebGPUExecutionProvider")
        elif p == "wasm":
            out.append("CPUExecutionProvider")
    return out or ["CPUExecutionProvider"]


def get_device() -> str:
    return "GPU" if "WebGPUExecutionProvider" in get_available_providers() else "CPU"


class SessionOptions:
    def __init__(self) -> None:
        self.intra_op_num_threads = 0
        self.inter_op_num_threads = 0
        self.graph_optimization_level = None
        self.log_severity_level = 2


class RunOptions:
    def __init__(self) -> None:
        self.log_severity_level = 2
        self.run_tag = ""


class NodeArg:
    def __init__(self, name: str, shape: list[Any], type: str) -> None:
        self.name = name
        self.shape = shape
        self.type = type

    def __repr__(self) -> str:
        return f"NodeArg(name={self.name!r}, type={self.type!r}, shape={self.shape!r})"


class InferenceSession:
    def __init__(
        self,
        path_or_bytes: str | bytes | bytearray | os.PathLike[str],
        sess_options: SessionOptions | None = None,
        providers: Sequence[Any] | None = None,
        provider_options: Sequence[dict[str, Any]] | None = None,
        **kwargs: Any,
    ) -> None:
        self._sess_options = sess_options or SessionOptions()
        self._provider_arg = _provider_flag(providers)
        self._temp_files: list[str] = []

        os.makedirs(_SHARED_TMP, exist_ok=True)
        if isinstance(path_or_bytes, (bytes, bytearray, memoryview)):
            staged = os.path.join(_SHARED_TMP, f"ort-model-{uuid.uuid4().hex}.onnx")
            with open(staged, "wb") as f:
                f.write(path_or_bytes)
            self._model_path = staged
            self._temp_files.append(staged)
        else:
            raw_path = os.path.abspath(os.fspath(path_or_bytes))
            if _is_shared_path(raw_path):
                self._model_path = raw_path
            else:
                staged = os.path.join(_SHARED_TMP, f"ort-model-{uuid.uuid4().hex}.onnx")
                shutil.copyfile(raw_path, staged)
                self._model_path = staged
                self._temp_files.append(staged)
                if os.path.isfile(raw_path + ".data"):
                    staged_data = staged + ".data"
                    shutil.copyfile(raw_path + ".data", staged_data)
                    self._temp_files.append(staged_data)

        meta = json.loads(
            _onnx_run(["inspect", self._model_path, "--provider", self._provider_arg, "--json"])
        )
        used = meta.get("provider", "wasm")
        self._providers = [
            "WebGPUExecutionProvider" if used == "webgpu" else "CPUExecutionProvider"
        ]
        self._inputs = [
            NodeArg(
                item["name"],
                list(item.get("shape", [])),
                _TYPE_MAP.get(item.get("type", ""), item.get("type", "tensor(float)")),
            )
            for item in meta.get("inputs", [])
        ]
        self._outputs = [
            NodeArg(
                item["name"],
                list(item.get("shape", [])),
                _TYPE_MAP.get(item.get("type", ""), item.get("type", "tensor(float)")),
            )
            for item in meta.get("outputs", [])
        ]

    def get_inputs(self) -> list[NodeArg]:
        return list(self._inputs)

    def get_outputs(self) -> list[NodeArg]:
        return list(self._outputs)

    def get_providers(self) -> list[str]:
        return list(self._providers)

    def run(
        self,
        output_names: Sequence[str] | None,
        input_feed: dict[str, Any],
        run_options: RunOptions | None = None,
    ) -> list[np.ndarray]:
        os.makedirs(_SHARED_TMP, exist_ok=True)
        run_id = uuid.uuid4().hex
        in_path = os.path.join(_SHARED_TMP, f"ort-in-{run_id}.npz")
        out_path = os.path.join(_SHARED_TMP, f"ort-out-{run_id}.npz")
        try:
            arrays = {
                name: np.ascontiguousarray(np.asarray(val))
                for name, val in input_feed.items()
            }
            np.savez(in_path, **arrays)
            cmd = [
                "run",
                self._model_path,
                "--in",
                in_path,
                "--out",
                out_path,
                "--provider",
                self._provider_arg,
            ]
            target_names = (
                list(output_names)
                if output_names is not None
                else [o.name for o in self._outputs]
            )
            if output_names is not None:
                cmd.extend(["--outputs", ",".join(target_names)])
            _onnx_run(cmd)
            with np.load(out_path, allow_pickle=False) as loaded:
                return [np.array(loaded[name]) for name in target_names]
        finally:
            for p in (in_path, out_path):
                try:
                    os.unlink(p)
                except OSError:
                    pass

    def __del__(self) -> None:
        for p in getattr(self, "_temp_files", ()):
            try:
                os.unlink(p)
            except OSError:
                pass
`

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

const ONNXRUNTIME_METADATA = [
  'Metadata-Version: 2.1',
  'Name: onnxruntime',
  `Version: ${ONNXRUNTIME_VERSION}`,
  'Summary: dsh-browser onnxruntime-web compatibility shim',
  '',
].join('\n')

/**
 * Shell snippet run during VM init to install the pure-Python `onnxruntime` shim and its
 * `.dist-info` metadata into `/run/dsh-tools/site/`.
 */
export function onnxGuestInit(): string {
  const distInfo = `/run/dsh-tools/site/onnxruntime-${ONNXRUNTIME_VERSION}.dist-info`
  return [
    `mkdir -p /run/dsh-tools/site/onnxruntime ${quote(distInfo)}`,
    `printf '%s' ${quote(ONNXRUNTIME_SHIM_PY)} > /run/dsh-tools/site/onnxruntime/__init__.py`,
    `printf '%s' ${quote(ONNXRUNTIME_METADATA)} > ${quote(`${distInfo}/METADATA`)}`,
  ].join('\n')
}
