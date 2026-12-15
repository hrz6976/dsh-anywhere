import ts from 'typescript'
import { blankSourceFile } from 'ts-blank-space'

/**
 * WebKit can leave a terminated Worker spinning in Wasm until it calls out to
 * the host (bugs.webkit.org/289686). A sparse WASI clock read lets QuickJS
 * observe termination even in a tight synchronous PTC loop.
 */
export function stripTypeScriptTypes(source: string): string {
  const file = ts.createSourceFile('program.ts', source, ts.ScriptTarget.ESNext, true)
  const js = blankSourceFile(file, () => {
    throw new SyntaxError('Only erasable TypeScript syntax is supported in PTC')
  })
  const edits: { at: number; text: string }[] = []
  let counter = '__dshTick'
  while (source.includes(counter)) counter += '_'
  function visit(node: ts.Node): void {
    if (!ts.isIterationStatement(node, false)) return ts.forEachChild(node, visit)
    // Keep the counter out of the retained REPL bindings and keep labels
    // directly on their loop so labelled continue statements still work.
    let outer: ts.Node = node
    while (ts.isLabeledStatement(outer.parent)) outer = outer.parent
    edits.push({ at: outer.getStart(file), text: '{let ' + counter + '=0;' })
    edits.push({ at: node.statement.getStart(file), text: '{if(!(++' + counter + '&16383))globalThis.Date.now();' })
    ts.forEachChild(node, visit)
    edits.push({ at: node.statement.end, text: '}' }, { at: outer.end, text: '}' })
  }
  visit(file)
  if (!edits.length) return js
  let result = '', offset = 0
  for (const { at, text } of edits.sort((a, b) => a.at - b.at)) {
    result += js.slice(offset, at) + text
    offset = at
  }
  return result + js.slice(offset)
}
