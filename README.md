<div align="center">

# DSH Anywhere

**Run DeepSeek Harness anywhere — 100% in your browser, zero installation required.**

[![Live](https://img.shields.io/badge/Live-web.dpsk.dev-0969da?style=flat-square)](https://web.dpsk.dev/)
[![Upstream](https://img.shields.io/badge/DeepSeek_Harness-v0.4.1--alpha.1-4f46e5?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness/commit/c66d0951286d8351e85186dc50d660ae2703ba4c)
[![PWA Ready](https://img.shields.io/badge/PWA-Offline_Ready-16a34a?style=flat-square)](#install-as-an-app-pwa)

</div>

---

**DSH Anywhere** runs [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) in the browser. Chat needs a model connection. An Agent workspace can run on local Linux or on an ordinary SSH server. SSH does not start local Linux.

## Try It Now

- **Live App (Global / China Accelerated)**: **https://web.dpsk.dev/**

---

## Features

- **Zero Setup, Works Everywhere** — Open the URL and start working immediately. Install it as a standalone app (PWA) on macOS, Windows, Linux, iOS, or Android.
- **Built-in Linux Sandbox** — Full Alpine Linux environment running directly inside your browser with **Bash, Git, Ripgrep, and interactive terminal** support.
- **PTC and local plugins** — Run TypeScript in Agent Mode or install a local JavaScript plugin from your workspace. Saved plugin edits reload automatically.
- **Python & Data Science On Demand** — Run Python with `NumPy`, `pandas`, `OpenCV` (headless `cv2`), `openpyxl`, `python-docx`, `python-pptx`, `matplotlib`, and `poppler-utils` (`pdftotext`, `pdftoppm`) without installing anything locally. OpenCV ships in the same on-demand package as NumPy and pandas.
- **Built-in Office, Media & AI Tools** — Convert `.docx` / `.xlsx` / `.pptx` to PDF or PNG with embedded **LibreOffice** (including CJK fonts), process audio/video with **FFmpeg**, and run local models with **ONNX Runtime** (WebGPU / Wasm SIMD).
- **Local-First & Private** — Local workspaces and conversations live in browser storage. Remote files stay on the SSH host. Model requests can include messages and approved command output. Check **Settings → Models** to see which model handles auxiliary requests such as session titles and translations.
- **Offline-Ready PWA** — After the first visit, core assets are cached locally so the app launches quickly even on flaky connections.
- **Network settings** — Choose one internet exit in **Settings → Network**. Public model APIs can use direct browser requests. Account services and sandbox traffic use the configured exit. If that exit fails, requests that need it fail without switching providers.

---

## Browser Requirements

DSH Anywhere checks browser storage (OPFS) and **WebAssembly JSPI** before opening setup. Use HTTPS or localhost.

**Chrome support starts at 116 for Chat and 126 for the local Linux sandbox.** Chrome [shipped JSPI in version 137](https://developer.chrome.com/release-notes/137#webassembly).

| Chrome | Chat | Linux, EasyTier and tools that use the sandbox |
| --- | --- | --- |
| 116–125 | Choose **Chat only** | Requires a newer browser |
| 126–136 | Choose **Chat only** or enable JSPI | Enable JSPI as described below |
| 137 and later | Ready by default | Ready by default |

The site remembers your Chat only choice and checks capabilities silently on each visit.

These browser versions support JSPI by default.

| Browser | Minimum Version |
| :--- | :--- |
| **Chrome / Edge / Chromium** | `137+` |
| **Firefox** | `153+` |
| **Safari / iOS** | `27+` |

<details>
<summary>Enable JSPI and optional exnref in Chromium 126–136</summary>

If the startup check shows **Your browser is out of date** with JSPI instructions, use the browser's experimental features page.

1. Open a new tab. Paste `chrome://flags/#enable-experimental-webassembly-jspi` into the address bar and press Enter. In Edge, use `edge://flags/#enable-experimental-webassembly-jspi`.
2. Set **Experimental WebAssembly JavaScript Promise Integration (JSPI)** to **Enabled**. Other Chromium browsers may use a different flags page. Search there for `JSPI`.
3. **Optional for ONNX Runtime.** If the startup check suggests enabling `exnref`, open `chrome://flags/#enable-experimental-webassembly-features` (in Edge, `edge://flags/#enable-experimental-webassembly-features`) and set **Experimental WebAssembly** to **Enabled**. This enables other experimental WebAssembly features as well.
4. Save your work and select **Relaunch**. Return to DSH Anywhere. It checks again on startup.

This change applies to the browser. Only JSPI is needed, including for PTC and Node.js. Resource links and PDF previews adapt automatically, and ONNX Runtime uses its Asyncify build when WebAssembly exception references are unavailable.

If the option is missing or managed by your organization, ask your administrator or upgrade the browser. Standard Chromium versions before 126 lack the required JSPI API.

</details>

---

## Quick Start

### 1. Connect to an existing instance or sign in locally

Already running `dsh web`? Choose **Connect to a DSH instance** on the welcome screen. You can also open **DSH instances** in the sidebar or **Settings → Hosts → Manage instances**. The server has its own sessions, models and workspaces. You can keep your Anywhere draft open and skip local sign-in.

- Paste the server address and request pairing. On a signed-in device, open **Settings → Remote connection** on that server, match the code and approve. Approval grants full access to the instance. You can revoke a device there later.
- Alternatively, paste a sign-in link or choose **QR image** to read a single-use login QR code locally. Check the destination before connecting. Prefer HTTPS and keep sign-in links private.
- For another site, choose **Copy address** or **Copy sign-in link** and paste into a new tab’s address bar. **Try direct link** can return 403 when `dsh web` blocks cross-site navigation. If only the port differs, use **Connect** or **Open** to launch a new tab directly.
- Your browser must be able to reach the server directly. Anywhere’s Wisp, Tailscale, EasyTier and SSH settings apply to the local runtime. Only the name and clean address are saved in this browser. Removing an instance just removes the bookmark.

For a local Anywhere workspace, choose either sign-in method below.
- **API Key**: Open **Settings** and paste your DeepSeek API key (`api.deepseek.com` works directly with no proxy needed).
- **DeepSeek Account Sign-In**: Click Sign In → approve in the DeepSeek login tab → when it redirects to a `http://127.0.0.1:…/oauth/callback` page, copy that URL from the address bar and paste it into the **"Finish DeepSeek sign-in"** dialog.

### 2. Choose where to work

- **Chat** is the initial default. To change the default for new tasks, choose a mode in **Settings → Session modes**. Selecting a mode before your first message changes only that conversation.
- **Agent Mode** runs programs with PTC. **Legacy mode** calls tools directly. Use the host icon beside the preset to select a host and directory. Changing modes keeps the workspace. Once the task starts, use a new task to change targets.
- **Local VM** uses a browser workspace. When you select a local workspace, the picker shows how much Linux data is missing from this browser. Confirm to cache the files. Choose **Download in background** to keep your current workspace and track progress in the sidebar or, when it’s closed, above the message box. The VM starts only when needed. Check its status in **Settings → Hosts**.
- **SSH** uses a saved host or one you add in the workspace picker. Choose **Manage hosts…** to open **Settings → Hosts**. Check the fingerprint against a trusted record. Open the right sidebar to browse remote files or start an interactive terminal. The SSH workspace button also opens these tabs and shows **Git Diff**. Agent commands use a fresh `/bin/sh` for each call. The interactive terminal uses the account’s shell and requires PTY support.

The local VM runs Alpine Linux. In **Workspace write** mode, use `pip install --user <package>` or a virtual environment for Python packages. For system packages, use `apk add <package>`. If the agent gets a read-only filesystem error, it can request approval for that command alone.

Run `dsh-get --list` to see optional components, or `dsh-get python ffmpeg` to download them in advance. The sidebar shows download and installation progress alongside the terminal output. When the sidebar is closed, progress appears above the message box. You can also follow downloads triggered by first use of Linux packages, Edge.js, FFmpeg, LibreOffice and ONNX Runtime. Run `dsh-get edge` to cache Edge.js before using PTC, local plugins or Node.js commands offline.

**Headless Chromium** runs as the Linux guest user with a fresh profile per command. Importing Playwright in Python, importing Playwright or Puppeteer in a Node entry script, or running a browser command installs the same component on first use. Run from a writable workspace. Use `dsh-get chromium` to download it in advance.

The examples below inspect a local development server running in the VM at `http://127.0.0.1:8000`. You can start one with `python3 -m http.server 8000 --bind 127.0.0.1` in the directory containing your site.

- **CLI** — Use `playwright-cli run-code` for all steps in one session. The CLI also supports one-shot `eval`, `snapshot` and `screenshot`. It does not keep a browser between commands.

  ```sh
  playwright-cli run-code 'async page => {
    await page.goto("http://127.0.0.1:8000")
    await page.screenshot({path: "page.png"})
    return page.evaluate(() => document.title)
  }' --raw
  ```

- **JavaScript** — Run `node check.mjs`. The launcher detects literal `import`, `import()` and `require()` calls in the entry script and connects Edge.js to Chromium over a private pipe. For Puppeteer use `import puppeteer from 'puppeteer'` with `await puppeteer.launch()`. For imports inside dependencies or computed module names, explicitly preload the driver with `node --import playwright check.mjs` or `node --import puppeteer check.mjs`.

  ```js
  import { chromium } from 'playwright'
  const browser = await chromium.launch()
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:8000')
  console.log(await page.evaluate(() => document.title))
  await page.screenshot({ path: 'page.png' })
  await browser.close()
  ```

- **Python** — Run `python3 check.py`. Playwright uses the same Edge.js driver.

  ```python
  from playwright.sync_api import sync_playwright

  with sync_playwright() as p:
      browser = p.chromium.launch()
      page = browser.new_page()
      page.goto("http://127.0.0.1:8000")
      print(page.evaluate("document.title"))
      page.screenshot(path="page.png")
      browser.close()
  ```

Each script can launch one headless Chromium with the packaged settings and create multiple pages. The launcher stages the driver in a temporary directory in the workspace. `playwright screenshot`, `playwright pdf`, `puppeteer browsers list`, `chromium --headless --dump-dom` and `chromium-headless-shell` also use the packaged browser.

Linux stops after 10 idle minutes in the browser or 5 minutes in the iOS app. An active terminal, command or background process keeps it running. The next command restarts Linux automatically. Save work in the workspace or home directory. Changes on the VM's temporary root filesystem disappear when it stops.

Linux tools use the VM's ext4 disk for temporary files (`$TMPDIR`) and caches (`$XDG_CACHE_HOME` under `$TMPDIR`). These survive automatic idle restarts within a session and clear on the first Linux boot of a new session. pip caching is off by default. Run `unset PIP_NO_CACHE_DIR` to allow caching in the current shell. Node, npm and pnpm keep their own cache settings.

Use an explicit path under `/tmp` or the workspace to exchange files with Node, Office and other host commands. Those shared paths have limited memory mapping support. For memory maps of files opened for writing, use `$TMPDIR`.

**SSH credentials** are tied to the network, host, port, username and authentication method. If you saved a password or key before this update, edit the host and enter it again once. Saved host settings and fingerprints stay in place.

SSH agent tools follow the session permission selector beside the message box. There is no separate prompt for each remote command. **Read-only** blocks file changes. **Workspace write** permits writes in the selected remote directory and temporary storage. Both modes require a working `bwrap` on Linux or `sandbox-exec` on macOS. If the host cannot enforce the selected mode, the tool stops. **Full access** runs directly with the SSH account's permissions. Files outside the workspace may be readable in all modes. A terminal you open yourself runs as the SSH account.

The **Files** tab shows the selected SSH directory. Use Refresh to see remote changes. File previews skip symbolic links and use `base64` on the server. File search requires `rg` on the server.

In the **Session panel**, check the SSH host and copy the remote directory without opening a connection. Select a subagent row to open its conversation. Use the arrow at the end of the row to open the subagent in the right sidebar and keep the parent conversation visible. Local session search in the browser matches titles only.

If a tab closes during a turn, **Session recovery** lets you choose which tasks to continue when you return. Continuing sends a new model request and may incur charges. Choosing **Don't continue** keeps saved history. Check any work already done before repeating it. Terminal processes are not restored.

New browser profiles enable this prompt by default. Existing profiles keep their plugin selection. To change it, open **Plugins** and search for **Session auto-resume**.

**Tailscale** and **EasyTier** are independent experimental plugins. Both start disabled. Enable either or both in **Plugins → Experimental**, then open **Settings → Network** to connect. SSH can use either private network independently of the internet exit. Browser HTTP over EasyTier remains unavailable.

Disabling a plugin closes its node and keeps the saved configuration and identity. If it was your internet exit, requests that need it will fail until you reconnect or explicitly select another exit. Enabled plugins restore saved connections at launch. Logging out of Tailscale or disconnecting EasyTier pauses automatic startup until you reconnect.

To join an **EasyTier** network, open **Settings → Network → Private networks → Connect EasyTier**. Use the same network name and unique secret on each device. On native clients, add `wss://web.dpsk.dev/_relay/easytier` as a peer. Advanced settings accept a custom WebSocket relay and static IPv4 CIDR. Clear any saved custom peer to use the shared relay.

Wait for the virtual IPv4 address, then run `ping -c 3 <other-device-ip>` in the Linux terminal. The sandbox maps its existing interface to the mesh address. Peers can reach services listening on `0.0.0.0` inside Linux. Keep private services on `127.0.0.1`. The shared relay provides mesh connectivity only. Keep Wisp selected for public internet access.

### 3. Install as an App (PWA)
- **Chrome / Edge**: Click the **Install** icon in the address bar.
- **iOS / iPadOS Safari**: Tap **Share → Add to Home Screen**.

The web app checks for updates when you open or reload the page, including when the installed app starts. It downloads a new version automatically and opens it before loading your workspace. Switching tabs or reconnecting does not trigger another check.

If the check or installation takes more than five seconds, the cached version opens so you can start working. If an update finishes later or another tab installs one, a notice appears in the sidebar or above the message box. If Linux is downloading, the notice waits until the download finishes.

Choose **Reload now** to save local state and load the update, or **Later** to keep working until the next reload or launch.

If any session in this tab is running or waiting for input, **Reload now** asks for confirmation. Cancel to let the work finish. Close standalone terminals yourself before reloading. They disconnect even when all sessions are idle.

Open **Settings → General → Version and updates** to see the current build, check again, or load a deferred update. If an update fails to install, the previous offline app stays available.

### 4. Import, Export & Manage Workspaces
Harness 0.4 upgrades saved workspaces and schedules on first launch. Earlier versions cannot open the upgraded records. If you plan to switch back to 0.3, try 0.4 in a separate browser profile.

- **Chat data** — Open **Settings → Data → Data management** to control Session Log uploads or import DeepSeek chats.
- **Workspace folders** — Choose **Edit workspace → Add folder** from the workspace menu. New sessions start in the main folder.
- In **Settings → Data → Workspaces and storage**, use **Export** for the current workspace or **Export all** for every workspace with browser folders. A single-folder export is a plain ZIP. Multi-folder and all-workspace exports include `.dsh-workspaces.json` to preserve workspace names, folder order and shared folders.
- **Upload workspace** creates fresh copies without replacing existing workspaces. For an ordinary ZIP with several top-level folders, choose one workspace per folder, a single workspace with multiple folders, or one project directory. ZIPs containing files at the top level open as one project.
- **Per-Folder Transfer**: In **Files**, tap **…** next to a folder or right-click it to upload files directly into it or download it as a `.zip`.

#### Back up or restore DSH data

Choose **Settings → Data → Workspaces and storage → Back up**. Finish active tasks first. Use a unique password of at least 12 characters and keep it somewhere safe. The app cannot recover it. Workspace exports are ordinary ZIP files and may contain private project files. Use **Back up** to encrypt both filenames and contents.

The backup ZIP contains the persistent browser filesystem under `/workspaces` and `/root`, including the DSH profile, conversations, attachments, settings, installed plugins and saved DSH credentials. Mounted files and permissions, SSH host records, private network identities, browser preferences outside these folders and the Linux system disk stay on the device. Reconnect those resources as needed.

Choose **Restore** and select your backup ZIP. Enter its password and confirm **Replace and reload**. This replaces the local DSH profile and files and interrupts active tasks. Back up the current profile first. Only restore your own trusted backups because they can contain executable plugins and scheduled tasks. Large backups need enough memory for the archive and space for a second copy of the files during restore.

#### Local folders

In a browser with a directory picker, enable **Local folders** under **Plugins → Experimental**. Select **+** beside **Local folders** in the **Session panel** to mount a folder and add it to the current workspace’s environment. To mount a folder without adding it to a workspace, use **Settings → Data**. Each folder requests read and write access. Changes affect files on your computer directly.

All local workspaces share the paths listed under `/mnt`. **Workspace write** and **Full access** let the agent write to all mounted folders. **Read-only** sessions cannot write. Use Bash, the agent's file tools, Office, FFmpeg or ONNX. SSH and Edge.js have no access to these mounts.

The agent receives the available mount paths on each local turn. Workspace ZIPs exclude mounted folders.

The eject icon beside a folder removes the mapping and its entries from workspace environments. Your files stay in place. Disabling the plugin disconnects all folders and remembers them for next time. If the browser asks for permission again, choose **Restore access** and retry the failed operation.

Use a workspace for tools that need POSIX rename, links, permission changes or frequent large writes. Browser mounts commit each Linux write separately. Avoid editing the same file in another application while a command is writing it.

### 5. Custom Wisp Proxy (Web App Only)
The [native iPhone app](#run-on-an-iphone-with-xcode) runs its own Wisp server automatically.

If you want all sandbox network traffic to exit through your own machine, open **Settings → Network → Internet egress → Wisp proxy server**, choose **Local**, and run:

```bash
npx -p @mercuryworkshop/wisp-js wisp-js-server
```

---

## Local Development & Self-Hosting

Use Node.js 24.22.3+ on the 24.x line and pnpm 11.28.5 for the pinned Harness build.

```bash
git submodule update --init
npm run patch:upstream   # apply tracked patches to pinned submodules
(
  set -e
  cd vendor/deepseek-harness
  CI=true pnpm install --frozen-lockfile
  pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries
  pnpm --filter @deepseek-ai/dsh-desktop run bundle
  pnpm exec tsx scripts/compile-referenced-projects.ts client
  # Account sign-in requires the Harness version in the client bundle.
  export DSH_CLIENT_VERSION="$(node -p "require('./package.json').version")"
  pnpm exec tsdown --config-loader native --env.DSH_BUILD_FACE client
  pnpm run build:web
)
npm ci
npm run build            # build dist/
npm run serve            # http://127.0.0.1:4173/ (includes /_relay + /oauth/callback)
```

Other useful scripts:

```bash
npm run dev:edge         # local Cloudflare Workers preview (wrangler dev)
npm run prebuilds:easytier  # rebuild the patched WASI core after patch:upstream
npm run typecheck        # TypeScript check
npm run test:unit        # Vitest unit tests
npm run test             # Playwright E2E suite (Chrome + WebKit iPhone 13)
npm run deploy           # upload R2 artifacts + deploy Cloudflare Worker
```

### Run on an iPhone with Xcode

On an Apple silicon Mac with Xcode 27, Go 1.27.4 or newer and the web build dependencies above, run these commands after building the patched Harness and installing the root npm dependencies.

```bash
npm run build:ios
open ios/DSH.xcodeproj
```

Select the DSH target, choose your team under **Signing & Capabilities**, then select an iPhone running iOS 27 or later with Developer Mode enabled and press **Run**. For an iPhone simulator, select it and press **Run** without a team. Rerun `npm run build:ios` after changing the web app, `ios/App.css` or the Go server.

The app bundles the UI, Linux image and tools in `ios/dist`. WKWebView loads them from `http://127.0.0.1:47321`. Keep the port and bundle ID stable so the app can reopen its workspaces. Install updates through Xcode. Safari has separate storage, so use the PWA’s pasted callback flow for DeepSeek sign-in.

To sign in to another DSH server, open **Settings → Hosts → Manage instances**, choose **Add instance** if you already have bookmarks, then tap **Scan QR code**. Tap the code in the camera view, verify the address and tap **Connect** to open it in your default browser. You can also choose a QR image or paste a link. Bookmarks only store the address and name.

**Settings → General → Haptic feedback** controls taps for new approval requests in the current conversation, recognized sign-in codes and workspace ZIP import results. See [iPhone native capabilities](ios/NativeCapabilities.md) for the plugin design and test coverage.

**Network.** Linux, Edge.js commands, the host HTTP bridge and public SSH use the app’s [Wisp v1](https://github.com/MercuryWorkshop/wisp-protocol/blob/v1/protocol.md) relay at `ws://127.0.0.1:47321/_relay/wisp/`. It checks the origin and a per-launch session cookie. The iPhone opens outbound TCP and UDP sockets itself. The relay does not carry ICMP (`ping`). The app ignores saved external exits and has no public Wisp fallback. Direct WebKit requests also use the phone’s network. Online models and remote services still require connectivity.

- **Permissions** — Both TCP and UDP are limited to public destinations. The relay blocks private and reserved addresses, local names and SMTP ports. It does not request [local network access](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy). Optional Tailscale and EasyTier routes remain separate.
- **Background execution** — When leaving the foreground, the app requests [time to save the workspace](https://developer.apple.com/documentation/uikit/extending-your-app-s-background-execution-time). Keep the app in the foreground for long jobs and active SSH sessions. iOS can suspend them or reclaim the web content process. If that happens, the app reloads the UI when active.
- **Memory and storage** — The app releases idle Office, FFmpeg, ONNX and Edge.js workers. Before an Office or FFmpeg job, it can also stop an idle Linux VM early. The app skips a second cache of the bundled Linux image, Office runtime and fonts. WebKit still applies [storage quotas and eviction policies](https://webkit.org/blog/14403/updates-to-storage-policy/). Export important workspaces as ZIP files from **Settings → Data → Workspaces and storage**.

To check a Debug build, add `--check-runtime` to the scheme’s launch arguments. Look for `DSH check` in the Xcode console with the storage backend, JSPI support, the loopback relay URL and the result of running `uname -sm` in Linux. Run the relay tests with `(cd ios && go test -race ./...)`. Each optional network check should exit with code 0.

- `--check-network` checks for HTTP 200 from `https://example.com/`.
- `--check-packages` uses `apk` to fetch `sysbench` from Alpine and `pip` to download a wheel from PyPI. The check discards both downloads.
- `--check-udp` queries `example.com` directly via `1.1.1.1:53`, bypassing the VM’s synthetic DNS.

For layout checks, open **Settings → Hosts** on an iPhone with a Dynamic Island. Check that the title and close button sit below the status bar. Rotate with the keyboard open in both **Add host** and the chat composer. The form should scroll to its actions and the send button should stay visible. Dismiss the keyboard and check that the page fills the safe area again.

See [Profiling the iPhone app](ios/Profiling.md) to measure CPU, wakeups, memory, VM startup, hashing cost and frame timing on a physical device.

---

<details>
<summary><strong>Technical Architecture & Project Layout</strong></summary>

DSH Anywhere runs the upstream DeepSeek Harness `web` profile inside a Dedicated Worker (via `@deepseek-ai/dsh-experimental-webworker-runtime`), pairs it with the stock `dsh web` UI, and mounts shared host volumes (`/workspaces`, `/root`, `/tmp`, and read-only `/opt/dsh`) into an in-browser Alpine Linux VM (`unkernel`) over 9p.

PTC and the local plugin manager use [Edge.js with QuickJS](https://wasmer.io/wasmer/edgejs-quickjs) through the [Wasmer SDK](https://github.com/wasmerio/wasmer-sdk). Each process runs in a dedicated Worker and accesses workspace files through the host. PTC retains the process across calls in the same environment. The web app downloads the guest on first use and caches it for offline use. The iOS app bundles it. Self-hosting requires a secure context, `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.

Alpine exposes `node`, `npm`, `pnpm` and `npx` through kwbox. Run them under `/workspaces`, `/root` or `/tmp` to share files with Linux. The first two persist across restarts. In workspace-write mode, npm and npx default to a temporary cache under `/tmp`. Package scripts run in Edge.js with its bundled shell and coreutils. Native Node add-ons, arbitrary Alpine executables and Linux's private root filesystem are unavailable.

Edge.js commands use Linux's network settings for DNS and outbound TCP. The built-in Wisp relays use the system DNS resolver for all hostnames, including package registries. They block private and reserved destination addresses. Edge.js handles HTTPS, so package registries need no browser CORS headers. Browser restrictions still apply to the WebSocket connection to Wisp. PTC sessions remain offline.

Only install trusted plugins, because their code runs in the Harness host and client.

```text
src/shared/                  core-js polyfills, page↔Worker control protocol, distros/relay URL resolution
src/worker/                  host Worker: OPFS mirror, Node-shim fixes, account bridge, workspace ops, pty
src/worker/vm/               unkernel Linux VM boot, 9p shared mounts, on-demand package installer
src/worker/modules/          ephemeral sub-Workers for LibreOffice, FFmpeg, and ONNX Runtime Web
src/worker/modules/edge/     Edge.js process lifecycle, workspace mounts and local plugin reloading
src/page/                    pre-Cordis bootstrap, control client, account bridge, ZIP helpers, iOS helpers
src/sw/sw.ts                 PWA Service Worker (Workbox precache manifest)
src/edge/                    Cloudflare Worker entrypoint + shared Node Wisp v1 server
ios/                         SwiftUI app, WKWebView, Go loopback server and Wisp v1 TCP/UDP relay
plugins/browser-workspace/   native UI plugin (General → Data, Files transfer menu, Sign-in & Wisp settings)
plugins/linux-runtime/       Cordis plugin bridging ctx.fs, ctx.subprocess (pipes + PTY), and ctx.sandbox
container/wisp/              standalone Wisp v1 server image for Cloudflare Containers
vendor/deepseek-harness/     git submodule at c66d09512 (0.4.1-alpha.1, patched via patches/)
vendor/unkernel/             browser VM host and guest tools at 3aa13b1, kernel WASM from unkernel@0.3.0-261211-8c60aa6
scripts/                     patch:upstream, pack-dist, guest prebuild builder, upload-r2, local dev server
```

### Deployment Topology
- **`https://web.dpsk.dev`** (AWS CloudFront, `PriceClass_All` APAC POPs):
  - `/*` → Cloudflare Worker (`dsh-browser.12f23eddde.workers.dev`) with Brotli/Gzip compression on static assets & `unkernel.wasm`.
  - `/_pkg/*` → Cloudflare R2 (`cdn.web.dpsk.dev`) via a 5-line CloudFront Function stripping `/_pkg`, with `Compress: false` and Range `206` edge caching.
  - `/_relay/*` → Node gateway on AWS Lightsail Singapore (`sg-2`). It serves Wisp v1 and forwards `/_relay/easytier` to a [loopback-only EasyTier relay](deploy/easytier/README.md).
- **Domain & CDN Configuration**: defaults live in `package.json` (`config.allowedOrigins`, `config.cdnOrigin`, `config.r2Bucket`) and can be overridden via environment variables (`ALLOWED_ORIGINS`, `DSH_CDN_ORIGIN`, `DSH_R2_BUCKET`, `DSH_DISTROS_BASE`, and GitHub Actions `vars.DSH_APP_ORIGIN`).

</details>

<details>
<summary><strong>Linux VM Details & Known Limitations</strong></summary>

- `/workspaces` and `/root` (including `/root/.dsh`) live in OPFS, while `/tmp` is RAM-only (no OPFS disk churn) — all three are mounted into the Alpine Linux VM over 9p (supporting symlinks and hard links); the packed runtime image (`/opt/dsh`) is mounted read-only over 9p so host tools and VM commands share identical paths.
- LibreOffice, FFmpeg, and ONNX Runtime Web run in ephemeral browser Workers and read/write paths under `/workspaces`, `/root`, or `/tmp`. If the Office worker crashes during a Word, Excel or PowerPoint PDF preview or export, the app retries locally with Ream and a bundled Chinese font. Fonts and pagination may differ.
- **Single-vCPU 9p contention**: heavy guest CPU jobs can add ~20 ms latency to concurrent 9p filesystem operations.
- **Shared mmap**: shared 9p mounts do not support writable shared `mmap`; keep SQLite WAL, LMDB, and writable NumPy memory maps on guest ext4/tmpfs (e.g. `/var/tmp` or `/run`).
- **Symlinks to private guest paths**: host file tools treat symlinks pointing outside `/workspaces`, `/root`, `/tmp`, and `/opt/dsh` as missing, and ZIP exports omit symlinks.
- **Startup diagnostics**: in DevTools → Performance, inspect `dsh:` marks under **Timings** (`dsh:mounted` marks UI handoff).

</details>

<details>
<summary><strong>Prebuilds, CI/CD & Upstream Patches</strong></summary>

- **Guest prebuilds (`prebuilds/`)**:
  - `npm run prebuilds:check` verifies inputs and `prebuilds/SHA256SUMS` without rebuilding.
  - `npm run prebuilds:update` regenerates the core EROFS image, `python.tar.gz`, `python-packages.tar.gz`, `poppler-utils.tar.gz`, `fonts.tar.gz`, and `index.json` (requires Zig 0.17.1; pass `-- --force` to refresh upstream packages).
  - The Python packages archive includes headless OpenCV. When the build cache is empty, refreshing the guest packages cross-compiles it using Zig, CMake, Ninja and Python 3. Normal app builds use the checked-in archives.
  - Verify checksums independently with `(cd prebuilds && shasum -a 256 -c SHA256SUMS)`.
- **LibreOffice prebuild** — The pinned `vendor/dsh-libreoffice-kit` and `patches/dsh-libreoffice-kit.patch` produce `prebuilds/libreoffice.tar.gz` (~44 MiB). The app build splits that archive into Wasm, loader, data and metadata files for streaming compilation and offline reuse.
- **Fonts** — Office and FFmpeg share a Western and symbol font archive and five individually downloadable CJK faces. Linux keeps the complete `fonts.tar.gz` for Poppler and Fontconfig. The extra font assets add about 49 MiB to the distribution and iOS bundle.
- **Edge.js prebuild** — Normal builds use `prebuilds/edge.webc.gz` (~27 MiB). `npm run prebuilds:edge` rebuilds the QuickJS guest from Edge.js commit `f3170cc` with legacy WebAssembly exceptions so Chromium 126 can run it with JSPI alone. It verifies the guest with exception references disabled and packages it with the assets from `wasmer/edgejs-quickjs@0.2.5`, `wasmer/bash@1.0.25` and `wasmer/coreutils@1.0.19`.
  - The tested toolchain was Wasmer CLI 7.6.0, wasixcc 0.4.7 with LLVM `21.1.206` and sysroot `v2026-07-30.1`, Binaryen 134, CMake, Make, Ninja, Perl and Python 3. Use `wasixccenv download-llvm 21.1.206` and `wasixccenv download-sysroot v2026-07-30.1` to install the WASIX toolchain after installing wasixcc.
- **Chromium prebuild** — `npm run prebuilds:chromium` extracts the Alpine headless shell, shared libraries and ICU data inside unkernel and bundles the Edge.js and Python clients. The build joins the two tracked parts in `prebuilds/` into one on-demand archive (~142 MiB). Run `npm run build` after refreshing it.
- **CI (`.github/workflows/ci.yml`)** runs type checking, unit and Cloudflare tests, and Chrome and WebKit end-to-end tests. Passing pushes to `main` upload immutable artifacts to R2 and deploy to Cloudflare Workers.
- **Instance pairing** — With the Harness CLI and Anywhere built, run `npm test -- --project chrome tests/instances-live.spec.ts` to exercise pairing, reopening a saved address and signing in by link against an isolated local `dsh web` server.
- **Chrome compatibility** runs on pinned Chrome for Testing builds in CI. Chrome 116 covers Chat, history, model selection and workspace export. Chrome 126 with JSPI and unmodified Chrome 137 exercise Linux, OPFS persistence, multi-folder export, code previews, Node.js, Office, FFmpeg and ONNX. To reproduce locally, build the app, download the matching [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) binary, then run `DSH_TEST_CHROME=126 CHROME_EXECUTABLE=/path/to/chrome npm test -- --project chrome --workers=1`. Use `116`, `126` or `137` with the corresponding executable. Playwright enables JSPI only for 126 and checks the actual browser version and API availability.
- **Upstream patches (`patches/deepseek-harness.patch`)**: minimal patch against Harness `c66d09512` (`0.4.1-alpha.1`), applied via `npm run patch:upstream`.

</details>

---

## Credits

Built on top of upstream [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [unkernel](https://www.npmjs.com/package/unkernel), [wisp-js](https://github.com/MercuryWorkshop/wisp-js), [epoxy-tls](https://github.com/MercuryWorkshop/epoxy-tls), [LibreOffice WASM](https://github.com/nicklausliu/dsh-libreoffice-kit), [FFmpeg.wasm](https://ffmpegwasm.netlify.app/), and [ONNX Runtime Web](https://onnxruntime.ai/).
