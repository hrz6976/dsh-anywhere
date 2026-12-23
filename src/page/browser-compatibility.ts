import { checkSupport } from '#unkernel/core/support.ts'
import { hasExnref, hasJspiApi } from '../shared/jspi.ts'

export const CHAT_ONLY_KEY = 'dsh-browser:chat-only'
export const EXNREF_HINT_KEY = 'dsh-browser:exnref-hint-dismissed'
const zh = /^zh\b/i.test(navigator.language)

interface BrowserIssue {
  kind: 'storage' | 'upgrade' | 'flags' | 'unsupported'
  canChat: boolean
  version?: number
}

// Use the engine version only to choose instructions. Some browsers backport JSPI.
function chromiumVersion(): number | undefined {
  const { userAgentData } = navigator as Navigator & { userAgentData?: { brands: { brand: string; version: string }[] } }
  const version = userAgentData?.brands.find(item => item.brand === 'Chromium')?.version
    ?? /\b(?:Headless)?Chrom(?:e|ium)\/(\d+)/.exec(navigator.userAgent)?.[1]
  return version ? Number.parseInt(version, 10) : undefined
}

/** JSPI is needed for local Linux and EasyTier, but not for the chat host. */
async function detectBrowserIssue(): Promise<BrowserIssue | undefined> {
  if (typeof navigator.storage?.getDirectory !== 'function') return { kind: 'storage', canChat: false }
  const support = await checkSupport()
  if (support.ok) return

  const canChat = support.wasm && support.bigint && typeof AbortSignal.any === 'function'
  const version = chromiumVersion()
  if (version !== undefined && version < 126) return { kind: 'upgrade', version, canChat }
  if (canChat && version !== undefined && version < 137 && !hasJspiApi()) return { kind: 'flags', version, canChat }
  return { kind: 'unsupported', canChat }
}

export async function checkBrowser(): Promise<boolean> {
  const issue = await detectBrowserIssue()
  if (!issue) {
    const version = chromiumVersion()
    if (version !== undefined && version >= 126 && version < 137 && !hasExnref()) showExnrefHint()
    return true
  }
  // Remember the user's choice, never a probe result. Storage and JSPI can change between visits.
  if (issue.canChat) {
    try {
      if (localStorage.getItem(CHAT_ONLY_KEY) === '1') return true
    } catch { /* Storage access restricted. */ }
  }
  if (!await showBrowserIssue(issue)) return false
  try { localStorage.setItem(CHAT_ONLY_KEY, '1') } catch { /* Continue for this page only. */ }
  return true
}

function flagAddress(feature: 'JSPI' | 'exnref'): string {
  const scheme = /\bEdgA?\//.test(navigator.userAgent) ? 'edge' : 'chrome'
  const flag = feature === 'JSPI' ? 'jspi' : 'features'
  const label = zh ? `复制 ${feature} 地址` : `Copy ${feature} address`
  return `<div class="flag-address"><code>${scheme}://flags/#enable-experimental-webassembly-${flag}</code>
    <button aria-label="${label}">${zh ? '复制' : 'Copy'}</button></div>`
}

function bindCopyButtons(container: HTMLElement) {
  for (const button of container.querySelectorAll<HTMLButtonElement>('.flag-address button')) {
    const code = button.previousElementSibling!
    button.onclick = async () => {
      try {
        await navigator.clipboard.writeText(code.textContent!)
        button.textContent = zh ? '已复制' : 'Copied'
      } catch {
        window.getSelection()?.selectAllChildren(code)
        button.textContent = zh ? '请手动复制' : 'Copy manually'
      }
    }
  }
}

function exnrefInstructions(): string {
  return `${zh
    ? '要让 ONNX Runtime 使用 JSPI 版本，可将 <strong>Experimental WebAssembly</strong> 设为 <strong>Enabled</strong>。此选项也会开启其他实验功能。'
    : 'To use the JSPI build of ONNX Runtime, set <strong>Experimental WebAssembly</strong> to <strong>Enabled</strong>. This also enables other experimental features.'}
    ${flagAddress('exnref')}`
}

// JSPI already works. Leave startup and the local sandbox available while offering the optional setting.
function showExnrefHint() {
  try {
    if (localStorage.getItem(EXNREF_HINT_KEY) === '1' || localStorage.getItem(CHAT_ONLY_KEY) === '1') return
  } catch { /* Storage access restricted. */ }
  const hint = document.createElement('aside')
  hint.id = 'exnref-hint'
  hint.lang = zh ? 'zh' : 'en'
  hint.innerHTML = `<details>
    <summary>${zh ? '开启 exnref（可选）' : 'Enable exnref (optional)'}</summary>
    <div class="instructions">${zh ? '将下方地址粘贴到新标签页的地址栏。' : 'Paste the address below into a new tab.'} ${exnrefInstructions()}</div>
    <p>${zh ? '保存工作后点击 Relaunch 重启浏览器。' : 'Save your work and select Relaunch to restart the browser.'}</p>
  </details>
  <button class="dismiss">${zh ? '不再提示' : 'Dismiss'}</button>`
  bindCopyButtons(hint)
  hint.querySelector<HTMLButtonElement>('.dismiss')!.onclick = () => {
    hint.remove()
    try { localStorage.setItem(EXNREF_HINT_KEY, '1') } catch { /* Dismiss for this page only. */ }
  }
  document.body.append(hint)
}

