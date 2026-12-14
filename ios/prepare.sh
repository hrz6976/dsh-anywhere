#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Keep the packaged assets separate from the development server's dist/.
export DSH_IOS=1 DSH_DISTROS_BASE=""
rm -rf ios/dist
tsdown
tsx scripts/pack-dist.ts
sips -z 1024 1024 ios/dist/icon-maskable-512.png --out ios/Assets.xcassets/AppIcon.appiconset/Icon.png

# Each SDK needs its own arm64 archive, including on Apple silicon simulators.
cd ios
for sdk in iphoneos iphonesimulator; do
  target=arm64-apple-ios27.0
  if [[ "$sdk" == iphonesimulator ]]; then target+=-simulator; fi
  export CC="$(xcrun --sdk "$sdk" --find clang) -target $target -isysroot $(xcrun --sdk "$sdk" --show-sdk-path)"
  GOOS=ios GOARCH=arm64 CGO_ENABLED=1 go build -trimpath -buildvcs=false -buildmode=c-archive \
    -o "build/$sdk/libDSH.a" .
done
