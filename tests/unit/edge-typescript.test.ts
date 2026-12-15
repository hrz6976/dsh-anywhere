import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { stripTypeScriptTypes } from '../../src/worker/modules/edge/typescript.ts'

it('erases types and checks the clock periodically without exposing the counter', () => {
  const now = vi.fn(() => 0)
  const context = { Date: { now } }
  const code = stripTypeScriptTypes(`
    const __dshTick: number = 3
    let n: number = 0
    for (; n < 32768; n++);
    [n, __dshTick, typeof __dshTick_]
  `)
  expect(runInNewContext(code, context)).toEqual([32768, 3, 'undefined'])
  expect(now).toHaveBeenCalledTimes(2)
})

it('preserves nested labels, single statements, do/while and for-of loops', () => {
  const code = stripTypeScriptTypes(`
    const values: number[] = []
    outer: for (let n = 0; n < 4; n++)
      for (const m of [1, 2]) {
        if (n === 2) continue outer
        if (m === 2) break
        values.push(n)
      }
    let k = 0
    if (true) do k++; while (k < 2); else k = 10
    while (k-- > 0) values.push(k)
    values
  `)
  expect(runInNewContext(code)).toEqual([0, 1, 3, 1, 0])
})

it('leaves strings and comments alone and rejects non-erasable types', () => {
  const code = '// while (true) {}\nconst s = "for (;;) {}"'
  expect(stripTypeScriptTypes(code)).toBe(code)
  expect(() => stripTypeScriptTypes('enum X { Y }')).toThrow(/erasable/)
})
