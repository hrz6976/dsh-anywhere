/**
 * Minimal RFC 1035 DNS A-record query encoder and response decoder used to
 * resolve hostnames over EasyTier's smoltcp UDP data plane (e.g. through an
 * EasyTier exit node).
 */

const DNS_HEADER_LEN = 12
const TYPE_A = 1
const CLASS_IN = 1

export function encodeDnsAQuery(hostname: string, transactionId: number): Uint8Array {
  const clean = hostname.trim().replace(/\.$/, '')
  if (clean === '') throw new Error('DNS hostname must not be empty')
  const labels = clean.split('.')
  const encodedLabels: Uint8Array[] = []
  let qnameLen = 1 // trailing 0 byte
  for (const label of labels) {
    const bytes = new TextEncoder().encode(label)
    if (bytes.byteLength === 0 || bytes.byteLength > 63) {
      throw new Error(`Invalid DNS label in hostname "${hostname}"`)
    }
    encodedLabels.push(bytes)
    qnameLen += 1 + bytes.byteLength
  }

  const out = new Uint8Array(DNS_HEADER_LEN + qnameLen + 4)
  const view = new DataView(out.buffer)
  view.setUint16(0, transactionId & 0xffff, false)
  view.setUint16(2, 0x0100, false) // Standard query, recursion desired (RD)
  view.setUint16(4, 1, false) // QDCOUNT = 1
  let offset = DNS_HEADER_LEN
  for (const label of encodedLabels) {
    out[offset++] = label.byteLength
    out.set(label, offset)
    offset += label.byteLength
  }
  out[offset++] = 0
  view.setUint16(offset, TYPE_A, false)
  view.setUint16(offset + 2, CLASS_IN, false)
  return out
}

function skipDnsName(packet: Uint8Array, startOffset: number): number {
  let offset = startOffset
  let jumps = 0
  while (offset < packet.byteLength) {
    const len = packet[offset]!
    if (len === 0) return offset + 1
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= packet.byteLength) throw new Error('Truncated DNS name pointer')
      return offset + 2
    }
    if ((len & 0xc0) !== 0) throw new Error('Invalid DNS label flags')
    offset += 1 + len
    if (++jumps > 128) throw new Error('DNS name loop')
  }
  throw new Error('Truncated DNS name')
}

export function decodeDnsAResponse(packet: Uint8Array, expectedTransactionId: number): string[] {
  if (packet.byteLength < DNS_HEADER_LEN) {
    throw new Error('DNS response too short')
  }
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
  const id = view.getUint16(0, false)
  if (id !== (expectedTransactionId & 0xffff)) {
    throw new Error(`DNS transaction ID mismatch (expected ${expectedTransactionId}, got ${id})`)
  }
  const flags = view.getUint16(2, false)
  const rcode = flags & 0x000f
  if (rcode === 3) {
    return []
  }
  if (rcode !== 0) {
    throw new Error(`DNS lookup failed with RCODE ${rcode}`)
  }

  const qdCount = view.getUint16(4, false)
  const anCount = view.getUint16(6, false)
  let offset = DNS_HEADER_LEN
  for (let i = 0; i < qdCount; i += 1) {
    offset = skipDnsName(packet, offset) + 4
    if (offset > packet.byteLength) throw new Error('Truncated DNS question')
  }

  const ips: string[] = []
  for (let i = 0; i < anCount; i += 1) {
    offset = skipDnsName(packet, offset)
    if (offset + 10 > packet.byteLength) throw new Error('Truncated DNS answer header')
    const rtype = view.getUint16(offset, false)
    const rclass = view.getUint16(offset + 2, false)
    const rdlength = view.getUint16(offset + 8, false)
    offset += 10
    if (offset + rdlength > packet.byteLength) throw new Error('Truncated DNS answer payload')
    if (rtype === TYPE_A && rclass === CLASS_IN && rdlength === 4) {
      ips.push(`${packet[offset]!}.${packet[offset + 1]!}.${packet[offset + 2]!}.${packet[offset + 3]!}`)
    }
    offset += rdlength
  }
  return ips
}
