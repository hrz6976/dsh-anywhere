/**
 * Zero-dependency page-level chrome overlay (completely outside Cordis) for
 * Remote Server Backends.
 *
 * Guarantees the user can never be trapped by a crashed, disconnected, or
 * version-skewed remote `dsh web` host, and surfaces interactive Tailscale
 * login / SSH check-mode URLs and OpenSSH TOFU host-key prompts even before
 * the Cordis UI mounts.
 */
import type { RemoteLinkStatus } from '../remote/types.ts'
import type { TailscaleHostKeyInfo } from '../worker/tailscale/protocol.ts'

export interface HostChromeCallbacks {
  onSwitchToLocal(): void
  onRetry(): void
  onRestartManaged(): void
  onRespondHostKey(requestId: string, accepted: boolean): void
}

export interface HostChromeController {
  setLinkStatus(status: RemoteLinkStatus): void
  showAuthUrl(title: string, description: string, url: string): void
  clearAuthUrl(): void
  showHostKeyPrompt(info: TailscaleHostKeyInfo): void
  dispose(): void
}

const zh = typeof navigator !== 'undefined' && /^zh\b/i.test(document.documentElement.lang || navigator.language)

export function createHostChrome(callbacks: HostChromeCallbacks): HostChromeController {
  let bannerEl: HTMLDivElement | null = null
  let modalEl: HTMLDivElement | null = null

  function removeBanner(): void {
    bannerEl?.remove()
    bannerEl = null
  }

  function removeModal(): void {
    modalEl?.remove()
    modalEl = null
  }

  function ensureBanner(): HTMLDivElement {
    if (bannerEl !== null) return bannerEl
    const el = document.createElement('div')
    el.id = 'dsh-remote-host-banner'
    el.setAttribute('role', 'status')
    Object.assign(el.style, {
      position: 'fixed',
      top: '0',
      insetInline: '0',
      zIndex: '10050',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '12px',
      padding: '8px 14px',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '13px',
      lineHeight: '1.4',
      color: '#fff',
      background: '#1f2937',
      boxShadow: '0 2px 8px rgba(0,0,0,0.25)',
      flexWrap: 'wrap',
    })
    document.body.append(el)
    bannerEl = el
    return el
  }

  function makeButton(label: string, primary: boolean, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = label
    Object.assign(btn.style, {
      padding: '5px 11px',
      borderRadius: '6px',
      border: primary ? 'none' : '1px solid rgba(255,255,255,0.35)',
      background: primary ? '#4d6bfe' : 'transparent',
      color: '#fff',
      fontSize: '12px',
      fontWeight: '500',
      cursor: 'pointer',
    })
    btn.addEventListener('click', onClick)
    return btn
  }

  function openModal(titleText: string, bodyText: string, contentBuilder: (box: HTMLDivElement) => void): void {
    removeModal()
    const backdrop = document.createElement('div')
    backdrop.id = 'dsh-remote-host-modal'
    backdrop.setAttribute('role', 'dialog')
    backdrop.setAttribute('aria-modal', 'true')
    Object.assign(backdrop.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '10060',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '16px',
      background: 'rgba(0,0,0,0.55)',
      fontFamily: 'system-ui, -apple-system, sans-serif',
    })
    const card = document.createElement('div')
    Object.assign(card.style, {
      width: '100%',
      maxWidth: '460px',
      background: '#18181b',
      color: '#f4f4f5',
      borderRadius: '12px',
      padding: '20px',
      border: '1px solid rgba(255,255,255,0.12)',
      boxShadow: '0 12px 32px rgba(0,0,0,0.4)',
      display: 'flex',
      flexDirection: 'column',
      gap: '12px',
    })
    const h = document.createElement('div')
    h.textContent = titleText
    Object.assign(h.style, { fontSize: '15px', fontWeight: '600' })
    const p = document.createElement('div')
    p.textContent = bodyText
    Object.assign(p.style, { fontSize: '13px', color: '#d4d4d8', whiteSpace: 'pre-wrap' })
    card.append(h, p)
    contentBuilder(card)
    backdrop.append(card)
    document.body.append(backdrop)
    modalEl = backdrop
  }

  return {
    setLinkStatus(status) {
      if (status.phase === 'connected') {
        removeBanner()
        removeModal()
        return
      }
      if (status.phase !== 'reconnecting' && status.phase !== 'failed') return

      const el = ensureBanner()
      el.style.background = status.phase === 'failed' ? '#991b1b' : '#92400e'
      el.textContent = ''

      const text = document.createElement('span')
      text.textContent = `${status.hostLabel}: ${status.detail}${status.error ? ` — ${status.error}` : ''}`
      const actions = document.createElement('div')
      Object.assign(actions.style, { display: 'flex', gap: '8px', alignItems: 'center' })

      if (status.sharedInstanceConflict) {
        actions.append(makeButton(
          zh ? '重启托管 DSH' : 'Restart managed DSH',
          true,
          () => { callbacks.onRestartManaged() },
        ))
      } else {
        actions.append(makeButton(
          zh ? '重试' : 'Retry',
          true,
          () => { callbacks.onRetry() },
        ))
      }
      actions.append(makeButton(
        zh ? '切换回本地' : 'Switch to Local',
        false,
        () => { callbacks.onSwitchToLocal() },
      ))
      el.append(text, actions)
    },

    showAuthUrl(title, description, url) {
      openModal(title, description, (card) => {
        const actions = document.createElement('div')
        Object.assign(actions.style, { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '4px' })

        const link = document.createElement('a')
        link.href = url
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        link.textContent = `${zh ? '打开授权链接' : 'Open authorization link'} ↗`
        Object.assign(link.style, {
          display: 'inline-flex',
          alignItems: 'center',
          padding: '6px 12px',
          borderRadius: '6px',
          background: '#4d6bfe',
          color: '#fff',
          fontSize: '13px',
          fontWeight: '500',
          textDecoration: 'none',
        })
        actions.append(link)
        actions.append(makeButton(zh ? '切换回本地' : 'Switch to Local', false, () => {
          removeModal()
          callbacks.onSwitchToLocal()
        }))
        card.append(actions)
      })
    },

    clearAuthUrl() {
      removeModal()
    },

    showHostKeyPrompt(info) {
      const title = zh ? '验证远程主机 SSH 指纹' : 'Verify remote SSH host key'
      const body = zh
        ? `首次连接到 ${info.host}:${String(info.port)}。\n密钥类型：${info.keyType}\n指纹：${info.fingerprint}\n\n确认信任并固定此主机密钥？`
        : `First connection to ${info.host}:${String(info.port)}.\nKey type: ${info.keyType}\nFingerprint: ${info.fingerprint}\n\nTrust and pin this host key?`
      openModal(title, body, (card) => {
        const actions = document.createElement('div')
        Object.assign(actions.style, { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '4px' })
        actions.append(makeButton(zh ? '拒绝' : 'Reject', false, () => {
          removeModal()
          callbacks.onRespondHostKey(info.requestId, false)
        }))
        actions.append(makeButton(zh ? '信任并继续' : 'Trust and continue', true, () => {
          removeModal()
          callbacks.onRespondHostKey(info.requestId, true)
        }))
        card.append(actions)
      })
    },

    dispose() {
      removeBanner()
      removeModal()
    },
  }
}
