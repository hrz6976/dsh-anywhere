# R2 prebuild publication

The discussion paused implementation while reviewing how to publish VFS and Alpine to R2 alongside the optional packages.

CI currently uploads files from dist/distros. Guest archives are copied byte-for-byte. Alpine is copied into dist/vm. LibreOffice is extracted in scripts/pack-dist.ts and its manifest is rewritten. The Office runner resolves loader, WASM and data URLs separately. VFS and FFmpeg are emitted or sourced outside prebuilds.

Proposed direction for review: produce runtime-ready files once, upload those bytes under immutable keys, and publish the shell manifest after the upload. Keep the guest input fingerprint for rebuild decisions. A literal mirror of the current prebuilds directory would miss VFS and FFmpeg and would require changes to the Office loader.

This was a design review. No deployment or packaging changes were made for it. The existing shared-font work remains in progress.
