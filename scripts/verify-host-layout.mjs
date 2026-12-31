/** Offline browser regression: built Smooth client + published ChatNodeSeat and CSS.
 * The host services and row contents are fixtures. No profile or server is opened. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const require = createRequire(import.meta.url)
const chatPackage = '@deepseek-ai/dsh-client-ui-chat/package.json'
const installed = process.env.DSH_INSTALL_DIR
if (!installed) throw new Error('Set DSH_INSTALL_DIR to the DSH CLI package directory to test the target host')
const hosts = new Set([createRequire(resolve(installed, 'package.json')).resolve(chatPackage), require.resolve(chatPackage)])
const bundle = await readFile(process.env.SMOOTH_CLIENT ?? 'lib/client.js', 'utf8')

async function harness(dir) {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import * as react from 'react'
        import * as jsx from 'react/jsx-runtime'
        import * as dom from 'react-dom'
        import { createRoot } from 'react-dom/client'
        import { ChatNodeSeat } from 'host-seat'
        const deps = { react, 'react/jsx-runtime': jsx, 'react-dom': dom, '@deepseek-ai/dsh-client-ui-primitives': {} }
        window.__ModuleLoader__ = { load({ factory }) {
          window.smooth = factory(name => {
            if (!(name in deps)) throw new Error('Unexpected client import: ' + name)
            return deps[name]
          })
        } }
        window.host = { react, dom, createRoot, ChatNodeSeat }
      `,
    },
    write: false, bundle: true, platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: {
      'host-seat': join(dir, 'ChatNodeSeat.tsx'),
      react: dirname(require.resolve('react/package.json')),
      '@deepseek-ai/dsh-client-store': require.resolve('@deepseek-ai/dsh-client-store'),
    },
    plugins: [{ name: 'seat-only', setup(builder) {
      // No fallback JSON card or settings UI is rendered by this fixture.
      builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/ }, () => ({ path: 'primitive', namespace: 'test' }))
      builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export const JsonBlock = () => null' }))
      builder.onLoad({ filter: /ChatView\.module\.css$/ }, () => ({ contents: 'export default { flowItem: "flowItem" }' }))
    } }],
  })
  return result.outputFiles[0].text
}

async function measure(legacy) {
  const { react, dom, createRoot, ChatNodeSeat } = window.host
  const h = react.createElement
  const unmount = []
  // Mirror the retained assistant shell with the class from this exact bundle.
  // A plain empty slot would miss the adjacent-row reset used during playback.
  const sheet = document.querySelector('style[data-plugin-css="dsh-smooth-stream/SessionPlaybackAssistant.module.css"]').sheet
  const anchor = Array.from(sheet.cssRules, rule => rule.selectorText?.match(/^\.([\w-]+_projectionAnchor)\s*\+/)?.[1]).find(Boolean)
  if (!anchor) throw new Error('Missing Smooth projection anchor in the loaded client')
  const cards = ['command', 'context', 'model-retry']
  const row = (key, kind, content, data = {}, part) => h(ChatNodeSeat, {
    key, nodeKey: key, groupPart: part, t: name => name, useChatNodeBottom: () => true,
    useChatNode: () => ({ key, kind, data, location: { kind: 'turn', turn: { status: 'open', turn: 1 } } }),
    useChatNodeProcess: () => undefined, usePresentation: select => select({}), useStore: select => select({}),
    useGroupAction: () => react.useRef(null), renderSlot: name => h('div', { 'data-slot': name }, content),
  })
  function Flow({ activeBatch, response }) {
    const assistant = response == null ? null : h(react.Fragment, null,
      h('template', { className: anchor, 'data-session-playback-anchor': '' }),
      h('div', null, h('div', null, h('div', null, response))))
    return [row('user', 'user', 'Question'), row('process', 'turn-process', null),
      row('response', 'assistant-step', assistant, { blocks: [] }, 'response'),
      row('steer', 'steering', h('div', { 'data-chat-steering-batch': legacy && activeBatch ? 'start' : undefined }, 'Next'), { batchStart: activeBatch }),
      h('div', { key: 'bare', 'data-chat-flow-key': 'bare', className: 'flowItem' }),
      ...cards.flatMap(kind => [row(kind, kind, response), row(`after-${kind}`, 'user', 'Next input')]),
      h('div', { key: 'tools', className: 'content', 'data-step-process-content': '', 'data-chat-flow': '' },
        row('start', 'tool-call', 'First'), ...Array.from({ length: 50 }, (_, i) => row('tool' + i, 'tool-call', null)),
        row('end', 'tool-call', 'Last')),
      !legacy && response != null && row('before-admitting', 'assistant-step', assistant, { blocks: [] }, 'response'),
      !legacy && h('div', { key: 'admitting', 'data-inbox-admitting': '',
        'data-chat-steering-batch': activeBatch ? 'start' : undefined }, 'Admitted input')]
  }
  const flow = { component: Flow, options: {} }
  const entries = name => name === 'conversation.chat.flow' ? [flow] : []
  const slots = { entries, getVersion: () => 1, subscribe: () => () => {}, inject: (_, cb) => unmount.push(cb()) }
  window.smooth.apply({ slots, inject() {}, get() {}, effect: cb => unmount.push(cb()) })
  const root = createRoot(document.querySelector('#flow'))
  const paint = async (activeBatch, response = null) => {
    dom.flushSync(() => root.render(h(flow.component, { sessionId: 'layout', entries: [], activeBatch, response,
      useChat: select => select({ nodes: new Map() }) })))
    await new Promise(requestAnimationFrame)
  }
  const seat = id => document.querySelector(`[data-chat-node-key="${id}"]`)
  const gap = el => parseFloat(getComputedStyle(el).marginTop)
  const admittingGap = () => legacy ? null : gap(document.querySelector('[data-inbox-admitting]'))
  const afterCards = () => cards.map(kind => gap(seat(`after-${kind}`)))
  await paint(true)
  const steer = seat('steer')
  const result = {
    native: steer.getAttribute('data-chat-steering-batch'), marked: steer.hasAttribute('data-smooth-steering'),
    nativeEmpty: seat('process').hasAttribute('data-chat-empty'),
    spacing: gap(steer), process: gap(seat('process')), response: gap(seat('response')),
    emptyResponseHeight: seat('response').getBoundingClientRect().height, admittedBatch: admittingGap(),
    bare: gap(document.querySelector('[data-chat-flow-key="bare"]')),
    first: gap(seat('user')), afterEmpty: afterCards(),
    tools: seat('end').getBoundingClientRect().top - seat('start').getBoundingClientRect().bottom,
  }
  await paint(true, '')
  result.retained = seat('response').getAttribute('data-smooth-empty')
  result.admittedRetainedBatch = admittingGap()
  result.retainedGap = steer.getBoundingClientRect().top - seat('user').getBoundingClientRect().bottom
  await paint(false, '')
  result.retainedRegular = gap(steer)
  result.admittedRetained = admittingGap()
  await paint(false, 'Reply')
  result.admittedVisible = admittingGap()
  result.visible = gap(steer)
  result.afterVisible = afterCards()
  await paint(false)
  result.admittedRegular = admittingGap()
  result.regular = gap(steer)
  await paint(true)
  result.restored = gap(steer)
  const older = document.createElement('div')
  older.className = 'older'
  document.querySelector('#flow').before(older)
  result.afterHistory = gap(seat('user'))
  document.querySelector('.column').style.setProperty('--dsh-content-font-delta', '3px')
  result.scaled = gap(steer)
  result.same = seat('steer') === steer
  root.unmount()
  for (const stop of unmount.reverse()) stop?.()
  result.cleaned = !document.querySelector('[data-smooth-layout]') && flow.component === Flow
  return result
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true, args: ['--disable-gpu'] })
try {
  for (const manifest of hosts) {
    const version = require(manifest).version
    const dir = join(dirname(manifest), 'src/client/chat')
    const css = (await Promise.all(['ChatView', 'ChatGroupSeat'].map(name => readFile(join(dir, `${name}.module.css`), 'utf8'))))
      .join('\n').replaceAll(/:global\(([^)]+)\)/g, '$1')
    const legacy = !css.includes('[data-chat-empty]')
    const admittingResponseGap = legacy ? null : css.includes('[data-inbox-admitting]') ? 12 : 4
    const boot = await harness(dir)
    for (const width of [375, 1024]) {
      const page = await browser.newPage({ offline: true, viewport: { width, height: 740 }, reducedMotion: 'reduce' })
      const errors = []
      page.on('pageerror', error => { errors.push(error.message); console.error(error.stack) })
      await page.setContent('<div class="column" data-chat-flow><div data-slot="conversation.chat.flow" id="flow" style="display:contents"></div></div>')
      await page.addStyleTag({ content: css })
      await page.addScriptTag({ content: boot })
      await page.addScriptTag({ content: bundle })
      const result = await page.evaluate(measure, legacy)
      console.log(`Chromium ${browser.version()} | Chat ${version} | ${width}px`, result)
      assert.deepEqual(errors, [])
      assert.deepEqual(result, { native: legacy ? null : 'start', marked: true, nativeEmpty: !legacy,
        spacing: 44, process: 0, response: 0, bare: 0, first: 0, afterEmpty: [4, 4, 4], tools: 4,
        emptyResponseHeight: 0, admittedBatch: legacy ? null : 44, admittedRegular: legacy ? null : 4,
        admittedRetainedBatch: legacy ? null : 44, admittedRetained: legacy ? null : 4, admittedVisible: admittingResponseGap,
        retained: 'assistant', retainedGap: 44, retainedRegular: 4, visible: 12, afterVisible: [12, 12, 12],
        regular: 4, restored: 44, afterHistory: 4, scaled: 47, same: true, cleaned: true })
      await page.close()
    }
  }
} finally { await browser.close() }
