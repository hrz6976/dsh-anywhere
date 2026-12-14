# Profiling the iPhone app

The app runs the Linux kernel as WebAssembly. The guest executes ARM64 Linux programs in a worker inside the WebKit content process. Instruments attached solely to the Swift app misses most of this work.

## Run on a device

Use the [iOS build prerequisites](../README.md#run-on-an-iphone-with-xcode), Xcode 27 with Instruments, and Python 3.9 or newer. Run from the repository root after preparing the iOS assets. Save work first. Installing the profile build and running each scenario restarts the app. The test uses a separate loopback origin on port 47322 for its WebKit storage, with no login, remote workspace or model requests. Normal launches use port 47321. Only profiling builds recognize the test flags.

```bash
xcrun devicectl list devices
DEVICE=...   # physical iPhone identifier
xcodebuild -project ios/DSH.xcodeproj -scheme DSH -configuration Release \
  -destination "platform=iOS,id=$DEVICE" -derivedDataPath ios/build/Profile \
  SWIFT_ACTIVE_COMPILATION_CONDITIONS=VM_PROFILE build
xcrun devicectl device install app -d "$DEVICE" ios/build/Profile/Build/Products/Release-iphoneos/DSH.app
bash ios/profile-vm.sh "$DEVICE" vm
bash ios/profile-vm.sh "$DEVICE" hash
bash ios/profile-vm.sh "$DEVICE" frames
```

Keep the phone unlocked and leave the app in front. The test prevents auto-lock. Start with normal thermal state, the same brightness, screen orientation and Low Power Mode across runs. Avoid other activity and discard runs interrupted by system alerts. Reinstall the normal build using Xcode Run when finished.

- **vm** takes about six minutes. Three times, hold the same screen for 30 seconds with the VM off, time a first `uname -sm`, then idle with Linux running for 30 seconds. The third cycle adds 20 warm commands, 18 seconds of hashing, idle recovery and a final stopped baseline. Each idle window has a five-second settling period. Restarts use the same on-disk guest data.
- **hash** takes about two minutes. Two Web Crypto trials bracket a guest trial. Each trial repeatedly hashes 4 MiB of zeros for 18 seconds and checks the digest. The guest path includes a shell, pipe, `dd`, `sha256sum` and host messaging. Web Crypto reuses its input buffer. The comparison measures complete task paths. Different SHA implementations and hardware acceleration contribute to the difference.
- **frames** records one minute in portrait with the interface in Chinese or English. It toggles the sidebar 12 times every 400 ms per condition, first with the VM stopped, then starting, idle, hashing, and stopped again. It inserts and erases an unsent draft, opens settings, scrolls the general pane three times and reopens settings. Input and scrolling use DOM commands. This excludes physical touch latency, IME composition and scrolling inertia.

## Read the results

The script prints the run directory under `ios/build/`. Keep the raw trace and exports local. They contain system process metadata. `targets` records the new DSH, WebContent, GPU and Networking PIDs at launch. The reducer rejects missing or ambiguous process sets. Confirm those PIDs belong to the app before interpreting results.

- `events.json` contains phase times, boot times, command durations, iteration counts and thermal snapshots. Check for a final `done` marker. A background transition, a hot device or an unexpected guest state can invalidate the run.
- For **vm** and **hash**, `summary.csv` sums cumulative CPU time and idle wakeup deltas across the four processes. 100% CPU equals one busy core. Memory is the sum of process physical footprints in MiB. It can include shared resources. Sampling about once per second can miss short peaks. The reducer trims one second at either end of each window and excludes partial intervals. Throughput uses the full workload duration. CPU time per MiB is an estimate using the steady portion of that workload.
- For **frames**, `raf_hz` measures WebKit callback cadence. The first, p95 and maximum intervals in milliseconds expose delays hidden by averages. For settings the first interval starts at the menu click. `display_fps` averages system Core Animation estimates over complete one-second buckets in the phase. Interpret it during continuous scrolling. Static pauses, typing and the 100 ms rest between 300 ms sidebar transitions reduce this rate by design. `display_hitches` counts system [hitch events](https://developer.apple.com/documentation/xcode/understanding-hitches-in-your-app) starting during each phase. Neither measure isolates the web process. Long gaps before the first new frame can occur without a hitch during animation.
- `vm.trace` opens in Instruments. Use the DSHPhase markers in Points of Interest to compare runs. Recreate the summary with `python3 ios/profile-vm.py ios/build/vm-profile.RUN_ID`.

Compare each idle window with the preceding stopped window and check whether the metrics return to baseline after shutdown. Compare both absolute differences and variation between rounds. Repeat on the same phone before acting on small differences. A real session with model streaming, a terminal, background jobs or a mesh connection needs its own recording.

## Power limits

[Apple's Power Profiler guide](https://developer.apple.com/documentation/xcode/measuring-your-app-s-power-use-with-power-profiler) explains that charging suppresses the whole-device power reading. The script leaves that column blank during charging. CPU time and wakeups are indicators of work and cannot determine battery life. All-processes recording provides only system-wide power. When running on battery, compare repeated, longer steady windows at matched brightness and temperature. System power includes the screen, radios and other apps.

On an isolated Wi-Fi network, use the on-device Performance Trace control described in the guide for a separate battery test. Capture matching foreground scenarios unplugged, then reconnect the cable to import the recordings into Instruments. The recording script itself requires a continuous Xcode connection.
