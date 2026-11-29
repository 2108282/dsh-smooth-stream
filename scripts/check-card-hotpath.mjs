#!/usr/bin/env node
/**
 * Count card-adapter operations in 09bed86 and the current worktree.
 *
 * Run from the repository root:
 *   node scripts/check-card-hotpath.mjs
 *   node scripts/check-card-hotpath.mjs --output /absolute/path/result.json
 *
 * This is a bounded jsdom operation-count comparison, not a timing benchmark.
 * Source is transpiled in memory; createBridge is exported only in that copy.
 * No browser, rAF clock, build, dependency install, or source mutation is used.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import vm from 'node:vm'

const KIND = 'smooth-stream-card-hotpath-operation-counts'
const BASELINE = '09bed86'
const repo = fs.realpathSync(process.cwd())
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trimEnd()
assert.equal(fs.realpathSync(git('rev-parse', '--show-toplevel')), repo,
  'Run this script from the smooth-stream repository root.')
const baselineCommit = git('rev-parse', `${BASELINE}^{commit}`)
const repoHead = git('rev-parse', 'HEAD')
const args = process.argv.slice(2)
assert(args.length === 0 || (args.length === 2 && args[0] === '--output'),
  'Usage: node scripts/check-card-hotpath.mjs [--output PATH]')
const output = path.resolve(repo, args[1] ?? '../artifacts/hotpath-comparison-20261129.json')
assert(fs.statSync(path.dirname(output)).isDirectory(), 'The output directory must already exist.')
if (fs.existsSync(output)) {
  const previous = JSON.parse(fs.readFileSync(output, 'utf8'))
  assert.equal(previous.kind, KIND, 'Refusing to replace a file not produced by this script.')
  assert.equal(previous.schemaVersion, 1, 'Refusing to replace an unknown report schema.')
}

const require = createRequire(path.join(repo, 'package.json'))
const ts = require('typescript')
const { JSDOM } = require('jsdom')
const sourceFiles = [
  'src/settings.ts',
  'src/client/sessionPlayback.ts',
  'src/client/usePlaybackDomText.ts',
]
const sha256 = text => createHash('sha256').update(text).digest('hex')
const sources = {
  baseline: new Map(sourceFiles.map(file => [file,
    execFileSync('git', ['show', `${baselineCommit}:${file}`], { cwd: repo, encoding: 'utf8' })])),
  worktree: new Map(sourceFiles.map(file => [file, fs.readFileSync(path.join(repo, file), 'utf8')])),
}
const sourceHashes = version => Object.fromEntries(
  [...sources[version]].map(([file, text]) => [file, sha256(text)]),
)

function loadVersion(version) {
  const cache = new Map()
  const load = file => {
    assert(sources[version].has(file), `Unexpected local runtime import: ${file}`)
    if (cache.has(file)) return cache.get(file).exports
    let source = sources[version].get(file)
    if (file.endsWith('/usePlaybackDomText.ts')) {
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true)
      const bridges = ast.statements.filter(statement =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === 'createBridge')
      assert.equal(bridges.length, 1, `${version}: expected exactly one createBridge function`)
      source += '\nexport { createBridge }\n'
    }
    const compiled = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      reportDiagnostics: true,
    })
    const errors = (compiled.diagnostics ?? []).filter(item => item.category === ts.DiagnosticCategory.Error)
    assert.equal(errors.length, 0, ts.formatDiagnosticsWithColorAndContext(errors, {
      getCurrentDirectory: () => repo,
      getCanonicalFileName: name => name,
      getNewLine: () => '\n',
    }))
    const module = { exports: {} }
    cache.set(file, module)
    const localRequire = specifier => {
      if (!specifier.startsWith('.')) return require(specifier)
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier))
      return load(resolved)
    }
    const execute = vm.runInThisContext(
      `(function(require,module,exports){${compiled.outputText}\n})`,
      { filename: `${version}:${file}` },
    )
    execute(localRequire, module, module.exports)
    return module.exports
  }
  const { SessionPlayback } = load('src/client/sessionPlayback.ts')
  const { createBridge } = load('src/client/usePlaybackDomText.ts')
  assert.equal(typeof SessionPlayback, 'function')
  assert.equal(typeof createBridge, 'function')
  return { SessionPlayback, createBridge }
}

const versions = {
  baseline: loadVersion('baseline'),
  worktree: loadVersion('worktree'),
}
const cases = [
  ...[40, 80, 160].map(n => ({ name: `tail-spans-${n}`, input: 'tail-spans', n, history: 0, batch: false })),
  { name: 'tail-spans-80-history-1000', input: 'tail-spans', n: 80, history: 1000, batch: false },
  { name: 'tail-spans-80-single-batch', input: 'tail-spans', n: 80, history: 0, batch: true },
  ...[40, 80, 160].map(n => ({ name: `text-growth-${n}`, input: 'text-growth', n, history: 0, batch: false })),
]
const emptyCounts = () => ({
  rootChildNodeIterationVisits: 0,
  compareDocumentPositionCalls: 0,
  sessionRebuildOrderCalls: 0,
  sessionRebuildOrderActiveItems: 0,
  orderedIndicesSetCalls: 0,
  fullSourceUnicodeDecodeCalls: 0,
  fullSourceUnicodeDecodeInputUnits: 0,
})
const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

async function measure(version, scenario) {
  const { SessionPlayback, createBridge } = versions[version]
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const globals = ['window', 'document', 'Node', 'Text', 'Element', 'HTMLElement', 'MutationObserver']
  const savedGlobals = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const root = dom.window.document.createElement('div')
  dom.window.document.body.append(root)
  const rootChildren = root.childNodes
  const nodeListPrototype = dom.window.NodeList.prototype
  const nodePrototype = dom.window.Node.prototype
  const nativeNodeListIterator = nodeListPrototype[Symbol.iterator]
  const nativeDocumentPosition = nodePrototype.compareDocumentPosition
  const nativeStringIterator = String.prototype[Symbol.iterator]
  let counts = emptyCounts()
  let counting = false
  let expectedFullSource
  let bridge
  let playback
  try {
    for (const key of globals) Object.defineProperty(globalThis, key, {
      configurable: true, writable: true, value: dom.window[key],
    })
    nodeListPrototype[Symbol.iterator] = function* () {
      for (const node of Reflect.apply(nativeNodeListIterator, this, [])) {
        if (counting && this === rootChildren) counts.rootChildNodeIterationVisits++
        yield node
      }
    }
    nodePrototype.compareDocumentPosition = function (...args) {
      if (counting) counts.compareDocumentPositionCalls++
      return Reflect.apply(nativeDocumentPosition, this, args)
    }
    String.prototype[Symbol.iterator] = function (...args) {
      const text = String(this)
      // Count complete *new source* inputs only. Engine suffixes and the
      // baseline are excluded, even when they happen to share this prefix.
      if (counting && text.startsWith('source:') && text === expectedFullSource) {
        counts.fullSourceUnicodeDecodeCalls++
        counts.fullSourceUnicodeDecodeInputUnits += text.length
      }
      return Reflect.apply(nativeStringIterator, this, args)
    }
    playback = new SessionPlayback({ requestFrame: () => 1, cancelFrame: () => {}, now: () => 0 })
    assert(playback.active instanceof Map, `${version}: active source map unavailable`)
    assert(playback.orderedIndices instanceof Map, `${version}: ordered index map unavailable`)
    assert.equal(typeof playback.rebuildOrder, 'function', `${version}: rebuildOrder unavailable`)
    const originalRebuild = playback.rebuildOrder
    playback.rebuildOrder = function (...args) {
      if (counting) {
        counts.sessionRebuildOrderCalls++
        counts.sessionRebuildOrderActiveItems += this.active.size
      }
      return Reflect.apply(originalRebuild, this, args)
    }
    const originalIndexSet = playback.orderedIndices.set
    playback.orderedIndices.set = function (...args) {
      if (counting) counts.orderedIndicesSetCalls++
      return Reflect.apply(originalIndexSet, this, args)
    }
    if (scenario.history > 0) playback.upsert('history',
      Array.from({ length: scenario.history }, (_, i) => ({
        id: `history-${i}`, order: [-1, i], text: 'history', sealed: true,
      })), false)
    let growingText
    if (scenario.input === 'text-growth') {
      growingText = dom.window.document.createTextNode('')
      root.append(growingText)
    }
    const options = {
      playback, owner: 'card', order: [1], animate: true, enabled: true, revealInitial: false,
    }
    bridge = createBridge(root, playback, 'card', () => options)
    bridge.scan()
    await flushMicrotasks()
    counts = emptyCounts()
    counting = true
    for (let i = 1; i <= scenario.n; i++) {
      if (scenario.input === 'tail-spans') {
        const span = dom.window.document.createElement('span')
        span.textContent = 'x'
        root.append(span)
      } else {
        expectedFullSource = `source:${'x'.repeat(i)}`
        growingText.data = expectedFullSource
      }
      if (!scenario.batch) {
        bridge.refresh()
        await flushMicrotasks()
      }
    }
    if (scenario.batch) {
      bridge.refresh()
      await flushMicrotasks()
    }
    counting = false
    assert.equal(playback.active.size, scenario.history + (scenario.input === 'tail-spans' ? scenario.n : 1),
      `${version}/${scenario.name}: wrong active source count`)
    if (scenario.input === 'tail-spans') assert.equal(root.childNodes.length, scenario.n)
    else assert([...playback.active.values()].some(segment => segment.text === expectedFullSource),
      `${version}/${scenario.name}: full source was not preserved`)
    return { ...counts }
  } finally {
    counting = false
    try {
      bridge?.dispose()
      playback?.dispose()
      root.remove()
      await flushMicrotasks()
    } finally {
      String.prototype[Symbol.iterator] = nativeStringIterator
      nodeListPrototype[Symbol.iterator] = nativeNodeListIterator
      nodePrototype.compareDocumentPosition = nativeDocumentPosition
      dom.window.close()
      for (const [key, descriptor] of savedGlobals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
    }
  }
}

const results = []
for (const scenario of cases) results.push({
  ...scenario,
  baseline: await measure('baseline', scenario),
  worktree: await measure('worktree', scenario),
})
// Refuse to label a moving worktree as one coherent comparison.
for (const [file, source] of sources.worktree) assert.equal(
  fs.readFileSync(path.join(repo, file), 'utf8'), source, `Source changed during comparison: ${file}`,
)
const report = {
  kind: KIND,
  schemaVersion: 1,
  repository: repo,
  baselineCommit,
  worktreeHead: repoHead,
  dependencies: {
    node: process.version,
    typescript: ts.version,
    jsdom: require('jsdom/package.json').version,
    react: require('react/package.json').version,
  },
  sourceSha256: { baseline: sourceHashes('baseline'), worktree: sourceHashes('worktree') },
  method: {
    countOnly: true,
    animationClock: 'No rAF callbacks are run; requestFrame returns a fixed handle, now returns zero.',
    excluded: 'Initial scan, history setup, teardown, wall-clock duration, frame rate, and browser layout.',
    microtaskFlushesPerCommit: 8,
    rootChildNodeIterationVisits: 'Successful NodeList iterator yields, only when this === root.childNodes.',
    sessionRebuildOrderActiveItems: 'Sum of active.size at entry to rebuildOrder, not comparator count.',
    orderedIndicesSetCalls: 'set calls on the exact playback.orderedIndices map, including incremental inserts.',
    fullSourceUnicodeDecodeInputUnits: 'String.iterator input length only for the exact current source: + x.repeat(i) string. ASCII inputs make UTF-16 units equal code points. Engine suffixes and prior baselines are excluded.',
    sourceLoading: 'git show of the fixed baseline commit vs current files; TypeScript transpileModule in memory; createBridge export added only to the in-memory module.',
  },
  cases: results,
}
fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), report, 'Report read-back mismatch')
console.table(results.map(result => ({
  case: result.name,
  'root old/new': `${result.baseline.rootChildNodeIterationVisits}/${result.worktree.rootChildNodeIterationVisits}`,
  'DOM compare old/new': `${result.baseline.compareDocumentPositionCalls}/${result.worktree.compareDocumentPositionCalls}`,
  'rebuild calls old/new': `${result.baseline.sessionRebuildOrderCalls}/${result.worktree.sessionRebuildOrderCalls}`,
  'rebuild items old/new': `${result.baseline.sessionRebuildOrderActiveItems}/${result.worktree.sessionRebuildOrderActiveItems}`,
  'index sets old/new': `${result.baseline.orderedIndicesSetCalls}/${result.worktree.orderedIndicesSetCalls}`,
  'Unicode units old/new': `${result.baseline.fullSourceUnicodeDecodeInputUnits}/${result.worktree.fullSourceUnicodeDecodeInputUnits}`,
})))
console.log(`Saved operation counts: ${output}`)
