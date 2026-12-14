import { useEffect, useRef, useState, type CSSProperties } from 'react'
import {
  Button, IconCheckOutlineRegular, IconCopyOutlineRegular, IconGlobeOutlineRegular, IconLinkOutlineRegular,
  IconPlusOutlineRegular, IconRightUpOutlineRegular, IconUploadOutlineRegular, Input, Modal, Tooltip, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { QRCanvas } from 'qr/dom.js'
import { INSTANCE_KEY, parseInstance, readInstances, type SavedInstance } from '../../../src/shared/dsh-instances.ts'

const zh = /^zh\b/i.test(document.documentElement.lang || navigator.language)
const title = zh ? 'DSH 实例' : 'DSH instances'
const closeLabel = zh ? '关闭' : 'Close'
const cancel = zh ? '取消' : 'Cancel'
const stack: CSSProperties = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, fontSize: 13, lineHeight: '20px' }
const field: CSSProperties = { ...stack, gap: 6 }
const line: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const hint: CSSProperties = { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' }
const errorStyle: CSSProperties = { ...hint, color: 'var(--dsw-alias-state-error-primary)' }
const wrap: CSSProperties = { overflowWrap: 'anywhere', userSelect: 'text' }
const addLabel = zh ? '添加实例' : 'Add instance'
const copyAddress = zh ? '复制地址' : 'Copy address'
const pasteHint = zh
  ? '跨站直连可能返回 403 或要求重新登录。建议复制后粘贴到新标签页的地址栏，再按回车。'
  : 'Cross-site links may return 403 or ask you to sign in again. Copy and paste into a new tab’s address bar, then press Enter.'

// dsh web rejects Sec-Fetch-Site: cross-site and uses SameSite=Strict
// cookies. Prefer address-bar navigation unless only the port changes.
function preferPaste(address: string) {
  const url = new URL(address)
  return url.hostname !== location.hostname || url.protocol !== location.protocol
}

function openInstance(href: string) {
  // The other site must own its entire login flow, cookies and WebSocket.
  window.open(href, '_blank', 'noopener,noreferrer')
}

function load() {
  try { return readInstances(localStorage.getItem(INSTANCE_KEY), location.origin) }
  catch { return [] }
}

async function readInvitation(file: File) {
  const image = await createImageBitmap(file)
  try {
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height))
    const scanner = new QRCanvas({}, { cropToSquare: false, async: true })
    const value = await scanner.drawImage(image, Math.round(image.height * scale), Math.round(image.width * scale))
    if (typeof value === 'string' && parseInstance(value, location.origin)?.kind === 'qr') return value
    throw new Error('Invalid invitation')
  } finally {
    image.close()
  }
}

interface EditorProps {
  existing?: SavedInstance
  instances: SavedInstance[]
  back(): void
  close(): void
  save(entry: SavedInstance): boolean
  copy(href: string): Promise<boolean>
}

