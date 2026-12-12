import type { RemoteHostKeyInfo } from '../worker/remote/protocol.ts'

export interface HostChromeCallbacks {
  onCancel(): void
  onRespondHostKey(requestId: string, accepted: boolean): void
}

export interface HostChromeController {
  showAuthUrl(title: string, description: string, url: string): void
  clearAuthUrl(): void
  showHostKeyPrompt(info: RemoteHostKeyInfo): void
  dispose(): void
}

export function createHostChrome(callbacks: HostChromeCallbacks): HostChromeController {
  const zh = /^zh\b/i.test(document.documentElement.lang || navigator.language)
  let modalEl: HTMLDivElement | null = null

  function removeModal(): void {
    modalEl?.remove()
    modalEl = null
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
    backdrop.setAttribute('aria-label', titleText)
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
      minWidth: '0',
      boxSizing: 'border-box',
      maxHeight: '100%',
      overflow: 'auto',
      overflowWrap: 'anywhere',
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
        actions.append(makeButton(zh ? '取消' : 'Cancel', false, () => {
          removeModal()
          callbacks.onCancel()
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
      removeModal()
    },
  }
}
