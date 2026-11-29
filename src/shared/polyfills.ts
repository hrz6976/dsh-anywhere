/**
 * Language-level polyfills for engines that lag behind the upstream build target.
 *
 * Upstream packages are compiled with `using` / `await using` lowered to helpers that
 * throw `TypeError: Symbol.dispose is not defined.` when the engine lacks explicit
 * resource management (Safari ≤ 26, iOS ≤ 26, older Chromium/Firefox). That broke
 * session creation in the API session controller. The page and the host Worker both
 * import this module first, so every upstream module evaluates against the same
 * well-known symbols.
 *
 * Only features that the packed image actually calls are covered here; each shim is
 * installed only when the engine lacks it.
 */

type MutableSymbolCtor = SymbolConstructor & { dispose?: symbol; asyncDispose?: symbol }

function defineHidden(target: object, key: PropertyKey, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: false })
}

const symbolCtor = Symbol as MutableSymbolCtor
if (typeof symbolCtor.dispose !== 'symbol') defineHidden(Symbol, 'dispose', Symbol.for('Symbol.dispose'))
if (typeof symbolCtor.asyncDispose !== 'symbol') defineHidden(Symbol, 'asyncDispose', Symbol.for('Symbol.asyncDispose'))

const scope = globalThis as Record<string, unknown>

if (typeof scope.SuppressedError !== 'function') {
  class SuppressedErrorShim extends Error {
    readonly error: unknown
    readonly suppressed: unknown
    constructor(error: unknown, suppressed: unknown, message?: string) {
      super(message ?? 'An error was suppressed during disposal.')
      this.name = 'SuppressedError'
      this.error = error
      this.suppressed = suppressed
    }
  }
  defineHidden(globalThis, 'SuppressedError', SuppressedErrorShim)
}

// iOS / Safari < 17.4
const promiseCtor = Promise as unknown as Record<string, unknown>
if (typeof promiseCtor.withResolvers !== 'function') {
  defineHidden(Promise, 'withResolvers', function withResolvers<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  })
}

// Safari < 16.4
const arrayCtor = Array as unknown as Record<string, unknown>
if (typeof arrayCtor.fromAsync !== 'function') {
  defineHidden(Array, 'fromAsync', async function fromAsync<T, U>(
    source: AsyncIterable<T> | Iterable<T | PromiseLike<T>> | ArrayLike<T | PromiseLike<T>>,
    map?: (value: T, index: number) => U,
  ): Promise<(T | U)[]> {
    const out: (T | U)[] = []
    let i = 0
    const iterable = (Symbol.asyncIterator in Object(source) || Symbol.iterator in Object(source))
      ? source as AsyncIterable<T>
      : Array.from(source as ArrayLike<T>)
    for await (const value of iterable as AsyncIterable<T>) {
      out.push(map === undefined ? value : await map(value, i))
      i += 1
    }
    return out
  })
}

export {}
