import { useState, type CSSProperties, type ReactNode } from 'react'

export const zh = /^zh\b/i.test(document.documentElement.lang || navigator.language)
// ── layout, matching upstream Settings rows (PreferenceRow) ──────────────────
export const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, padding: '16px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)', flexWrap: 'wrap' }
export const rowText: CSSProperties = { flex: '1 1 240px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4, paddingRight: 16 }
export const title: CSSProperties = { fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-primary)' }
export const desc: CSSProperties = { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' }
export const note = (error: boolean): CSSProperties => ({ fontSize: 12, lineHeight: '18px', color: error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)' })

export function Row({ heading, description, children, message, last, compact }: { compact?: boolean; heading: string; description: ReactNode; children?: ReactNode; message?: { text: string; error: boolean } | null; last?: boolean }) {
  return (
    <div style={last ? { ...row, borderBottom: 'none' } : row}>
      <div style={compact ? { ...rowText, flexBasis: 128, paddingRight: 0 } : rowText}>
        <div style={title}>{heading}</div>
        {description != null && <div style={desc}>{description}</div>}
        {message ? <div role="status" style={note(message.error)}>{message.text}</div> : null}
      </div>
      {children}
    </div>
  )
}

export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

export function useAction() {
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const run = (task: () => Promise<string | void>): void => {
    setBusy(true)
    setMessage(null)
    task().then((text) => { if (text) setMessage({ text, error: false }) }, (error: unknown) => { setMessage({ text: errorText(error), error: true }) })
      .finally(() => { setBusy(false) })
  }
  return { message, busy, run }
}

export const plainInput = { autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false }
export const field: CSSProperties = { ...note(false), display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 4 }
export const selectStyle: CSSProperties = {
  padding: '6px 10px',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l2)',
  background: 'transparent',
  color: 'inherit',
  fontSize: 13,
}

export const signInLinkStyle: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
  padding: '6px 12px', borderRadius: 8, fontSize: 13, fontWeight: 500,
  textDecoration: 'none', color: '#fff',
  background: 'var(--dsw-alias-brand-primary, #4d6bfe)',
}