async function showBrowserIssue({ kind, version, canChat }: BrowserIssue): Promise<boolean> {
  const dialog = document.createElement('dialog')
  dialog.id = 'browser-compatibility'
  dialog.lang = zh ? 'zh' : 'en'
  dialog.setAttribute('aria-labelledby', 'compat-title')
  dialog.setAttribute('aria-describedby', 'compat-reason')
  dialog.addEventListener('cancel', event => event.preventDefault())
  let title: string
  let reason: string
  if (kind === 'storage') {
    title = zh ? '无法使用浏览器存储' : 'Browser storage unavailable'
    reason = zh ? '请通过 HTTPS 打开此页，并允许网站使用本地存储（OPFS）。'
      : 'Open this page over HTTPS and allow the site to use local storage (OPFS).'
  } else if (kind === 'unsupported') {
    title = zh ? '浏览器不兼容' : 'Browser not supported'
    reason = zh ? '本地 Linux 沙箱需要 WebAssembly JSPI。请检查浏览器是否禁用了 WebAssembly，或升级到 Chrome / Edge 137+、Firefox 153+ 或 Safari 27+。'
      : 'The local Linux sandbox requires WebAssembly JSPI. Check whether WebAssembly is disabled or upgrade to Chrome / Edge 137+, Firefox 153+ or Safari 27+.'
  } else {
    title = zh ? '浏览器过旧' : 'Your browser is out of date'
    if (kind === 'flags') {
      reason = zh ? `检测到 Chromium ${version} 内核。要运行本地 Linux 沙箱，请开启 WebAssembly JSPI。`
        : `To run the local Linux sandbox on Chromium ${version}, enable WebAssembly JSPI.`
    } else {
      reason = zh ? `当前 Chromium ${version} 内核不支持本地 Linux 沙箱所需的 WebAssembly JSPI。请升级到 Chrome 或 Edge 137 及以上版本，再重新打开此页。`
        : `Chromium ${version} lacks the WebAssembly JSPI API required by the local Linux sandbox. Upgrade to Chrome or Edge 137 or later and reopen this page.`
    }
  }
  dialog.innerHTML = `
    <h1 id="compat-title">${title}</h1>
    <p id="compat-reason">${reason}</p>
    ${kind === 'flags' ? `<p>${zh ? '复制下方需要的地址，粘贴到新标签页的地址栏并按回车。' : 'Paste the address for each setting into a new tab and press Enter.'}</p>
    <ol>
      <li>${zh ? '将 <strong>JSPI</strong> 设为 <strong>Enabled（已启用）</strong>。' : 'Set <strong>JSPI</strong> to <strong>Enabled</strong>.'}
        ${flagAddress('JSPI')}
      </li>
      ${hasExnref() ? '' : `<li><strong>${zh ? '开启 exnref（可选）' : 'Enable exnref (optional)'}</strong><br>${exnrefInstructions()}</li>`}
      <li>${zh ? '保存工作并点击 <strong>Relaunch（重启）</strong>，再回到此页。' : 'Save your work and click <strong>Relaunch</strong>. Return here after the browser restarts.'}</li>
    </ol>
    <p class="hint">${zh ? '若没有 JSPI 选项或由单位管理，请联系管理员或升级到 Chrome / Edge 137 及以上版本。'
      : 'If JSPI is missing or managed, contact your administrator or upgrade to Chrome / Edge 137 or later.'}</p>` : ''}
    ${canChat ? `<p>${zh ? '无需开启 JSPI 即可聊天，但无法使用本地沙箱和 EasyTier。'
      : 'You can chat without JSPI. The local sandbox and EasyTier will be unavailable.'}</p>` : ''}
    <footer>
      ${canChat ? `<button id="chat-only">${zh ? '仅聊天' : 'Chat only'}</button>` : ''}
      <button id="retry-browser">${zh ? '重新检测' : 'Check again'}</button>
    </footer>`
  bindCopyButtons(dialog)
  dialog.querySelector<HTMLButtonElement>('#retry-browser')!.onclick = () => location.reload()
  document.body.append(dialog)
  dialog.showModal()
  const chat = dialog.querySelector<HTMLButtonElement>('#chat-only')
  if (!chat) return false
  return new Promise(resolve => {
    chat.onclick = () => {
      dialog.close()
      dialog.remove()
      resolve(true)
    }
  })
}