function Editor({ existing, instances, back, close, save, copy }: EditorProps) {
  const [value, setValue] = useState(existing?.address ?? '')
  const [name, setName] = useState(existing?.name ?? '')
  const [remember, setRemember] = useState(true)
  const picker = useRef<HTMLInputElement>(null)
  const [reading, setReading] = useState(false)
  const [invalidImage, setInvalidImage] = useState(false)
  const target = parseInstance(value, location.origin)
  const login = target && target.kind !== 'address'
  const paste = !existing && target && preferPaste(target.address)
  const match = instances.find(entry => entry.address === target?.address)
  const invalid = value.trim() && !target
    ? zh ? '请输入其他实例的完整 HTTP 或 HTTPS 地址，或有效的登录链接。' : 'Enter another instance’s full HTTP or HTTPS address or a valid sign-in link.'
    : existing && login
    ? zh ? '编辑时只需填写实例地址。请用「添加实例」打开登录链接。' : 'Use a plain address here. Open sign-in links with Add instance.'
    : existing && match && match.address !== existing.address
    ? zh ? '这个实例已保存。' : 'This instance is already saved.'
    : null
  const disabled = !target || !!invalid || reading
  const importImage = async (file: File) => {
    setReading(true)
    setInvalidImage(false)
    setValue('')
    try { setValue(await readInvitation(file)) }
    catch { setInvalidImage(true) }
    finally { setReading(false) }
  }
  const submit = async (viaClipboard: boolean) => {
    if (!target || disabled) return
    if (viaClipboard && !await copy(target.href)) return
    const label = name.trim() || (existing ? '' : match?.name ?? '')
    if (remember && !save({ address: target.address, name: label })) return
    if (viaClipboard) {
      setValue('')
      setName('')
    } else if (!existing) {
      openInstance(target.href)
      if (!remember) close()
    }
  }
  return <form style={stack} onSubmit={event => { event.preventDefault(); if (!paste) void submit(false) }} autoComplete="off">
    {!existing && <div style={hint}>{zh
      ? '在新标签页使用目标实例的会话、模型和工作区。浏览器需能直接访问该 dsh web 地址。'
      : 'Open the server’s sessions, models and workspaces in a new tab. Your browser needs direct access to dsh web.'}</div>}
    <div style={field}>
      <div style={{ ...line, justifyContent: 'space-between' }}>
        <label htmlFor="instance-address">{zh ? existing ? '实例地址' : '实例地址或登录链接' : existing ? 'Instance address' : 'Address or sign-in link'}</label>
        {!existing && <>
          <input ref={picker} type="file" accept="image/*" hidden onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void importImage(file)
          }} />
          <Button size="sm" disabled={reading} icon={<IconUploadOutlineRegular size={14} />} onClick={() => picker.current?.click()}>
            {zh ? '二维码图片' : 'QR image'}
          </Button>
        </>}
      </div>
      <Input id="instance-address" data-modal-autofocus inputMode="url" autoCapitalize="none" spellCheck={false} disabled={reading}
        icon={<IconLinkOutlineRegular size={16} />} placeholder="https://dsh.example.com/"
        value={login ? target.address : value}
        onChange={event => { setInvalidImage(false); setValue(event.target.value) }} />
      {invalidImage && <div role="alert" style={errorStyle}>{zh ? '未识别到 DSH 登录二维码，请换一张清晰的图片。' : 'Could not read a DSH sign-in QR code. Try a clearer image.'}</div>}
      {invalid && <div role="alert" style={errorStyle}>{invalid}</div>}
      {login && !existing && <div role="status" style={hint}>
        {target.kind === 'qr' ? zh ? '已识别一次性二维码。' : 'Single-use QR code detected. ' : zh ? '登录链接已识别。' : 'Sign-in link detected. '}
        {zh ? '登录链接含凭据，请勿转发。收藏仅保存地址，编辑地址将清除凭据。' : 'Keep this link private. Bookmarks omit credentials. Editing the address clears them.'}
      </div>}
      {target?.address.startsWith('http:') && <div style={errorStyle}>{zh ? 'HTTP 连接未加密。请核对地址，仅在可信网络中使用。' : 'HTTP is unencrypted. Verify the address and use only a trusted network.'}</div>}
    </div>
    <div style={field}>
      {!existing && <label style={line}>
        <input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />
        {zh ? '在此浏览器中保存实例' : 'Save this instance in this browser'}
      </label>}
      {remember && <Input aria-label={zh ? '实例名称' : 'Instance name'} maxLength={60} value={name}
        placeholder={(!existing && match?.name) || (zh ? '实例名称（选填）' : 'Instance name (optional)')} onChange={event => setName(event.target.value)} />}
    </div>
    {!existing && !login && <div style={hint}>{zh
      ? '只有地址？打开后可申请配对。在已登录设备的「设置 → 远程连接」核对配对码并批准，或从那里复制登录链接。'
      : 'With just an address, request pairing after opening. On a signed-in device, go to Settings → Remote connection to match and approve the code or copy a sign-in link.'}</div>}
    {paste && <div style={hint}>{pasteHint}</div>}
    <div style={{ ...line, justifyContent: 'flex-end' }}>
      {instances.length > 0 && <Button onClick={back}>{cancel}</Button>}
      <Button variant={paste ? 'outline' : 'primary'} type={paste ? 'button' : 'submit'}
        onClick={paste ? () => void submit(false) : undefined} disabled={disabled} icon={!existing && <IconRightUpOutlineRegular size={16} />}>
        {existing ? zh ? '保存' : 'Save' : zh ? '连接' : 'Connect'}
      </Button>
      {paste && <Button variant="primary" disabled={disabled} icon={<IconCopyOutlineRegular size={16} />} onClick={() => void submit(true)}>
        {login ? zh ? '复制登录链接' : 'Copy sign-in link' : copyAddress}
      </Button>}
    </div>
  </form>
}

