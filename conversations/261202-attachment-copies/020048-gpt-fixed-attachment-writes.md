# Fixed truncated uploads in the browser

## Inherited context

The preceding handoff covered startup. The user reported truncated large attachments on a physical iOS device and asked to conserve the browser disk.

## Work done

The attachment store calls writeFile on an exclusive staging handle for every upload chunk. GuestFileHandle used writeAtomic for each call, replacing prior bytes. Its write and writeFile methods now share positioned writes through the guest daemon. The browser-workspace plugin contributes system prompt guidance to read the supplied attachment path in place and avoid staging copies.

## Verification

The composer upload test now checks a 5 MiB + 17 byte file's stored SHA-256. The VM file handle probe exercises repeated writeFile calls. Both passed on Chrome and Playwright WebKit with the iPhone 13 profile. An 18 MiB + 17 byte guest copy after multi-frame writes also matched the source digest. Typecheck passed.

## Current state

The local build includes the updated worker, daemon and prompt and reuses the existing Python assets after a slow Python layer rebuild was stopped. No deployment or physical-device test was performed. Existing truncated objects may require removal before re-uploading identical content because the attachment store checks existing digests.
