/**
 * On-demand Python 3 + scientific/office wheels + Poppler EROFS layer module (`LABEL=dshpython`).
 *
 * - Network granularity (`PYTHON_LAYER_CHUNK_SIZE = 2 MiB`) is decoupled from EROFS decompression
 *   granularity (`-C131072` = 128 KiB zstd clusters) so R2 Class B Range requests drop by ~8x while
 *   single-core WASM kernel reads decompress at most 128 KiB per miss.
 * - `MOUNT_PYTHON_LAYER_SNIPPET` inspects only the EROFS superblock UUID at offset 1072 (already
 *   inside chunk 0 alongside the volume label at offset 1088) and the front `--MZ-front` metazone,
 *   keeping non-Python sessions at <= 1 HTTP Range request total.
 */
import type { DiskSpec } from 'unkernel/web'

/** 2 MiB HTTP Range chunk size for `python-extra.<hash>.erofs` (paired with 4 MiB `readAhead`). */
export const PYTHON_LAYER_CHUNK_SIZE = 2 * 1024 * 1024

/**
 * Shell snippet executed during `INIT_SCRIPT` (and build-time layer verification) to mount
 * `LABEL=dshpython` onto `/usr` + `/etc/fonts` via `overlayfs` without reading past the front metazone.
 */
export const MOUNT_PYTHON_LAYER_SNIPPET = [
  'pydev=""',
  'for b in /sys/class/block/wd*; do',
  '  [ -e "$b" ] || continue',
  '  d=/dev/${b##*/}',
  '  if [ "$(dd if="$d" bs=8 skip=136 count=2 2>/dev/null | tr -d \'\\0\')" = "dshpython" ]; then',
  '    pydev=$d',
  '    break',
  '  fi',
  'done',
  'if [ -n "$pydev" ] && ! mountpoint -q /run/dsh-python; then',
  '  mkdir -p /run/dsh-python',
  '  if mount -t erofs -o ro,cache_strategy=disabled "$pydev" /run/dsh-python 2>/dev/null || mount -t erofs -o ro "$pydev" /run/dsh-python; then',
  '    if mountpoint -q /data; then',
  '      py_id=$(dd if="$pydev" bs=16 skip=67 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n")',
  '      prev_id=$(cat /data/dsh-usr/.layer-id 2>/dev/null || echo "")',
      '      if [ "$prev_id" != "$py_id" ]; then',
      '        rm -rf /data/dsh-usr/upper /data/dsh-usr/work',
      '        mkdir -p /data/dsh-usr/upper /data/dsh-usr/work',
      '        printf "%s\\n" "$py_id" > /data/dsh-usr/.layer-id',
      '      else',
      '        rm -rf /data/dsh-usr/work',
      '        mkdir -p /data/dsh-usr/upper /data/dsh-usr/work',
      '      fi',
  '      u_up=/data/dsh-usr/upper',
  '      u_wk=/data/dsh-usr/work',
  '    else',
  '      mkdir -p /run/dsh-usr/upper /run/dsh-usr/work',
  '      u_up=/run/dsh-usr/upper',
  '      u_wk=/run/dsh-usr/work',
  '    fi',
  '    mount -t overlay overlay -o "lowerdir=/run/kw-lower/kw/layer/usr:/run/dsh-python/usr:/run/kw-lower/kw/distro/usr,upperdir=$u_up,workdir=$u_wk,redirect_dir=off,index=off,xino=off,metacopy=off" /usr',
  '    if [ -d /run/dsh-python/etc/fonts ]; then',
  '      mkdir -p /etc/fonts',
  '      mountpoint -q /etc/fonts || mount --bind /run/dsh-python/etc/fonts /etc/fonts',
  '    fi',
  '  fi',
  'fi',
].join('\n')

export function createPythonLayerDisk(url: string): DiskSpec {
  return {
    kind: 'http',
    url,
    chunkSize: PYTHON_LAYER_CHUNK_SIZE,
    readOnly: true,
    prefetch: false,
    optional: true,
  }
}
