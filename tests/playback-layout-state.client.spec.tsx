import { afterEach, describe, expect, it, vi } from 'vitest'
import { observePlaybackLayout } from '../src/client/playbackLayoutState.ts'

const classes = { projectionAnchor: 'projection-anchor', atomicHost: 'atomic-host' }
const disposers: (() => void)[] = []

function start(html: string) {
  const flow = document.createElement('div')
  flow.innerHTML = html
  document.body.append(flow)
  const dispose = observePlaybackLayout(flow, classes)
  disposers.push(dispose)
  return { flow, dispose }
}

function assistant(body = '<div></div>', anchorClass = classes.projectionAnchor) {
  return `<article><div data-slot="conversation.chat.node"><i class="${anchorClass}"></i><div><div>${body}</div></div></div></article>`
}

function atomic(content = '', hostClass = classes.atomicHost) {
  return `<article><div data-slot="conversation.chat.node"><div class="${hostClass}">${content}</div></div></article>`
}

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('observePlaybackLayout', () => {
  it('marks direct elements, native empty slots and steering without changing native content', () => {
    const { flow } = start('<article></article><article> </article><article><div data-slot="conversation.chat.node"><!-- comment --></div></article>'
      + '<article><div data-slot="conversation.chat.node"><div data-chat-steering-batch></div></div></article>'
      + '<article><section><div data-slot="conversation.chat.node"></div></section></article>')
    expect(flow.hasAttribute('data-smooth-layout')).toBe(true)
    expect(Array.from(flow.children, child => child.getAttribute('data-smooth-layout-item')))
      .toEqual(['empty', 'content', 'empty', 'content', 'content'])
    expect(flow.children[0]!.hasAttribute('data-smooth-empty')).toBe(false)
    expect(flow.children[3]!.hasAttribute('data-smooth-steering')).toBe(true)
    expect(flow.children[4]!.hasAttribute('data-smooth-steering')).toBe(false)
    expect(flow.children[1]!.textContent).toBe(' ')
    expect(flow.querySelector('[hidden],[style]')).toBeNull()
  })

  it('recognizes only exact retained assistant and atomic shapes, preserving old body-text semantics', () => {
    const { flow } = start(assistant('ignored body text<div><!-- ignored --></div><div></div>')
      + assistant('') + atomic('<!-- ignored -->')
      + assistant('<div> </div>') + assistant('<span></span>')
      + assistant('<div><img></div>') + assistant('<div><svg></svg></div>')
      + assistant('<div><pre></pre></div>') + assistant('<div><button></button></div>')
      + assistant('<div><details></details></div>') + assistant('<div><span data-stopped></span></div>')
      + atomic('<span></span>') + atomic(' '))
    expect(Array.from(flow.children, child => child.getAttribute('data-smooth-empty')))
      .toEqual(['assistant', 'assistant', 'atomic', ...Array(10).fill(null)])
    expect(flow.querySelectorAll('[data-smooth-layout-item="empty"]')).toHaveLength(3)
    for (const child of Array.from(flow.children).slice(0, 3)) {
      expect(child.firstElementChild!.getAttribute('data-smooth-empty')).toBe(child.getAttribute('data-smooth-empty'))
    }
  })

  it('fails open for nonadjacent anchors, extra root/body elements and non-div wrappers', () => {
    const { flow } = start(
      '<article><div data-slot="conversation.chat.node"><i class="projection-anchor"></i><span></span><div><div></div></div></div></article>'
      + '<article><div data-slot="conversation.chat.node"><i class="projection-anchor"></i><div><div></div><div></div></div></div></article>'
      + '<article><div data-slot="conversation.chat.node"><i class="projection-anchor"></i><section><div></div></section></div></article>'
      + '<article><div data-slot="conversation.chat.node"><i class="projection-anchor"></i><div><section></section></div></div></article>'
      + '<article><div data-slot="conversation.chat.node"><div class="atomic-host"></div><span></span></div></article>')
    expect(flow.querySelectorAll('[data-smooth-layout-item="empty"]')).toHaveLength(0)
    expect(flow.querySelectorAll('[data-smooth-empty]')).toHaveLength(0)
  })

  it('tracks native Text empty-string transitions and ignores nonempty-to-nonempty changes', async () => {
    const { flow } = start('<article></article>' + atomic() + assistant('<div></div>'))
    const seat = flow.children[0]!
    const host = flow.children[1]!.firstElementChild!.firstElementChild!
    const block = flow.children[2]!.firstElementChild!.lastElementChild!.firstElementChild!.firstElementChild!
    const texts = [seat, host, block].map(element => {
      const text = document.createTextNode('')
      element.append(text)
      return text
    })
    await flush()
    texts.forEach(text => { text.data = 'x' })
    await flush()
    expect(Array.from(flow.children, child => child.getAttribute('data-smooth-layout-item')))
      .toEqual(['content', 'content', 'content'])
    const write = vi.spyOn(Element.prototype, 'setAttribute')
    const remove = vi.spyOn(Element.prototype, 'removeAttribute')
    texts.forEach(text => { text.data = 'another token' })
    await flush()
    expect(write).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    texts.forEach(text => { text.data = '' })
    await flush()
    expect(Array.from(flow.children, child => child.getAttribute('data-smooth-layout-item')))
      .toEqual(['empty', 'empty', 'empty'])
    texts[1]!.data = ' '
    await flush()
    expect(flow.children[1]!.getAttribute('data-smooth-layout-item')).toBe('content')
  })

  it('watches shallow class-only anchor/host lifecycles without depending on unrelated classes', async () => {
    const { flow } = start(assistant('<div></div>', 'other') + atomic('', 'other'))
    const anchor = flow.children[0]!.firstElementChild!.firstElementChild!
    const host = flow.children[1]!.firstElementChild!.firstElementChild!
    anchor.classList.add(classes.projectionAnchor)
    host.classList.add(classes.atomicHost)
    await flush()
    expect(flow.children[0]!.getAttribute('data-smooth-empty')).toBe('assistant')
    expect(flow.children[1]!.getAttribute('data-smooth-empty')).toBe('atomic')
    const write = vi.spyOn(Element.prototype, 'setAttribute')
    const remove = vi.spyOn(Element.prototype, 'removeAttribute')
    anchor.classList.add('another')
    host.classList.add('another')
    await flush()
    expect(write).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    anchor.classList.remove(classes.projectionAnchor)
    host.classList.remove(classes.atomicHost)
    await flush()
    expect(flow.children[0]!.hasAttribute('data-smooth-empty')).toBe(false)
    expect(flow.children[1]!.hasAttribute('data-smooth-empty')).toBe(false)
    host.classList.add(classes.atomicHost)
    await flush()
    expect(flow.children[1]!.getAttribute('data-smooth-empty')).toBe('atomic')
  })

  it('discovers groups on added subtrees and cleans removed or reparented seats', async () => {
    const { flow } = start('<article><section></section></article>')
    const container = flow.querySelector('section')!
    const wrapper = document.createElement('div')
    wrapper.innerHTML = '<div data-step-process-content data-chat-flow><div data-chat-flow-key="a"></div><div>unkeyed</div></div>'
    container.append(wrapper)
    await flush()
    const group = wrapper.firstElementChild!
    const seat = group.firstElementChild!
    expect(group.hasAttribute('data-smooth-layout-group')).toBe(true)
    expect(seat.getAttribute('data-smooth-layout-item')).toBe('empty')
    expect(group.lastElementChild!.hasAttribute('data-smooth-layout-item')).toBe(false)
    const next = document.createElement('div')
    next.setAttribute('data-chat-flow-key', 'b')
    group.append(next)
    await flush()
    expect(next.getAttribute('data-smooth-layout-item')).toBe('empty')
    container.append(seat)
    await flush()
    expect(seat.hasAttribute('data-smooth-layout-item')).toBe(false)
    group.append(seat)
    await flush()
    expect(seat.getAttribute('data-smooth-layout-item')).toBe('empty')
    wrapper.remove()
    await flush()
    expect(group.hasAttribute('data-smooth-layout-group')).toBe(false)
    expect(seat.hasAttribute('data-smooth-layout-item')).toBe(false)
    container.append(wrapper)
    await flush()
    expect(group.hasAttribute('data-smooth-layout-group')).toBe(true)
    expect(seat.getAttribute('data-smooth-layout-item')).toBe('empty')
  })

  it('retains moved groups without duplicate writes and updates their removal ancestry', async () => {
    const { flow } = start('<article><section id="old"><div data-step-process-content data-chat-flow>'
      + '<div data-chat-flow-key="a"><div data-step-process-content data-chat-flow><div data-chat-flow-key="b"></div></div></div>'
      + '</div></section><section id="next"></section></article>')
    const old = flow.querySelector('#old')!
    const next = flow.querySelector('#next')!
    const group = old.firstElementChild!
    const inner = group.querySelector('[data-step-process-content]')!
    const write = vi.spyOn(Element.prototype, 'setAttribute')
    const remove = vi.spyOn(Element.prototype, 'removeAttribute')
    next.append(group)
    await flush()
    expect(write).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    old.remove()
    await flush()
    expect(group.hasAttribute('data-smooth-layout-group')).toBe(true)
    expect(inner.hasAttribute('data-smooth-layout-group')).toBe(true)
    next.remove()
    await flush()
    expect(group.querySelector('[data-smooth-layout-item],[data-smooth-layout-group]')).toBeNull()
    expect(group.hasAttribute('data-smooth-layout-group')).toBe(false)
  })

  it('cleans removed slots and tracks steering only at direct slot-child depth', async () => {
    const { flow } = start(atomic())
    const item = flow.firstElementChild!
    const slot = item.firstElementChild!
    const host = slot.firstElementChild!
    const steering = document.createElement('div')
    steering.setAttribute('data-chat-steering-batch', '')
    host.append(steering)
    await flush()
    expect(item.hasAttribute('data-smooth-steering')).toBe(false)
    slot.append(steering)
    await flush()
    expect(item.hasAttribute('data-smooth-steering')).toBe(true)
    slot.remove()
    await flush()
    expect(slot.hasAttribute('data-smooth-empty')).toBe(false)
    expect(item.hasAttribute('data-smooth-steering')).toBe(false)
    expect(item.getAttribute('data-smooth-layout-item')).toBe('empty')
  })

  it('tracks existing shallow slot and steering attribute changes without observing styles', async () => {
    const { flow } = start(atomic())
    const item = flow.firstElementChild!
    const slot = item.firstElementChild!
    const host = slot.firstElementChild!
    host.setAttribute('data-chat-steering-batch', '')
    await flush()
    expect(item.hasAttribute('data-smooth-steering')).toBe(true)
    host.removeAttribute('data-chat-steering-batch')
    await flush()
    expect(item.hasAttribute('data-smooth-steering')).toBe(false)
    slot.setAttribute('data-slot', 'other')
    await flush()
    expect(item.getAttribute('data-smooth-layout-item')).toBe('content')
    expect(slot.hasAttribute('data-smooth-empty')).toBe(false)
    slot.setAttribute('data-slot', 'conversation.chat.node')
    await flush()
    expect(item.getAttribute('data-smooth-empty')).toBe('atomic')
    const reads = vi.spyOn(item, 'children', 'get')
    host.setAttribute('style', 'transform: translateY(1px)')
    await flush()
    expect(reads).not.toHaveBeenCalled()
  })

  it('keeps the steering batch boundary on either side of the alpha.2 seat migration', async () => {
    const { flow, dispose } = start('<article data-chat-flow-kind="steering" data-chat-steering-batch="start">'
      + '<div data-slot="conversation.chat.node"><div><span></span></div></div></article>')
    const seat = flow.firstElementChild!
    const bubble = seat.firstElementChild!.firstElementChild!
    expect(seat.hasAttribute('data-smooth-steering')).toBe(true)
    bubble.setAttribute('data-chat-steering-batch', 'start')
    seat.removeAttribute('data-chat-steering-batch')
    await flush()
    expect(seat.hasAttribute('data-smooth-steering')).toBe(true)
    bubble.removeAttribute('data-chat-steering-batch')
    bubble.firstElementChild!.setAttribute('data-chat-steering-batch', 'start')
    await flush()
    expect(seat.hasAttribute('data-smooth-steering')).toBe(false)
    seat.setAttribute('data-chat-steering-batch', 'start')
    await flush()
    expect(seat.hasAttribute('data-smooth-steering')).toBe(true)
    dispose()
    expect(seat.hasAttribute('data-smooth-steering')).toBe(false)
    expect(seat.getAttribute('data-chat-steering-batch')).toBe('start')
  })

  it('honours native empty seats until the mark is removed, then rechecks their current slot', async () => {
    const { flow, dispose } = start('<article data-chat-flow-kind="turn-process" data-chat-empty="true">'
      + '<div data-slot="conversation.chat.node"><span>not yet admitted</span></div></article>' + atomic())
    const seat = flow.firstElementChild!
    const tool = flow.lastElementChild!
    const slot = tool.firstElementChild!
    expect(seat.getAttribute('data-smooth-layout-item')).toBe('empty')
    expect(slot.getAttribute('data-smooth-empty')).toBe('atomic')
    tool.setAttribute('data-chat-empty', '')
    seat.removeAttribute('data-chat-empty')
    await flush()
    expect(seat.getAttribute('data-smooth-layout-item')).toBe('content')
    expect(slot.hasAttribute('data-smooth-empty')).toBe(false)
    const reads = vi.spyOn(tool, 'children', 'get')
    slot.firstElementChild!.textContent = 'result arrived while empty'
    await flush()
    expect(reads).not.toHaveBeenCalled()
    expect(tool.getAttribute('data-smooth-layout-item')).toBe('empty')
    tool.removeAttribute('data-chat-empty')
    await flush()
    expect(tool.getAttribute('data-smooth-layout-item')).toBe('content')
    slot.firstElementChild!.replaceChildren()
    await flush()
    expect(slot.getAttribute('data-smooth-empty')).toBe('atomic')
    seat.setAttribute('data-chat-empty', 'true')
    await flush()
    dispose()
    expect(seat.getAttribute('data-chat-empty')).toBe('true')
    expect(seat.hasAttribute('data-smooth-layout-item')).toBe(false)
  })

  it('ignores nested slot and seat markers inside rendered content', async () => {
    const { flow } = start(assistant('<div><p><span>tool output</span></p></div>'))
    const seat = flow.firstElementChild!
    const nested = seat.querySelector('p')!
    const reads = vi.spyOn(seat, 'children', 'get')
    nested.setAttribute('data-slot', 'conversation.chat.node')
    nested.setAttribute('data-chat-empty', 'true')
    nested.firstElementChild!.setAttribute('data-chat-steering-batch', 'start')
    await flush()
    expect(reads).not.toHaveBeenCalled()
    expect(seat.getAttribute('data-smooth-layout-item')).toBe('content')
    expect(seat.hasAttribute('data-smooth-steering')).toBe(false)
    expect(nested.hasAttribute('data-smooth-layout-item')).toBe(false)
  })

  it('batches native markers across 1000 seats without per-seat attribute registrations or history scans', async () => {
    const observe = vi.spyOn(MutationObserver.prototype, 'observe')
    const { flow } = start('<article data-chat-empty="true"><div data-slot="conversation.chat.node"></div></article>'.repeat(1000))
    expect(observe).toHaveBeenCalledTimes(1)
    const history = vi.spyOn(flow.firstElementChild!, 'children', 'get')
    const query = vi.spyOn(flow, 'querySelectorAll')
    const tail = flow.lastElementChild!
    const tailReads = vi.spyOn(tail, 'children', 'get')
    tail.firstElementChild!.textContent = 'visible'
    tail.removeAttribute('data-chat-empty')
    tail.setAttribute('data-chat-steering-batch', 'start')
    await flush()
    expect(tail.getAttribute('data-smooth-layout-item')).toBe('content')
    expect(tail.hasAttribute('data-smooth-steering')).toBe(true)
    expect(tailReads).toHaveBeenCalledTimes(1)
    expect(history).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  it('releases replaced slot markers, observers and cleanup records immediately', async () => {
    const { flow, dispose } = start(atomic())
    const item = flow.firstElementChild!
    const oldSlots: Element[] = []
    const oldTexts: Text[] = []
    for (let index = 0; index < 12; index++) {
      const oldSlot = item.firstElementChild!
      const text = document.createTextNode('')
      oldSlot.firstElementChild!.append(text)
      await flush()
      oldSlots.push(oldSlot)
      oldTexts.push(text)
      const next = document.createElement('div')
      next.innerHTML = atomic()
      item.replaceChildren(next.firstElementChild!.firstElementChild!)
      await flush()
      expect(oldSlot.hasAttribute('data-smooth-empty')).toBe(false)
    }
    const read = vi.spyOn(item, 'children', 'get')
    for (const text of oldTexts) text.data = 'detached'
    for (const slot of oldSlots) slot.firstElementChild!.classList.remove(classes.atomicHost)
    await flush()
    expect(read).not.toHaveBeenCalled()
    const oldReads = oldSlots.map(slot => vi.spyOn(slot, 'getAttribute'))
    dispose()
    for (const oldRead of oldReads) expect(oldRead).not.toHaveBeenCalled()
  })

  it('shares native marker observation and keeps text and class watches local', () => {
    const observe = vi.spyOn(MutationObserver.prototype, 'observe')
    const layout = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    const computed = vi.spyOn(window, 'getComputedStyle')
    const { flow } = start('<article></article>' + assistant('<div>direct</div>') + atomic())
    const calls = observe.mock.calls as [Node, MutationObserverInit?][]
    expect(calls.filter(([, options]) => options?.subtree)).toEqual([
      [flow, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['data-slot', 'data-chat-empty', 'data-chat-steering-batch'] }],
    ])
    for (const [target, options] of calls) {
      if (target === flow) continue
      expect(options?.subtree).not.toBe(true)
      if (options?.characterData) expect(target.nodeType).toBe(Node.TEXT_NODE)
      if (options?.attributes) {
        expect(options.attributeFilter).not.toContain('style')
        expect(options.attributeFilter).toEqual(['class'])
      }
    }
    expect(layout).not.toHaveBeenCalled()
    expect(computed).not.toHaveBeenCalled()
  })

  it('does no work for deep text and limits structural work to the changed seat and added subtree', async () => {
    const { flow } = start(Array.from({ length: 240 }, () => assistant('<div><p><strong>history</strong></p></div>')).join(''))
    const query = vi.spyOn(flow, 'querySelectorAll')
    const historicalReads = vi.spyOn(flow.children[0]!, 'children', 'get')
    const writes = vi.spyOn(Element.prototype, 'setAttribute')
    const active = flow.lastElementChild!
    const strong = active.querySelector('strong')!
    const activeReads = vi.spyOn(active, 'children', 'get')
    strong.firstChild!.textContent = 'streaming text'
    await flush()
    expect(activeReads).not.toHaveBeenCalled()
    const inline = document.createElement('em')
    const inlineQuery = vi.spyOn(inline, 'querySelectorAll')
    strong.append(inline)
    await flush()
    expect(activeReads).not.toHaveBeenCalled()
    expect(historicalReads).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    expect(inlineQuery).not.toHaveBeenCalled()
    expect(writes).not.toHaveBeenCalled()
    const block = active.firstElementChild!.lastElementChild!.firstElementChild!.firstElementChild!
    block.replaceChildren()
    await flush()
    expect(active.getAttribute('data-smooth-empty')).toBe('assistant')
    expect(historicalReads).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    writes.mockClear()
    block.append(document.createComment('still empty'))
    await flush()
    expect(writes).not.toHaveBeenCalled()
  })

  it('restores owned markers and disconnects every watcher across cleanup/remount', async () => {
    const { flow, dispose } = start(assistant() + atomic())
    const anchor = flow.children[0]!.firstElementChild!.firstElementChild!
    const host = flow.children[1]!.firstElementChild!.firstElementChild!
    const text = document.createTextNode('')
    host.append(text)
    await flush()
    dispose()
    dispose()
    expect(flow.hasAttribute('data-smooth-layout')).toBe(false)
    expect(flow.querySelector('[data-smooth-layout-item],[data-smooth-layout-group],[data-smooth-empty],[data-smooth-steering]')).toBeNull()
    const writes = vi.spyOn(Element.prototype, 'setAttribute')
    text.data = 'x'
    anchor.classList.remove(classes.projectionAnchor)
    host.append(document.createElement('span'))
    await flush()
    expect(writes).not.toHaveBeenCalled()
    const nextDispose = observePlaybackLayout(flow, classes)
    disposers.push(nextDispose)
    expect(flow.children[0]!.getAttribute('data-smooth-layout-item')).toBe('content')
    expect(flow.children[1]!.getAttribute('data-smooth-layout-item')).toBe('content')
    nextDispose()
    expect(flow.hasAttribute('data-smooth-layout')).toBe(false)
  })
})
