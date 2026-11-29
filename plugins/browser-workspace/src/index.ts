/**
 * Host face of `@dsh-browser/browser-workspace`. Everything this plugin does happens in the page
 * (see `client.tsx`), which talks to the Worker over dsh-browser's private control channel; the
 * host row exists so the client-modules scanner serves the browser bundle.
 */
export const name = 'dsh-browser-workspace'

export function apply(): void {}
