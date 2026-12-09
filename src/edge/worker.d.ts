export const CALLBACK_PAGE: string
declare const worker: {
  fetch(request: Request, env: Record<string, unknown>): Promise<Response>
}
export default worker
