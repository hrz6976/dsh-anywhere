// Capture the browser transport before the Host installs its business HTTP router.
export const fetchAsset = globalThis.fetch.bind(globalThis)
