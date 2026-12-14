#!/bin/bash
# Use after installing the Release build compiled with VM_PROFILE.
set -euo pipefail
cd "$(dirname "$0")"
device="${1:?Usage: bash ios/profile-vm.sh DEVICE_ID [vm|hash|frames]}"
instruments=(--instrument 'Power Profiler')
tables='@schema="activity-monitor-process-live" or @schema="SystemPowerLevel" or @schema="device-thermal-state-intervals" or @schema="DeviceChargingState"'
case "${2:-vm}" in
  vm) flag=--profile-vm; limit=360s ;;
  hash) flag=--profile-hash; limit=105s ;;
  frames)
    flag=--profile-frames; limit=60s
    instruments=(--instrument 'Hitches' --instrument 'Core Animation FPS')
    tables='@schema="hitches" or @schema="core-animation-fps-estimate" or @schema="hitches-frame-lifetimes"'
    ;;
  *) echo "Choose vm, hash or frames" >&2; exit 1 ;;
esac
mkdir -p build
out=$(mktemp -d "$PWD/build/vm-profile.XXXXXXXX")
echo "$out"
cd "$out"
bundle=dev.dpsk.anywhere

processes() {
  xcrun devicectl device info processes --device "$device" --timeout 15 |
    awk '/\/DSH.app\/DSH *$|com.apple.WebKit\.(WebContent|Networking|GPU) *$/ {print $1,$2}'
}

processes > before
xcrun xctrace record --device "$device" --template 'Activity Monitor' \
  "${instruments[@]}" --instrument 'Points of Interest' \
  --all-processes --time-limit "$limit" --output vm.trace > record.log 2>&1 &
recorder=$!
trap 'kill -INT "$recorder" 2>/dev/null || true' EXIT
sleep 10
kill -0 "$recorder" || { cat record.log; exit 1; }
xcrun devicectl device process launch -d "$device" --timeout 20 --terminate-existing "$bundle" "$flag"
sleep 8
processes > after
awk 'FILENAME==ARGV[1] {old[$1]=1; next} !old[$1] {n=split($2,p,"/"); print $1,p[n]}' before after > targets
cat targets
wait "$recorder"
trap - EXIT

xcrun devicectl device copy from -d "$device" --domain-type appDataContainer \
  --domain-identifier "$bundle" --source Library/Caches/vm-profile.json --destination events.json
xcrun xctrace export --input vm.trace --toc --output toc.xml
xcrun xctrace export --input vm.trace --xpath "/trace-toc/run[@number='1']/data/table[@schema='PointsOfInterestEvents' or $tables]" --output samples.xml
python3 ../../profile-vm.py .
