#!/usr/bin/env bash
# Pin the Edge.js guest and its shell dependencies for offline use.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

unpack() {
  local package=$1 checksum=$2 name=$3
  curl --fail --location --retry 3 -H 'Accept: application/webc' \
    "https://wasmer.io/wasmer/$package" -o "$tmp/$name.webc"
  echo "$checksum  $tmp/$name.webc" | shasum -a 256 -c -
  wasmer package unpack -o "$tmp/$name" "$tmp/$name.webc"
}

# The published guest uses exnref, which enabling JSPI alone does not provide
# on Chrome 126. Rebuild its exact source with legacy Wasm exceptions throughout.
(
  git init -q "$tmp/edgejs"
  cd "$tmp/edgejs"
  git fetch --quiet --depth 1 https://github.com/wasmerio/edgejs.git f3170cc3d2b1bd4497d9057714d7423992044853
  git checkout -q --detach FETCH_HEAD
  git submodule update --init --depth 1 --jobs 3 -- deps/libuv-wasix deps/openssl-wasix napi
  git -C napi submodule update --init --depth 1 -- quickjs/deps/quickjs

  # The compiler wrapper overrides the environment and the final wasm-opt
  # pass converts back to exnref. Keep pnpm from the verified WebC below.
  sed -i.bak 's/WASIXCC_WASM_EXCEPTIONS=exnref/WASIXCC_WASM_EXCEPTIONS=legacy/' wasix/cmake/wasixcc-env.sh
  sed -i.bak -e 's/ --emit-exnref / /' -e '/stage-pnpm.sh/d' quickjs-wasm/build.sh
  export WASIXCC_WASM_EXCEPTIONS=legacy WASIXCC_RUN_WASM_OPT=no
  export WASIXCC_COMPILER_FLAGS="-ffile-prefix-map=$PWD=/edgejs"
  export SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
  make build-quickjs-wasix
  node --no-experimental-wasm-exnref -e 'new WebAssembly.Module(require("fs").readFileSync(process.argv[1]))' build-quickjs-wasix/edgejs.wasm
)

unpack edgejs-quickjs@0.2.5 812c1d8078e47291e1f024588d818aed4fedeaa3b8db03e411b5ea3a540ab124 package
cp "$tmp/edgejs/build-quickjs-wasix/edgejs.wasm" "$tmp/package/modules/edge"
unpack bash@1.0.25 059606d132e2e6bc1afe3b432ee64dcb1b1b059815c8bb213cf3b24798ef21e1 bash
unpack coreutils@1.0.19 6b2fd4494bd198f60859987608a7633f807a05147e4d8398ec061639d047ce75 coreutils
# Include the upstream notice in WebC metadata, alongside the guest it covers.
cp "$tmp/edgejs/LICENSE" "$tmp/package/LICENSE"
echo "517826cd682bd10acc3b2aa8dc947ac5f6ddc9650736067c7a639794d0bdb318  $tmp/package/LICENSE" | shasum -a 256 -c -

# Upstream aliases npm to pnpm. Expose the two real bundled npm entrypoints
# so nested commands inside package scripts resolve the same tools as Linux.
sed '/^\[package\]$/a\
license-file = "LICENSE"
/^\[dependencies\]$/d
/^"wasmer\/bash" = /d
s|npm_config_npm_path=/bin/edge-npm-internal|npm_config_npm_path=/bin/npm|
/^name = "npm"$/,/^env = / {
  s|/pnpm/edge-pnpm.cjs|/npm/bin/npm-cli.js|
  s|^env = .*|env = ["npm_config_update_notifier=false"]|
}
/^name = "edge-npm-internal"$/,/^env = / {
  s|edge-npm-internal|npx|
  s|/npm/bin/npm-cli.js|/npm/bin/npx-cli.js|
  s|^env = .*|env = ["npm_config_update_notifier=false"]|
}' "$tmp/package/wasmer.toml" > "$tmp/manifest"

# Package scripts run in WASIX. Include sh and its utilities without a
# run-time registry lookup or a second Linux process outside the sandbox.
for name in bash coreutils; do
  cp "$tmp/$name/modules/$name" "$tmp/package/modules/"
  sed -n '/^\[\[module\]\]$/,$p' "$tmp/$name/wasmer.toml" >> "$tmp/manifest"
done
mv "$tmp/manifest" "$tmp/package/wasmer.toml"
# WebC stores file timestamps in its volume digests.
TZ=UTC find "$tmp/package" -exec touch -t 200001010000 {} +
wasmer package build -o "$tmp/offline.webc" "$tmp/package"
gzip -n -9 -c "$tmp/offline.webc" > "$tmp/edge.webc.gz"
mv "$tmp/edge.webc.gz" prebuilds/edge.webc.gz
