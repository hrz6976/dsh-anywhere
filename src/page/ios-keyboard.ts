/**
 * iOS WebKit scrolls the document to keep the caret above the soft keyboard and can leave it
 * scrolled after the keyboard closes, exposing an empty band under the full-height app. The shell
 * never scrolls the document itself, so snap back once the visual viewport regains full height.
 */
export function resetScrollAfterKeyboard(): void {
  const viewport = window.visualViewport
  if (!viewport) return
  viewport.addEventListener('resize', () => {
    if (viewport.height < window.innerHeight - 1) return
    if (window.scrollY !== 0 || viewport.offsetTop !== 0) window.scrollTo(0, 0)
  })
}
