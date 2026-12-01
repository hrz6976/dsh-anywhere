import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

export function configureWispOptions(): void
export function isAllowedWispOrigin(req: IncomingMessage, url: URL): boolean
export function handleWispUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  opts?: { pathPrefix?: string; skipOriginCheck?: boolean },
): boolean
