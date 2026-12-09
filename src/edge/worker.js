/**
 * Cloudflare Worker entrypoint for dsh-browser (https://dsh.1919114.xyz/).
 *
 * Serves the static PWA from `[assets]` (`dist/`) and handles loopback-only
 * `/oauth/callback` pages for local dev sign-in handoff. Outbound private/mesh
 * networking and remote backends run directly from the browser via Tailscale
 * WASM (DERP over WebSocket), requiring no edge relay container.
 */

const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/
const OAUTH_CALLBACK_CHANNEL = 'dsh-browser-oauth-callback'

export const CALLBACK_PAGE = `<!doctype html><meta charset="utf-8"><title>DeepSeek sign-in</title>
<body style="font:14px system-ui;padding:24px"><p id="m">Finishing sign-in…</p><script>
const ch = new BroadcastChannel(${JSON.stringify(OAUTH_CALLBACK_CHANNEL)});
const m = document.getElementById('m');
ch.onmessage = (e) => { if (e.data && e.data.ack === location.href) {
  m.textContent = e.data.ok ? 'Signed in. You can close this tab.' : 'Sign-in failed: ' + e.data.error;
  if (e.data.ok) setTimeout(() => window.close(), 600);
} };
ch.postMessage({ href: location.href });
setTimeout(() => { if (m.textContent.startsWith('Finishing')) m.textContent = 'No DeepSeek Harness tab answered. Keep the app tab open and retry sign-in.'; }, 5000);
</script>`

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (url.pathname === '/oauth/callback' && LOCAL_ORIGIN.test(url.origin)) {
      return new Response(CALLBACK_PAGE, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      })
    }

    return await env.ASSETS.fetch(request)
  },
}
