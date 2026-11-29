/**
 * Standard TC39 language polyfills via `core-js`, imported first in both the page and the host
 * Worker so pre-built upstream bundles evaluate against the same well-known symbols on every engine
 * (Safari <= 26 / iOS <= 26 lack `Symbol.dispose` / `Symbol.asyncDispose` / `SuppressedError`).
 */
import 'core-js/actual/symbol/dispose'
import 'core-js/actual/symbol/async-dispose'
import 'core-js/actual/suppressed-error'
import 'core-js/actual/promise/with-resolvers'
import 'core-js/actual/array/from-async'

export {}
