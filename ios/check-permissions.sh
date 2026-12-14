#!/bin/bash
# Check the installed resources after Xcode has merged the plist and compiled the string catalog.
set -euo pipefail
app="${1:?Usage: bash ios/check-permissions.sh /path/to/DSH.app}"
for file in "$app/Info.plist" "$app/en.lproj/InfoPlist.strings" "$app/zh-Hans.lproj/InfoPlist.strings"; do
  for key in NSMicrophoneUsageDescription NSCameraUsageDescription; do
    if ! value=$(plutil -extract "$key" raw -expect string "$file") || [[ ! "$value" =~ [^[:space:]] ]]; then
      echo "$file needs a nonempty $key" >&2
      exit 1
    fi
  done
done