function Manager({ close }: { close(): void }) {
  const [instances, setInstances] = useState(load)
  const [editing, setEditing] = useState<SavedInstance | 'new' | null>(null)
  const [removing, setRemoving] = useState<SavedInstance | null>(null)
  const [failed, setFailed] = useState(false)
  const [copied, setCopied] = useState<boolean | null>(null)
  useEffect(() => {
    if (copied === null) return
    const timer = window.setTimeout(() => setCopied(null), 6500)
    return () => window.clearTimeout(timer)
  }, [copied])
  const copy = async (href: string) => {
    const ok = await writeClipboard(href)
    setCopied(ok)
    return ok
  }
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (!event.key || event.key === INSTANCE_KEY) setInstances(load())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  const back = () => {
    setFailed(false)
    setRemoving(null)
    setEditing(null)
  }
  function update(replace?: string, entry?: SavedInstance) {
    try {
      const next = load().filter(item => item.address !== replace && item.address !== entry?.address)
      if (entry) next.unshift(entry)
      if (next.length) localStorage.setItem(INSTANCE_KEY, JSON.stringify(next))
      else localStorage.removeItem(INSTANCE_KEY)
      setInstances(next)
      back()
      return true
    } catch {
      setFailed(true)
      return false
    }
  }
  const existing = editing && editing !== 'new' ? editing : undefined
  return <Modal open title={title} onClose={close} closeLabel={closeLabel} className="dsh-instances" contentClassName="dsh-instances-scroll">
    <style>{`
      .dsh-instances[role="dialog"] { width: min(464px, 100%); max-height: 100% }
      .dsh-instances .dsh-instances-scroll { overflow-y: auto; overscroll-behavior: contain }
    `}</style>
    <div style={stack}>
      {copied === true && <div role="status" style={line}>
        <IconCheckOutlineRegular size={16} />
        {zh ? '已复制。请在新标签页的地址栏粘贴并前往。' : 'Copied. Paste into a new tab’s address bar and press Enter.'}
      </div>}
      {copied === false && <div role="alert" style={errorStyle}>{zh ? '复制失败，请检查剪贴板权限。' : 'Copy failed. Check clipboard access.'}</div>}
      {removing ? <>
        <div style={wrap}>{zh ? '移除' : 'Remove'} {removing.name || removing.address}{zh ? '？' : '?'}</div>
        <div style={hint}>{zh ? '仅移除此浏览器中的收藏，不会退出登录或撤销设备授权。' : 'This removes the bookmark only. You will stay signed in and the device will remain authorized.'}</div>
        <div style={{ ...line, justifyContent: 'flex-end' }}>
          <Button onClick={back}>{cancel}</Button>
          <Button variant="primary" onClick={() => update(removing.address)}>{zh ? '确认移除' : 'Confirm removal'}</Button>
        </div>
      </> : editing || !instances.length
        ? <Editor existing={existing} instances={instances} back={back} close={close} copy={copy} save={entry => update(existing?.address, entry)} />
        : <>
          <div style={hint}>
            {zh ? '登录后，在该实例的「设置 → 远程连接」审批配对或管理设备。' : 'Use Settings → Remote connection on the instance to approve pairing or manage devices. '}
            {instances.some(item => preferPaste(item.address)) && pasteHint}
          </div>
          {instances.map(item => <div key={item.address} style={{ ...line, borderBottom: '1px solid var(--dsw-alias-border-l2)', paddingBottom: 12 }}>
            <div style={{ ...wrap, flex: '1 1 160px', minWidth: 0 }}>
              {item.name && <div style={{ fontWeight: 500 }}>{item.name}</div>}
              <div dir="ltr" style={item.name ? hint : undefined}>{item.address}</div>
            </div>
            <div style={{ ...line, marginLeft: 'auto', gap: 2 }}>
              <Button size="sm" onClick={() => setEditing(item)}>{zh ? '编辑' : 'Edit'}</Button>
              <Button size="sm" onClick={() => setRemoving(item)}>{zh ? '移除' : 'Remove'}</Button>
              <Button size="sm" variant={preferPaste(item.address) ? 'ghost' : 'outline'} icon={<IconRightUpOutlineRegular size={14} />} onClick={() => openInstance(item.address)}>{zh ? '打开' : 'Open'}</Button>
              <Button size="sm" variant={preferPaste(item.address) ? 'outline' : 'ghost'} icon={<IconCopyOutlineRegular size={14} />} onClick={() => void copy(item.address)}>{copyAddress}</Button>
            </div>
          </div>)}
          <Button variant="outline" icon={<IconPlusOutlineRegular size={16} />} onClick={() => setEditing('new')}>{addLabel}</Button>
        </>}
      {failed && <div role="alert" style={errorStyle}>{zh ? '无法写入浏览器存储，请检查可用空间和站点权限。' : 'Could not save. Check site permissions and available storage.'}</div>}
    </div>
  </Modal>
}

export function ConnectInstance({ placement = 'welcome' }: { placement?: 'welcome' | 'sidebar' | 'rail' | 'settings' }) {
  const [open, setOpen] = useState(false)
  const show = () => setOpen(true)
  const icon = <IconGlobeOutlineRegular size={18} />
  return <>
    {placement === 'rail' ? <Tooltip label={title} side="right" portal>
      <Button aria-label={title} icon={icon} onClick={show} />
    </Tooltip> : placement === 'sidebar' ? <Button style={{ width: '100%', justifyContent: 'flex-start' }} icon={icon} onClick={show}>{title}</Button>
    : placement === 'settings' ? <Button variant="outline" size="sm" onClick={show}>{zh ? '管理实例' : 'Manage instances'}</Button>
    : <Button style={{ margin: '-6px 24px 0', flexShrink: 0 }} icon={icon} onClick={show}>{zh ? '连接 DSH 实例' : 'Connect to a DSH instance'}</Button>}
    {open && <Manager close={() => setOpen(false)} />}
  </>
}
