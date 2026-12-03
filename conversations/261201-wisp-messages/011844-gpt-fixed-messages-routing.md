# Wisp Messages routing

## Inherited context

The reported streaming POST targeted the internal DeepSeek Anthropic-compatible endpoint. Chrome showed a 405 for its CORS preflight. The user configured a Wisp v1 relay on loopback port 5001.

## Changes and release

Commit cfa30d0 routes this origin through the configured relay on the first request. Other origins that fail both transports now surface the relay error. Uploaded 39 Office assets to R2 and deployed Cloudflare version d8240ce5-7897-4e50-b189-130df3f11505. The versioned production worker matched the local bundle. The CI commit cb9ffc3 deploys passing main pushes and includes the Office WASM prebuild.

## Verification and remaining scope

A fresh production Chrome worker, using the configured local relay and no credentials, reached the exact POST URL, received HTTP 401 and recorded zero direct requests to the endpoint. The Chrome chat streaming test passed against its fixture, along with 18 unit/VM tests, seven Cloudflare tests and typechecking. Live authenticated model output remains unverified. Local commits have not been pushed.
