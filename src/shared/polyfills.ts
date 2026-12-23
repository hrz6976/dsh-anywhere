/**
 * Imported first in both the page and the host Worker so upstream bundles see the same APIs
 * (Safari <= 26 / iOS <= 26 lack `Symbol.dispose` / `Symbol.asyncDispose` / `SuppressedError`).
 */
import 'core-js/actual/symbol/dispose'
import 'core-js/actual/symbol/async-dispose'
import 'core-js/actual/suppressed-error'
import 'core-js/actual/promise/with-resolvers'
import 'core-js/actual/array/from-async'
import 'core-js/modules/web.url.can-parse.js'
// The model client consumes streaming responses with `for await` over native ReadableStreams.
import '@sec-ant/readable-stream/polyfill/asyncIterator'

export {}
