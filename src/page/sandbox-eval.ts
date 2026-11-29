/**
 * Opaque-origin sandboxed JavaScript execution runner.
 *
 * Runs untrusted/agent JS inside a disposable Blob Web Worker hosted by a hidden
 * `<iframe sandbox="allow-scripts">` (WITHOUT `allow-same-origin`) with strict CSP
 * `connect-src 'none'`. This guarantees:
 * - Opaque `null` origin: zero access to OPFS, IndexedDB, localStorage, cookies, or `.credentials.yaml`.
 * - No outbound network exfiltration (`fetch`/`XMLHttpRequest`/`WebSocket` blocked by CSP).
 * - Hard preemption via `worker.terminate()` on timeout or AbortSignal.
 */

export interface SandboxEvalOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface SandboxEvalResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: string
  readonly logs: readonly string[]
  readonly timedOut?: boolean
}

const IFRAME_SRCDOC = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none';">
</head>
<body>
<script>
const WORKER_SRC = \`
self.onmessage = async (e) => {
  const { code } = e.data;
  const logs = [];
  const fmt = (args) => args.map(a => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
  const origLog = console.log, origWarn = console.warn, origErr = console.error;
  console.log = (...a) => logs.push(fmt(a));
  console.warn = (...a) => logs.push('[warn] ' + fmt(a));
  console.error = (...a) => logs.push('[error] ' + fmt(a));
  try {
    const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
    const fn = new AsyncFunction(code);
    const val = await fn();
    let safeVal;
    try {
      safeVal = val === undefined ? undefined : JSON.parse(JSON.stringify(val));
    } catch {
      safeVal = String(val);
    }
    self.postMessage({ ok: true, value: safeVal, logs });
  } catch (err) {
    self.postMessage({ ok: false, error: err && err.stack ? String(err.stack) : String(err), logs });
  } finally {
    console.log = origLog; console.warn = origWarn; console.error = origErr;
  }
};
\`;

window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.t !== 'eval') return;
  const port = event.ports && event.ports[0];
  if (!port) return;

  const blobUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
  const worker = new Worker(blobUrl);
  let settled = false;
  const finish = (payload) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    worker.terminate();
    URL.revokeObjectURL(blobUrl);
    port.postMessage(payload);
    port.close();
  };

  const timeoutMs = Math.max(50, Math.min(Number(data.timeoutMs) || 5000, 60000));
  const timer = setTimeout(() => {
    finish({ ok: false, error: 'Execution timed out after ' + timeoutMs + 'ms', logs: [], timedOut: true });
  }, timeoutMs);

  worker.onmessage = (e) => finish(e.data);
  worker.onerror = (e) => finish({ ok: false, error: e.message || 'Worker runtime error', logs: [] });
  port.onmessage = (e) => {
    if (e.data && e.data.t === 'abort') {
      finish({ ok: false, error: 'Execution aborted', logs: [] });
    }
  };
  port.start();
  worker.postMessage({ code: data.code });
});
</script>
</body>
</html>`

let sharedIframePromise: Promise<HTMLIFrameElement> | null = null

function getSandboxIframe(): Promise<HTMLIFrameElement> {
  if (sharedIframePromise !== null) return sharedIframePromise
  sharedIframePromise = new Promise<HTMLIFrameElement>((resolve, reject) => {
    const iframe = document.createElement('iframe')
    // Deliberately OMIT allow-same-origin so the iframe runs in a unique opaque origin.
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.style.display = 'none'
    iframe.setAttribute('aria-hidden', 'true')
    iframe.srcdoc = IFRAME_SRCDOC
    iframe.addEventListener('load', () => resolve(iframe), { once: true })
    iframe.addEventListener('error', () => reject(new Error('Failed to initialize sandbox iframe')), { once: true })
    document.body.append(iframe)
  })
  return sharedIframePromise
}

export async function runSandboxedJs(code: string, options: SandboxEvalOptions = {}): Promise<SandboxEvalResult> {
  const timeoutMs = options.timeoutMs ?? 5000
  if (options.signal?.aborted) {
    return { ok: false, error: 'Execution aborted', logs: [] }
  }
  const iframe = await getSandboxIframe()
  const win = iframe.contentWindow
  if (!win) throw new Error('Sandbox iframe window unavailable')

  return await new Promise<SandboxEvalResult>((resolve) => {
    const channel = new MessageChannel()
    let settled = false
    const done = (result: SandboxEvalResult): void => {
      if (settled) return
      settled = true
      clearTimeout(guardTimer)
      options.signal?.removeEventListener('abort', onAbort)
      channel.port1.close()
      resolve(result)
    }
    const onAbort = (): void => {
      try { channel.port1.postMessage({ t: 'abort' }) } catch { /* ignore */ }
      done({ ok: false, error: 'Execution aborted', logs: [] })
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    // Outer guard timer in case iframe fails to answer
    const guardTimer = setTimeout(() => {
      done({ ok: false, error: `Execution timed out after ${String(timeoutMs)}ms`, logs: [], timedOut: true })
    }, timeoutMs + 1500)

    channel.port1.onmessage = (event: MessageEvent<SandboxEvalResult>) => {
      done(event.data)
    }
    channel.port1.start()
    // Target origin must be '*' because sandbox iframe without allow-same-origin has origin 'null'.
    win.postMessage({ t: 'eval', code, timeoutMs }, '*', [channel.port2])
  })
}
