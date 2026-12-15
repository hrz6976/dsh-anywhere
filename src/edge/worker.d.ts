export const CALLBACK_PAGE: string
export const ISOLATION_HEADERS: Readonly<Record<string, string>>
export function handleRelay(request: Request, url?: URL, prefix?: string): Promise<Response>
export class WispContainer {
  constructor(ctx: unknown, env: Record<string, unknown>)
  fetch(request: Request): Promise<Response>
}
declare const worker: {
  fetch(request: Request, env: Record<string, unknown>): Promise<Response>
}
export default worker
