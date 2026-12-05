import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { DisclosureRow, ReferenceChip, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { StrictMode, useRef, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionPlayback, type PlaybackSegment } from '../src/client/sessionPlayback.ts'
import { usePlaybackDomText, type PlaybackDomTextOptions } from '../src/client/usePlaybackDomText.ts'

type Frame = (time: number) => void
let frames: Map<number, Frame>
let time: number
let nextFrame: number
const engines: SessionPlayback[] = []

function engine(): SessionPlayback {
  const playback = new SessionPlayback({
    requestFrame: callback => { const id = ++nextFrame; frames.set(id, callback); return id },
    cancelFrame: id => { frames.delete(id) },
    now: () => time,
    charsPerSecond: 1000,
    tuning: { queuePressure: 0, maxRevealCps: 1000, cadenceClamp: 1_000_000 },
  })
  engines.push(playback)
  return playback
}

function Probe({ children, ...props }: Partial<Omit<PlaybackDomTextOptions, 'playback'>> & {
  playback: SessionPlayback
  children: ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  usePlaybackDomText(root, {
    owner: 'card:visible', order: [1, 1], animate: true, enabled: true,
    ...props,
  })
  return <div ref={root} data-testid={props.owner ?? 'card:visible'}>{children}</div>
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index++) await Promise.resolve()
  })
}

async function paint(milliseconds = 1): Promise<void> {
  await act(async () => {
    time += milliseconds
    const batch = [...frames.values()]
    frames.clear()
    for (const frame of batch) frame(time)
  })
}

function registered(spy: ReturnType<typeof vi.spyOn>, owner = 'card:visible'): readonly PlaybackSegment[] {
  const call = [...spy.mock.calls].reverse().find(call => call[0] === owner)
  return call?.[1] as readonly PlaybackSegment[] ?? []
}

function patched(spy: ReturnType<typeof vi.spyOn>, owner = 'card:visible'): readonly PlaybackSegment[] {
  const call = [...spy.mock.calls].reverse().find(call => call[0] === owner)
  return call?.[1] as readonly PlaybackSegment[] ?? []
}

function watchTextData(text: Text): { reads: () => number; restore: () => void } {
  let prototype: object | null = Object.getPrototypeOf(text)
  let descriptor: PropertyDescriptor | undefined
  while (prototype !== null && descriptor === undefined) {
    descriptor = Object.getOwnPropertyDescriptor(prototype, 'data')
    prototype = Object.getPrototypeOf(prototype)
  }
  if (descriptor?.get === undefined || descriptor.set === undefined) throw new Error('Text.data descriptor unavailable')
  let reads = 0
  Object.defineProperty(text, 'data', {
    configurable: true,
    get() { reads++; return descriptor!.get!.call(text) },
    set(value: string) { descriptor!.set!.call(text, value) },
  })
  return {
    reads: () => reads,
    restore: () => { delete (text as unknown as Record<string, unknown>).data },
  }
}

beforeEach(() => {
  frames = new Map()
  time = 0
  nextFrame = 0
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => { throw new Error('DOM bridge must use the session clock') }))
})

afterEach(async () => {
  cleanup()
  await Promise.resolve()
  for (const playback of engines.splice(0)) playback.dispose()
  frames.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('usePlaybackDomText', () => {
  it.each([40, 80, 160])('keeps %i successive tail leaves incremental beside 1000 history sources', async (count: number) => {
    const playback = engine()
    playback.upsert('history', Array.from({ length: 1000 }, (_, index) => ({
      id: `history:${index}`, order: [0, index], text: 'history', sealed: true,
    })), false)
    const view = render(<Probe playback={playback}>{null}</Probe>)
    await settle()
    const root = view.getByTestId('card:visible')
    const children = root.childNodes
    let siblingVisits = 0
    const originalIterator = NodeList.prototype[Symbol.iterator]
    vi.spyOn(NodeList.prototype, Symbol.iterator).mockImplementation(function (this: NodeList) {
      const iterator = originalIterator.call(this)
      if (this === children) {
        const next = iterator.next.bind(iterator)
        iterator.next = (...args) => {
          const result = next(...args)
          if (!result.done) siblingVisits++
          return result
        }
      }
      return iterator
    })
    const compare = vi.spyOn(Node.prototype, 'compareDocumentPosition')
    const rebuild = vi.spyOn(playback as unknown as { rebuildOrder(): void }, 'rebuildOrder')
    const indices = (playback as unknown as { orderedIndices: Map<string, number> }).orderedIndices
    const indexWrite = vi.spyOn(indices, 'set')
    const subscribe = vi.spyOn(playback, 'subscribeSourceChanges')
    for (let index = 0; index < count; index++) {
      const leaf = document.createElement('span')
      leaf.textContent = 'x'
      act(() => root.appendChild(leaf))
      await settle()
    }
    expect(rebuild).not.toHaveBeenCalled()
    expect(indexWrite).toHaveBeenCalledTimes(count)
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(siblingVisits).toBeLessThanOrEqual(count * 2)
    expect(compare.mock.calls.length).toBeLessThanOrEqual(count * 2)
    expect(root.querySelectorAll('span')).toHaveLength(count)
    await paint(count)
    await paint(count)
    expect(root.textContent).toBe('x'.repeat(count))
  })

  it.each([40, 80, 160])('keeps %i container appends incremental before a native footer beside 1000 history sources', async (count: number) => {
    const playback = engine()
    playback.upsert('history', Array.from({ length: 1000 }, (_, index) => ({
      id: `history:${index}`, order: [0, index], text: 'history', sealed: true,
    })), false)
    const click = vi.fn()
    const view = render(<Probe playback={playback} revealInitial={false}>
      <section data-testid="body" /><button onClick={click}>Copy</button>
    </Probe>)
    await settle()
    const body = view.getByTestId('body')
    const state = playback as unknown as { ordered: PlaybackSegment[]; orderedIndices: Map<string, number>; rebuildOrder(): void }
    const footer = state.ordered.find(segment => segment.text === 'Copy')!
    const footerOrder = [...footer.order]
    const rebuild = vi.spyOn(state, 'rebuildOrder')
    const indexWrite = vi.spyOn(state.orderedIndices, 'set')
    const subscribe = vi.spyOn(playback, 'subscribeSourceChanges')
    const compare = vi.spyOn(Node.prototype, 'compareDocumentPosition')
    const children = body.childNodes
    const originalIterator = NodeList.prototype[Symbol.iterator]
    let siblingVisits = 0
    vi.spyOn(NodeList.prototype, Symbol.iterator).mockImplementation(function (this: NodeList) {
      const iterator = originalIterator.call(this)
      if (this === children) {
        const next = iterator.next.bind(iterator)
        iterator.next = (...args) => {
          const result = next(...args)
          if (!result.done) siblingVisits++
          return result
        }
      }
      return iterator
    })
    for (let index = 0; index < count; index++) {
      const leaf = document.createElement('span')
      leaf.textContent = 'x'
      act(() => body.appendChild(leaf))
      await settle()
    }
    expect(rebuild).not.toHaveBeenCalled()
    // One new source and the fixed footer move in the array; history does not.
    expect(indexWrite).toHaveBeenCalledTimes(count * 2)
    expect(subscribe).not.toHaveBeenCalled()
    expect(siblingVisits).toBeLessThanOrEqual(count * 2)
    expect(compare.mock.calls.length).toBeLessThanOrEqual(count * 12)
    const card = state.ordered.filter(segment => segment.id.startsWith('card:visible:text:'))
    expect(card.map(segment => segment.text)).toEqual([...Array<string>(count).fill('x'), 'Copy'])
    expect(Math.max(...card.map(segment => segment.order.length))).toBeLessThanOrEqual(4)
    expect(state.ordered.find(segment => segment.id === footer.id)?.order).toEqual(footerOrder)
    expect(body.textContent).toBe('')
    expect(view.getByRole('button').textContent).toBe('Copy')
    await paint(count)
    await paint(count)
    expect(body.textContent).toBe('x'.repeat(count))
    fireEvent.click(view.getByRole('button'))
    expect(click).toHaveBeenCalledTimes(1)
  })

  it('orders nested container appends before an existing suffix and retains progress through complex edits and remount', async () => {
    const playback = engine()
    const tree = (key: number, contents: readonly string[] = [], suffix = false) => <Probe key={key} playback={playback}>
      <section data-testid="outer"><section data-testid="inner"><span>seed</span>{contents.map(value => <span key={value}>{value}</span>)}</section>
        {suffix ? <em>after</em> : null}</section><button>Copy</button>
    </Probe>
    const view = render(tree(0))
    await settle()
    const outer = view.getByTestId('outer')
    const inner = view.getByTestId('inner')
    const after = document.createElement('em')
    after.textContent = 'after'
    act(() => outer.appendChild(after))
    await settle()
    const contents = ['abc', 'def', 'ghi']
    act(() => {
      const fragment = document.createDocumentFragment()
      for (const value of contents) {
        const leaf = document.createElement('span')
        leaf.textContent = value
        fragment.appendChild(leaf)
      }
      inner.appendChild(fragment)
    })
    await settle()
    const ordered = () => (playback as unknown as { ordered: PlaybackSegment[] }).ordered
      .filter(segment => segment.id.startsWith('card:visible:text:'))
    expect(ordered().map(segment => segment.text)).toEqual(['seed', ...contents, 'after', 'Copy'])
    await paint(4)
    // Moving a subtree still uses the full structural fallback, then an append
    // to the earlier container must work with its newly canonicalized orders.
    act(() => { outer.prepend(after) })
    await settle()
    expect(ordered().map(segment => segment.text)).toEqual(['after', 'seed', ...contents, 'Copy'])
    act(() => { outer.appendChild(after) })
    await settle()
    const leaf = document.createElement('span')
    leaf.textContent = 'jkl'
    contents.push('jkl')
    act(() => { inner.appendChild(leaf) })
    await settle()
    expect(ordered().map(segment => segment.text)).toEqual(['seed', ...contents, 'after', 'Copy'])
    const beforeIds = ordered().map(segment => segment.id)
    const beforeRemount = ordered().map(segment => playback.readCurrent(segment.id))
    view.rerender(tree(1, contents, true))
    await settle()
    expect(ordered().map(segment => segment.id)).toEqual(beforeIds)
    expect(ordered().map(segment => playback.readCurrent(segment.id))).toEqual(beforeRemount)
    await paint(40)
    await paint(40)
    expect(view.getByTestId('outer').textContent).toBe('seedabcdefghijklafter')
    expect(view.getByRole('button').textContent).toBe('Copy')
  })

  it('indexes one large tail batch once and preserves newly appended subtree order', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}><span>old</span></Probe>)
    await settle()
    const root = view.getByTestId('card:visible')
    const first = root.firstChild
    const compare = vi.spyOn(Node.prototype, 'compareDocumentPosition')
    act(() => {
      const fragment = document.createDocumentFragment()
      for (let index = 0; index < 80; index++) {
        const leaf = document.createElement('span')
        leaf.textContent = String(index % 10)
        fragment.appendChild(leaf)
      }
      root.appendChild(fragment)
      const nested = document.createElement('section')
      root.appendChild(nested)
      nested.appendChild(document.createTextNode('tail'))
    })
    await settle()
    expect(compare.mock.calls.length).toBeLessThan(400)
    await paint(120)
    await paint(120)
    expect(root.firstChild).toBe(first)
    expect(root.textContent).toBe(`old${Array.from({ length: 80 }, (_, index) => index % 10).join('')}tail`)
  })

  it('invalidates tail ordinals after prepend, move and removal before resuming append', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}><span>a</span><em>b</em></Probe>)
    await settle()
    const root = view.getByTestId('card:visible')
    const upsert = vi.spyOn(playback, 'upsert')
    const patch = vi.spyOn(playback, 'patch')
    const tail = document.createElement('strong')
    tail.textContent = 'c'
    act(() => root.appendChild(tail))
    await settle()
    await paint(20)
    const moved = root.querySelector('em')!
    act(() => {
      root.prepend(moved)
      tail.remove()
    })
    await settle()
    const addition = document.createElement('strong')
    addition.textContent = 'd'
    act(() => root.appendChild(addition))
    await settle()
    await paint(20)
    expect(root.textContent).toBe('bad')
    const updates = [...upsert.mock.calls, ...patch.mock.calls].flatMap(call => call[1] as readonly PlaybackSegment[])
    expect(updates.some(segment => segment.text === 'd')).toBe(true)
    const current = [...(playback as unknown as { active: Map<string, PlaybackSegment> }).active.values()]
      .filter(segment => segment.id.startsWith('card:visible:text:'))
    expect(new Set(current.map(segment => segment.id)).size).toBe(3)
    expect(current.some(segment => segment.text === 'c')).toBe(false)
  })

  it('counts growing Unicode suffixes without repeatedly decoding their full native source', async () => {
    const playback = engine()
    const initial = 'initial😀'
    const view = render(<Probe playback={playback} revealInitial={false}><span>{initial}</span></Probe>)
    await settle()
    const node = view.container.querySelector('span')!.firstChild as Text
    const original = String.prototype[Symbol.iterator]
    let fullDecodeUnits = 0
    vi.spyOn(String.prototype, Symbol.iterator).mockImplementation(function (this: string) {
      const value = String(this)
      if (value.startsWith(initial) && value.length > initial.length) fullDecodeUnits += value.length
      return original.call(this)
    })
    let full = initial
    for (let index = 0; index < 80; index++) {
      full += index % 2 === 0 ? '中' : '🚀'
      act(() => { node.data = full })
      await settle()
    }
    expect(fullDecodeUnits).toBe(0)
    expect(node.data).toBe(initial)
    await paint(120)
    expect(node.data).toBe(full)
  })

  it('repairs a split surrogate at an adopted baseline and handles a later native rewrite', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback} revealInitial={false}><span>seed</span></Probe>)
    await settle()
    const node = view.container.querySelector('span')!.firstChild as Text
    act(() => { node.data = 'seed\uD83D' })
    await settle()
    expect(node.data).toBe('seed')
    act(() => { node.data = 'seed😀中' })
    await settle()
    await paint()
    expect(node.data).toBe('seed😀')
    await paint()
    expect(node.data).toBe('seed😀中')
    act(() => { node.data = '替换🚀' })
    await settle()
    expect(node.data).toBe('替换🚀')
    act(() => { node.data = '替换🚀后续' })
    await settle()
    await paint(20)
    expect(node.data).toBe('替换🚀后续')
  })

  it('registers Unicode Text segments before releasing atomic entry and keeps successors in the shared queue', async () => {
    const playback = engine()
    playback.upsert('atomic', [{ id: 'atomic', order: [1, 0], text: '', sealed: true, awaitPresentation: true }], true)
    playback.upsert('tail', [{ id: 'tail', order: [2], text: 'tail', sealed: true }], true)
    await settle()
    const upsert = vi.spyOn(playback, 'upsert')
    const onReady = vi.fn(() => {
      expect(registered(upsert).map(source => source.text)).toEqual(['😀a', 'b'])
      playback.acknowledgePresentation('atomic')
    })
    const view = render(<Probe playback={playback} onReady={onReady}><span>😀a</span><em>b</em></Probe>)
    const span = view.container.querySelector('span')!
    const text = span.firstChild
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(span.textContent).toBe('')
    await settle()
    expect(frames.size).toBe(1)
    await paint()
    expect(span.firstChild).toBe(text)
    expect(span.textContent).toBe('😀')
    expect(view.container.querySelector('em')!.textContent).toBe('')
    expect(playback.read('tail').entered).toBe(false)
    await paint()
    expect(span.textContent).toBe('😀a')
    await paint()
    expect(view.container.querySelector('em')!.textContent).toBe('b')
    expect(playback.read('tail').text).toBe('')
    await paint()
    expect(playback.read('tail').text).toBe('t')
  })

  it('presents only playback-dirty text nodes instead of reading every indexed node', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}>
      <span data-testid="active">ab</span><span data-testid="idle">cd</span>
    </Probe>)
    await settle()
    const idle = view.getByTestId('idle').firstChild as Text
    let prototype: object | null = Object.getPrototypeOf(idle)
    let descriptor: PropertyDescriptor | undefined
    while (prototype !== null && descriptor === undefined) {
      descriptor = Object.getOwnPropertyDescriptor(prototype, 'data')
      prototype = Object.getPrototypeOf(prototype)
    }
    if (descriptor?.get === undefined || descriptor.set === undefined) throw new Error('Text.data descriptor unavailable')
    let reads = 0
    Object.defineProperty(idle, 'data', {
      configurable: true,
      get() { reads++; return descriptor!.get!.call(idle) },
      set(value: string) { descriptor!.set!.call(idle, value) },
    })
    await paint()
    expect(view.getByTestId('active').textContent).toBe('a')
    expect(reads).toBe(0)
    delete (idle as unknown as Record<string, unknown>).data
  })

  it('registers appended subtrees without reading unrelated indexed text nodes', async () => {
    const playback = engine()
    const patch = vi.spyOn(playback, 'patch')
    const view = render(<Probe playback={playback}>
      <span>ab</span><span data-testid="idle">cd</span>
    </Probe>)
    await settle()
    const idle = watchTextData(view.getByTestId('idle').firstChild as Text)
    const root = view.getByTestId('card:visible')
    const appended = document.createElement('strong')
    appended.textContent = 'new'
    act(() => root.appendChild(appended))
    await settle()
    expect(patched(patch).map(segment => segment.text)).toEqual(['new'])
    expect(appended.textContent).toBe('')
    expect(idle.reads()).toBe(0)
    idle.restore()
  })

  it('rescans only a replaced subtree and removes its former sources', async () => {
    const playback = engine()
    const patch = vi.spyOn(playback, 'patch')
    const view = render(<Probe playback={playback}>
      <section data-testid="target"><span>old text</span></section>
      <aside data-testid="idle">idle text</aside>
    </Probe>)
    await settle()
    const idle = watchTextData(view.getByTestId('idle').firstChild as Text)
    const target = view.getByTestId('target')
    const replacement = document.createElement('strong')
    replacement.textContent = 'replacement'
    act(() => target.replaceChildren(replacement))
    await settle()
    expect(registered(patch).map(segment => segment.text)).toEqual(['replacement'])
    expect(patch.mock.calls.at(-1)?.[2]).toHaveLength(1)
    expect(replacement.textContent).toBe('')
    expect(idle.reads()).toBe(0)
    idle.restore()
  })

  it('snapshots newly appended hidden subtrees on later reveal without scanning siblings', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback} revealInitial={false}>
      <span>history</span><aside data-testid="idle">idle</aside>
    </Probe>)
    await settle()
    const idle = watchTextData(view.getByTestId('idle').firstChild as Text)
    const hidden = document.createElement('section')
    hidden.hidden = true
    hidden.innerHTML = '<span>folded history</span>'
    act(() => view.getByTestId('card:visible').appendChild(hidden))
    await settle()
    expect(hidden.textContent).toBe('folded history')
    act(() => { hidden.hidden = false })
    await settle()
    expect(hidden.textContent).toBe('folded history')
    expect(idle.reads()).toBe(0)
    idle.restore()
  })

  it('rescans only an attribute-affected subtree while preserving its native text snapshot', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}>
      <section data-testid="target"><span>local result</span></section>
      <aside data-testid="idle">unrelated result</aside>
    </Probe>)
    await settle()
    const idle = watchTextData(view.getByTestId('idle').firstChild as Text)
    const target = view.getByTestId('target')
    act(() => { target.hidden = true })
    await settle()
    expect(target.textContent).toBe('local result')
    act(() => { target.hidden = false })
    await settle()
    expect(target.textContent).toBe('local result')
    expect(idle.reads()).toBe(0)
    idle.restore()
  })

  it('recomputes Unicode history baseline after an unfinished non-prefix edit', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback} revealInitial={false}><span>😀abc</span></Probe>)
    await settle()
    view.rerender(<Probe playback={playback} revealInitial={false}><span>😀abcX</span></Probe>)
    await settle()
    view.rerender(<Probe playback={playback} revealInitial={false}><span>😀aYZ</span></Probe>)
    await settle()
    expect(view.container.querySelector('span')!.textContent).toBe('😀a')
  })

  it('restores the current prefix when the host rewrites an unchanged full source', async () => {
    const playback = engine()
    playback.upsert('gate', [{ id: 'gate', order: [0], text: '', sealed: false }], true)
    await settle()
    const view = render(<Probe playback={playback} order={[1]}><span>abcd</span></Probe>)
    await settle()
    const node = view.container.querySelector('span')!.firstChild as Text
    expect(node.data).toBe('')
    act(() => { node.data = 'abcd' })
    await settle()
    expect(node.data).toBe('')
  })

  it('adopts changed button labels immediately and refreshes queue order without a DOM rescan', async () => {
    const playback = engine()
    const patch = vi.spyOn(playback, 'patch')
    const buttonView = render(<Probe playback={playback}><button>Open</button></Probe>)
    await settle()
    buttonView.rerender(<Probe playback={playback}><button>Open more</button></Probe>)
    await settle()
    expect(buttonView.getByRole('button').textContent).toBe('Open more')
    expect(frames.size).toBe(0)

    const orderView = render(<>
      <Probe playback={playback} owner="order:first" order={[1]}><span>A</span></Probe>
      <Probe playback={playback} owner="order:second" order={[2]}><span>B</span></Probe>
    </>)
    await settle()
    orderView.rerender(<>
      <Probe playback={playback} owner="order:first" order={[3]}><span>A</span><i /></Probe>
      <Probe playback={playback} owner="order:second" order={[2]}><span>B</span></Probe>
    </>)
    await settle()
    expect(registered(patch, 'order:first')[0]!.order).toEqual([3, 0])
    await paint()
    expect(orderView.getByTestId('order:first').textContent).toBe('')
    expect(orderView.getByTestId('order:second').textContent).toBe('B')
  })

  it('preserves source identities on remount after inserting a preceding sibling', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const first = render(<Probe playback={playback}><span>abcd</span><aside>efgh</aside></Probe>)
    await settle()
    const before = new Map(registered(upsert).map(segment => [segment.text, segment.id]))
    await paint(5)
    const addition = document.createElement('em')
    addition.textContent = 'new'
    act(() => first.getByTestId('card:visible').prepend(addition))
    await settle()
    first.unmount()
    await settle()
    const second = render(<Probe playback={playback}><em>new</em><span>abcd</span><aside>efgh</aside></Probe>)
    await settle()
    const after = new Map(registered(upsert).map(segment => [segment.text, segment.id]))
    expect(after.get('abcd')).toBe(before.get('abcd'))
    expect(after.get('efgh')).toBe(before.get('efgh'))
    await paint(3)
    expect(second.container.querySelector('span')!.textContent).toBe('abcd')
    expect(second.container.querySelector('aside')!.textContent).toBe('e')
  })

  it('keeps hidden snapshots associated with their nodes after a sibling insertion', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}>
      <span>active</span><section data-testid="hidden" hidden>hidden history</section>
    </Probe>)
    await settle()
    const addition = document.createElement('em')
    addition.textContent = 'new'
    act(() => view.getByTestId('card:visible').prepend(addition))
    await settle()
    act(() => { view.getByTestId('hidden').hidden = false })
    await settle()
    expect(view.getByTestId('hidden').textContent).toBe('hidden history')
  })

  it('does not adopt live content inserted at a former hidden sibling path', async () => {
    const playback = engine()
    const patch = vi.spyOn(playback, 'patch')
    const view = render(<Probe playback={playback}>
      <section data-testid="hidden" hidden>hidden history</section><aside>active</aside>
    </Probe>)
    await settle()
    const addition = document.createElement('section')
    addition.textContent = 'brand new live output'
    act(() => view.getByTestId('card:visible').prepend(addition))
    await settle()
    expect(addition.textContent).toBe('')
    expect(registered(patch).find(segment => segment.text === 'brand new live output')?.baselineChars).toBeUndefined()
    act(() => { view.getByTestId('hidden').hidden = false })
    await settle()
    expect(view.getByTestId('hidden').textContent).toBe('hidden history')
  })

  it('updates host text without re-registering or reading unchanged nodes', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const update = vi.spyOn(playback, 'updateSegments')
    const tree = (text: string) => <Probe playback={playback}><span>{text}</span><aside data-testid="idle">idle</aside></Probe>
    const view = render(tree('ab'))
    await settle()
    const idle = watchTextData(view.getByTestId('idle').firstChild as Text)
    view.rerender(tree('abcd'))
    await settle()
    expect(upsert).toHaveBeenCalledTimes(1)
    expect(registered(update).map(segment => segment.text)).toEqual(['abcd'])
    expect(idle.reads()).toBe(0)
    idle.restore()
  })

  it('does no DOM text work on an unchanged renderer commit', async () => {
    const playback = engine()
    const tree = () => <Probe playback={playback}><span data-testid="text">abcd</span></Probe>
    const view = render(tree())
    await settle()
    const text = watchTextData(view.getByTestId('text').firstChild as Text)
    view.rerender(tree())
    await settle()
    expect(text.reads()).toBe(0)
    text.restore()
  })

  it('keeps an empty displayed Text binding when moving its subtree', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}><span data-testid="moving">ab</span><aside data-testid="target" /></Probe>)
    await settle()
    const moving = view.getByTestId('moving')
    expect(moving.textContent).toBe('')
    act(() => view.getByTestId('target').appendChild(moving))
    await settle()
    expect(moving.textContent).toBe('')
    await paint(2)
    expect(moving.textContent).toBe('ab')
  })

  it('inherits hidden ancestors when a descendant changes attributes or text', async () => {
    const playback = engine()
    const patch = vi.spyOn(playback, 'patch')
    const view = render(<Probe playback={playback}>
      <section data-testid="hidden" hidden><span data-testid="target">hidden</span></section>
      <aside data-testid="idle">idle</aside>
    </Probe>)
    await settle()
    const idle = watchTextData(view.getByTestId('idle').firstChild as Text)
    const target = view.getByTestId('target')
    act(() => {
      target.className = 'updated'
      ;(target.firstChild as Text).data = 'updated hidden text'
    })
    await settle()
    expect(target.textContent).toBe('updated hidden text')
    expect(patch).not.toHaveBeenCalled()
    act(() => { view.getByTestId('hidden').hidden = false })
    await settle()
    expect(target.textContent).toBe('updated hidden text')
    expect(idle.reads()).toBe(0)
    idle.restore()
  })

  it('scans hidden append targets locally and snapshots their contents on reveal', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}>
      <section data-testid="hidden" hidden /><aside data-testid="idle">idle</aside>
    </Probe>)
    await settle()
    const idle = watchTextData(view.getByTestId('idle').firstChild as Text)
    const target = view.getByTestId('hidden')
    act(() => { target.textContent = 'hidden addition' })
    await settle()
    act(() => { target.hidden = false })
    await settle()
    expect(target.textContent).toBe('hidden addition')
    expect(idle.reads()).toBe(0)
    idle.restore()
  })

  it('inherits native control labels during a descendant-only attribute scan', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}><button><span data-testid="label">Open</span></button></Probe>)
    await settle()
    act(() => {
      const label = view.getByTestId('label')
      label.className = 'changed'
      ;(label.firstChild as Text).data = 'Open more'
    })
    await settle()
    expect(view.getByRole('button').textContent).toBe('Open more')
    expect(frames.size).toBe(0)
  })

  it('ignores transient detached additions without rescanning indexed siblings', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}><aside data-testid="idle">idle</aside></Probe>)
    await settle()
    const idle = watchTextData(view.getByTestId('idle').firstChild as Text)
    const temporary = document.createElement('span')
    temporary.textContent = 'temporary'
    act(() => {
      view.getByTestId('card:visible').appendChild(temporary)
      temporary.remove()
    })
    await settle()
    expect(idle.reads()).toBe(0)
    idle.restore()
  })

  it('keeps host edits queued during commits between two local scan regions', async () => {
    const playback = engine()
    let duringCommit: (() => void) | undefined
    const view = render(<Probe playback={playback} revealInitial={false} onCommit={() => {
      const edit = duringCommit
      duringCommit = undefined
      edit?.()
    }}>
      <section data-testid="first">a</section><section data-testid="second">b</section>
      <aside data-testid="tail">c</aside>
    </Probe>)
    await settle()
    duringCommit = () => { (view.getByTestId('tail').firstChild as Text).data = 'cXY' }
    act(() => {
      const first = view.getByTestId('first')
      ;(first.firstChild as Text).data = 'aXY'
      first.className = 'updated'
      view.getByTestId('second').className = 'updated'
    })
    await settle()
    await paint(10)
    expect(view.getByTestId('first').textContent).toBe('aXY')
    expect(view.getByTestId('tail').textContent).toBe('cXY')
  })

  it('reuses unrelated Unicode source metadata through appends and local attribute scans', async () => {
    const playback = engine()
    const history = '😀history'.repeat(512)
    const view = render(<Probe playback={playback} revealInitial={false}>
      <aside>{history}</aside><section data-testid="target">active</section>
    </Probe>)
    await settle()
    const iterate = String.prototype[Symbol.iterator]
    let historyWalks = 0
    vi.spyOn(String.prototype, Symbol.iterator).mockImplementation(function (this: string) {
      if (this.valueOf() === history) historyWalks++
      return iterate.call(this)
    })
    const addition = document.createElement('em')
    addition.textContent = 'new'
    act(() => view.getByTestId('card:visible').appendChild(addition))
    await settle()
    act(() => { view.getByTestId('target').className = 'updated' })
    await settle()
    expect(historyWalks).toBe(0)
  })

  it('registers previously blank text locally when the host fills it', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}>
      <section data-testid="target">{' '}</section><aside data-testid="idle">idle</aside>
    </Probe>)
    await settle()
    const idle = watchTextData(view.getByTestId('idle').firstChild as Text)
    act(() => { (view.getByTestId('target').firstChild as Text).data = 'new text' })
    await settle()
    expect(view.getByTestId('target').textContent).toBe('')
    expect(idle.reads()).toBe(0)
    idle.restore()
  })

  it('serializes separate renderer owners by their provided source order', async () => {
    const playback = engine()
    const view = render(<>
      <Probe playback={playback} owner="second" order={[2, 1]}><span>XY</span></Probe>
      <Probe playback={playback} owner="first" order={[1, 1]}><span>ab</span></Probe>
    </>)
    await settle()
    await paint()
    expect(view.getByTestId('first').textContent).toBe('a')
    expect(view.getByTestId('second').textContent).toBe('')
    await paint()
    expect(view.getByTestId('first').textContent).toBe('ab')
    await paint()
    expect(view.getByTestId('second').textContent).toBe('X')
  })


  it('does not drain a completed card for an unrelated playback source', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}><span>ok</span></Probe>)
    await settle()
    await paint(2)
    await paint(2)
    await settle()
    expect(view.container.textContent).toBe('ok')

    const takeRecords = vi.spyOn(MutationObserver.prototype, 'takeRecords')
    playback.upsert('unrelated', [{ id: 'unrelated-source', order: [9], text: 'x', sealed: true }], true)
    await settle()
    expect(takeRecords).not.toHaveBeenCalled()
  })

  it('filters shared ancestor style mutations once instead of once per card', async () => {
    const playback = engine()
    const view = render(<section data-testid="transcript">
      {Array.from({ length: 20 }, (_, card) => <Probe key={card} playback={playback}
        owner={`live:${card}`} order={[card]} revealInitial={false}><span>card-{card}</span></Probe>)}
    </section>)
    await settle()
    const createElement = vi.spyOn(document, 'createElement')
    const transcript = view.getByTestId('transcript')
    transcript.style.transform = 'translate3d(0, 1px, 0)'
    transcript.style.willChange = 'transform'
    transcript.style.paddingBottom = '1px'
    transcript.style.minHeight = '201px'
    await settle()

    expect(createElement.mock.calls.filter((call: unknown[]) => call[0] === 'span')).toHaveLength(1)
    expect(view.container.textContent).toContain('card-0')
  })

  it('keeps pending ancestor reveal records when another card unmounts', async () => {
    const playback = engine()
    const first = render(<section><Probe playback={playback} owner="first" order={[0]} revealInitial={false}><span>done</span></Probe></section>)
    const second = render(<section data-testid="ancestor"><Probe playback={playback} owner="second" order={[1]}><span>abcd</span></Probe></section>)
    await settle()
    const ancestor = second.getByTestId('ancestor')
    act(() => { ancestor.hidden = true })
    await settle()
    expect(ancestor.textContent).toBe('abcd')

    act(() => {
      ancestor.hidden = false
      first.unmount()
    })
    await settle()
    act(() => { (ancestor.querySelector('span')!.firstChild as Text).data = 'abcdXY' })
    await settle()
    expect(ancestor.textContent).toBe('abcd')
    await paint()
    expect(ancestor.textContent).toBe('abcdX')
    await paint()
    expect(ancestor.textContent).toBe('abcdXY')
  })

  it('keeps pending ancestor hide records through sibling cleanup and observes remounts', async () => {
    const playback = engine()
    const first = render(<section><Probe playback={playback} owner="first" order={[0]} revealInitial={false}><span>done</span></Probe></section>)
    const tree = () => <section data-testid="ancestor"><Probe playback={playback} owner="second" order={[1]}><span>abcd</span></Probe></section>
    const second = render(tree())
    await settle()
    act(() => {
      second.getByTestId('ancestor').hidden = true
      first.unmount()
    })
    await settle()
    expect(second.container.textContent).toBe('abcd')
    expect(frames.size).toBe(0)
    second.unmount()
    await settle()

    const remounted = render(tree())
    await settle()
    const ancestor = remounted.getByTestId('ancestor')
    act(() => { ancestor.hidden = true })
    await settle()
    expect(ancestor.textContent).toBe('abcd')
    expect(frames.size).toBe(0)
    act(() => { ancestor.hidden = false })
    await settle()
    act(() => { (ancestor.querySelector('span')!.firstChild as Text).data = 'abcdX' })
    await settle()
    expect(ancestor.textContent).toBe('abcd')
    await paint()
    expect(ancestor.textContent).toBe('abcdX')
  })

  it('coalesces batched ancestor cleanup while preserving a surviving card visibility change', async () => {
    const playback = engine()
    const batch = render(<main>{Array.from({ length: 20 }, (_, index) => <section key={index}>
      <Probe playback={playback} owner={`batch:${index}`} order={[index]} revealInitial={false}><span>done</span></Probe>
    </section>)}</main>)
    const survivor = render(<section data-testid="ancestor" hidden>
      <Probe playback={playback} owner="survivor" order={[21]}><span>abcd</span></Probe>
    </section>)
    await settle()
    const observe = vi.spyOn(MutationObserver.prototype, 'observe')
    const ancestor = survivor.getByTestId('ancestor')
    act(() => {
      ancestor.hidden = false
      batch.unmount()
    })
    await settle()
    // Only section, renderer container, body and html remain observed.
    expect(observe).toHaveBeenCalledTimes(4)
    act(() => { (ancestor.querySelector('span')!.firstChild as Text).data = 'abcdXY' })
    await settle()
    expect(ancestor.textContent).toBe('abcd')
    await paint()
    expect(ancestor.textContent).toBe('abcdX')
    await paint()
    expect(ancestor.textContent).toBe('abcdXY')
    act(() => { ancestor.hidden = true })
    await settle()
    expect(ancestor.textContent).toBe('abcdXY')
    expect(frames.size).toBe(0)
  })

  it('coalesces full ancestor cleanup with a remount in the same synchronous batch', async () => {
    const playback = engine()
    const batch = render(<main>{Array.from({ length: 20 }, (_, index) => <section key={index}>
      <Probe playback={playback} owner={`batch:${index}`} order={[index]} revealInitial={false}><span>done</span></Probe>
    </section>)}</main>)
    await settle()
    const observe = vi.spyOn(MutationObserver.prototype, 'observe')
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect')
    batch.unmount()
    const remounted = render(<section data-testid="ancestor" hidden>
      <Probe playback={playback} owner="remounted" order={[21]}><span>abcd</span></Probe>
    </section>)
    act(() => { remounted.getByTestId('ancestor').hidden = false })
    await settle()
    // One new root plus four immediate ancestor observations and one rebuild.
    expect(observe).toHaveBeenCalledTimes(9)
    expect(disconnect).toHaveBeenCalledTimes(21)
    const ancestor = remounted.getByTestId('ancestor')
    act(() => { (ancestor.querySelector('span')!.firstChild as Text).data = 'abcdX' })
    await settle()
    expect(ancestor.textContent).toBe('abcd')
    await paint()
    expect(ancestor.textContent).toBe('abcdX')
    act(() => { ancestor.hidden = true })
    await settle()
    expect(ancestor.textContent).toBe('abcdX')
    expect(frames.size).toBe(0)
  })

  it('refreshes a card once when several ancestors change in the same batch', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const view = render(<section data-testid="outer"><section data-testid="inner">
      <Probe playback={playback} revealInitial={false}><span>native text</span></Probe>
    </section></section>)
    await settle()
    upsert.mockClear()
    act(() => {
      view.getByTestId('outer').className = 'changed'
      view.getByTestId('inner').className = 'changed'
    })
    await settle()
    expect(upsert).toHaveBeenCalledTimes(1)
    expect(view.container.textContent).toBe('native text')
  })

  it('keeps full host text through React appends and ignores its own observer writes', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const view = render(<Probe playback={playback}><span>abcd</span></Probe>)
    await settle()
    const initialRegistrations = upsert.mock.calls.length
    await paint()
    expect(view.container.querySelector('span')!.textContent).toBe('a')
    expect(upsert.mock.calls.length).toBe(initialRegistrations)
    view.rerender(<Probe playback={playback}><span>abcdef</span></Probe>)
    await settle()
    expect(registered(upsert)[0]!.text).toBe('abcdef')
    expect(view.container.querySelector('span')!.textContent).toBe('a')
    await paint(5)
    expect(view.container.querySelector('span')!.textContent).toBe('abcdef')
    const doneRegistrations = upsert.mock.calls.length
    await settle()
    expect(upsert.mock.calls.length).toBe(doneRegistrations)
  })

  it('distinguishes host edits and internal writes delivered in the same observer batch', async () => {
    const playback = engine()
    let replaceAfterCommit = false
    let node: Text | undefined
    const onCommit = () => {
      if (!replaceAfterCommit || node === undefined) return
      replaceAfterCommit = false
      node.data = 'abcXYZ'
      node.data = 'abcXYZq'
    }
    const upsert = vi.spyOn(playback, 'upsert')
    const view = render(<Probe playback={playback} onCommit={onCommit}><span>abc</span></Probe>)
    node = view.container.querySelector('span')!.firstChild as Text
    await settle()
    replaceAfterCommit = true
    await paint()
    expect(registered(upsert)[0]!.text).toBe('abcXYZq')
    expect(node.data).toBe('a')
    await paint(6)
    expect(node.data).toBe('abcXYZq')
  })

  it('adopts an explicit native truncation even when it equals the current displayed prefix', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const view = render(<Probe playback={playback}><span>abcd</span></Probe>)
    await settle()
    await paint()
    const node = view.container.querySelector('span')!.firstChild as Text
    expect(node.data).toBe('a')
    node.data = 'a'
    await settle()
    expect(registered(upsert)[0]!.text).toBe('a')
    await paint(10)
    expect(node.data).toBe('a')
  })

  it('resets an unfinished non-prefix replacement without leaking the former full source', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}><span>abcd</span></Probe>)
    await settle()
    await paint()
    view.rerender(<Probe playback={playback}><span>😀xy</span></Probe>)
    await settle()
    expect(view.container.querySelector('span')!.textContent).toBe('')
    await paint()
    expect(view.container.querySelector('span')!.textContent).toBe('😀')
    await paint(2)
    expect(view.container.querySelector('span')!.textContent).toBe('😀xy')
    view.rerender(<Probe playback={playback}><span>finished replacement</span></Probe>)
    await settle()
    expect(view.container.querySelector('span')!.textContent).toBe('finished replacement')
  })

  it('adopts only the initial baseline and animates later Unicode suffixes and new nodes', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback} revealInitial={false}><span>😀</span></Probe>)
    expect(view.container.querySelector('span')!.textContent).toBe('😀')
    await settle()
    expect(frames.size).toBe(0)
    view.rerender(<Probe playback={playback} revealInitial={false}><span>😀xy</span><em>z</em></Probe>)
    await settle()
    expect(view.container.querySelector('span')!.textContent).toBe('😀')
    expect(view.container.querySelector('em')!.textContent).toBe('')
    await paint()
    expect(view.container.querySelector('span')!.textContent).toBe('😀x')
    await paint()
    await paint()
    expect(view.container.textContent).toBe('😀xyz')
  })

  it('skips DOM observation for static history cards under shared ancestor transforms', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const observe = vi.spyOn(MutationObserver.prototype, 'observe')
    const values = Array.from({ length: 20 }, (_, index) => `history-${index}`)
    const view = render(<section data-testid="shared-transcript">
      {values.map((value, index) => <Probe key={index} playback={playback} owner={`history:${index}`}
        order={[index]} animate={false}><span>{value}</span></Probe>)}
    </section>)
    await settle()

    expect(view.getByTestId('shared-transcript').textContent).toBe(values.join(''))
    expect(upsert).not.toHaveBeenCalled()
    expect(observe).not.toHaveBeenCalled()

    view.getByTestId('shared-transcript').setAttribute('style', 'transform: translate3d(0, 12px, 0); will-change: transform')
    await settle()
    expect(upsert).not.toHaveBeenCalled()
    expect(observe).not.toHaveBeenCalled()
  })

  it('does not rescan live cards when shared follow geometry changes', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const view = render(<section data-testid="transcript">
      {Array.from({ length: 5 }, (_, card) => <Probe key={card} playback={playback}
        owner={`live:${card}`} order={[card]}>
        {Array.from({ length: 100 }, (_, text) => <span key={text}>card-{card}-text-{text}</span>)}
      </Probe>)}
    </section>)
    await settle()
    upsert.mockClear()
    const styles = vi.spyOn(window, 'getComputedStyle')
    const transcript = view.getByTestId('transcript')
    for (let frame = 1; frame <= 3; frame++) {
      transcript.style.transform = `translate3d(0, ${frame}px, 0)`
      transcript.style.willChange = 'transform'
      transcript.style.paddingBottom = `${frame}px`
      transcript.style.minHeight = `${frame + 200}px`
      await settle()
    }
    expect(upsert).not.toHaveBeenCalled()
    expect(styles).not.toHaveBeenCalled()
    await paint()
    expect(view.container.querySelector('span')!.textContent).toBe('c')
  })

  it('keeps ancestor class rules that hide descendants observable', async () => {
    const playback = engine()
    const style = document.createElement('style')
    style.textContent = '.fold-native .folded-output { display: none }'
    document.head.appendChild(style)
    const view = render(<section data-testid="ancestor"><Probe playback={playback}>
      <span className="folded-output">abcdef</span><em>tail</em>
    </Probe></section>)
    try {
      await settle()
      view.getByTestId('ancestor').className = 'fold-native'
      await settle()
      expect(view.container.querySelector('span')!.textContent).toBe('abcdef')
      await paint()
      expect(view.container.querySelector('em')!.textContent).toBe('t')
      view.getByTestId('ancestor').className = ''
      await settle()
      expect(view.container.querySelector('span')!.textContent).toBe('abcdef')
    } finally { style.remove() }
  })

  it('leaves history, input controls, SVG, live regions, and button names native', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const click = vi.fn()
    const view = render(<Probe playback={playback} animate={false}>
      <span>history</span><button onClick={click}>Open details</button>
      <span aria-live="polite">announcement</span><textarea defaultValue="editor" />
      <input defaultValue="input" /><svg><text>icon</text></svg>
      <span contentEditable suppressContentEditableWarning>editable</span>
    </Probe>)
    const html = view.container.innerHTML
    await settle()
    expect(view.container.innerHTML).toBe(html)
    expect(registered(upsert)).toEqual([])
    expect(frames.size).toBe(0)
    fireEvent.click(view.getByRole('button', { name: 'Open details' }))
    expect(click).toHaveBeenCalledTimes(1)
    view.rerender(<Probe playback={playback}><button onClick={click}>Open details</button><span>live</span></Probe>)
    await settle()
    expect(view.getByRole('button', { name: 'Open details' })).toBeTruthy()
  })

  it('paces context source names verbatim while keeping the native title and disclosure interaction', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const toggle = vi.fn()
    const source = 'runtime-context'
    const view = render(<Probe playback={playback}>
      <DisclosureRow icon={null} title="上下文注入" open={false} expandable expandOnRowClick onToggle={toggle}
        collapsedContent={<><span aria-hidden>·</span><span data-context-source>{source}</span>
          <span data-context-summary>AGENTS.md</span></>}>
        <pre>folded model-facing text</pre>
      </DisclosureRow>
    </Probe>)
    await settle()
    const row = view.container.querySelector<HTMLElement>('[data-disclosure-row]')!
    const sourceElement = view.container.querySelector('[data-context-source]')!
    const text = sourceElement.firstChild
    expect(row.textContent).toBe('上下文注入·')
    expect(registered(upsert).map(segment => [segment.text, segment.baselineChars])).toEqual([
      ['上下文注入', 5], [source, undefined], ['AGENTS.md', undefined],
    ])
    expect(view.container.querySelector('pre')).toBeNull()
    await paint()
    expect(sourceElement.textContent).toBe('r')
    expect(sourceElement.firstChild).toBe(text)
    fireEvent.click(row)
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(toggle).toHaveBeenCalledTimes(2)
    expect(row.getAttribute('role')).toBe('button')
    expect(row.getAttribute('tabindex')).toBe('0')
    expect(row.getAttribute('aria-expanded')).toBe('false')
    await paint(100)
    expect(sourceElement.textContent).toBe(source)
    expect(view.container.querySelector('[data-context-summary]')!.textContent).toBe('AGENTS.md')
  })

  it('paces only the visible system source summary and leaves the prompt title native', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const summary = 'runtime-context, workspace instructions'
    const view = render(<Probe playback={playback}>
      <DisclosureRow icon={null} title="系统提示更新" open={false} expandable expandOnRowClick onToggle={() => {}}
        collapsedContent={<span data-system-sources>{summary}</span>}>
        <div data-system-prompt-body><pre>{'hidden prompt'.repeat(100)}</pre></div>
      </DisclosureRow>
      <span hidden>hidden source</span><span aria-hidden="true">decoration</span>
    </Probe>)
    await settle()
    expect(registered(upsert).map(segment => [segment.text, segment.baselineChars])).toEqual([
      ['系统提示更新', 6], [summary, undefined],
    ])
    expect(view.container.querySelector('[data-disclosure-row]')!.textContent).toBe('系统提示更新')
    await paint()
    expect(view.container.querySelector('[data-system-sources]')!.textContent).toBe('r')
    await paint(100)
    expect(view.container.querySelector('[data-system-sources]')!.textContent).toBe(summary)
  })

  it('keeps command titles and shimmer copies native while pacing the exact visible summary', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const summary = '第一行\n第二行 😀'
    const view = render(<Probe playback={playback}>
      <div data-state="running">
        <span style={{ position: 'absolute', clip: 'rect(0px, 0px, 0px, 0px)', width: 1, height: 1, overflow: 'hidden' }}>正在执行</span>
        <DisclosureRow icon={null} title="/compact" open={false} expandable running expandOnRowClick onToggle={() => {}}
          collapsedContent={<span><TextShimmer>{summary}</TextShimmer></span>}>
          <pre>{summary}</pre>
        </DisclosureRow>
      </div>
    </Probe>)
    await settle()
    expect(registered(upsert).map(segment => [segment.text, segment.baselineChars])).toEqual([
      ['/compact', 8], [summary, undefined],
    ])
    const row = view.container.querySelector('[data-disclosure-row]')!
    expect(row.textContent).toBe('/compact')
    expect(view.container.querySelector('pre')).toBeNull()
    await paint()
    expect(row.textContent).toBe('/compact第')
    await paint(100)
    expect(row.textContent).toBe(`/compact${summary}`)
  })

  it('paces consecutive native read summary buttons while preserving titles, hidden output and file actions', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const openFile = vi.fn()
    const toggle = vi.fn()
    const summaries = ['src/…/first.ts', 'src/…/second.ts', 'src/…/third.ts']
    const view = render(<section>
      {summaries.map((summary, index) => <Probe key={summary} playback={playback} owner={`read:${index}`} order={[index]}>
        <div data-inspect-scope data-variant="read" data-tool="read">
          <DisclosureRow icon={<svg data-read-icon={index} />} title="读取" open={false} expandable expandOnRowClick
            onToggle={toggle} headerAccessory={<button>Inspect</button>}
            collapsedContent={<><span data-shimmer-decoration aria-hidden>·</span>
              {/* ToolRow's file-summary branch deliberately has no data-path-label. */}
              <button data-read-summary={index} title={`/full/project/${summary}`} onClick={event => {
                event.stopPropagation()
                openFile(summary)
              }}><TextShimmer>{summary}</TextShimmer></button></>}>
            <pre>unmounted file output</pre>
          </DisclosureRow>
          <pre hidden>hidden file output</pre>
        </div>
      </Probe>)}
    </section>)
    await settle()
    const buttons = summaries.map((_, index) => view.container.querySelector<HTMLButtonElement>(`[data-read-summary="${index}"]`)!)
    const rows = Array.from(view.container.querySelectorAll<HTMLElement>('[data-disclosure-row]'))
    const icons = Array.from(view.container.querySelectorAll('[data-read-icon]'))
    expect(buttons.map(button => button.textContent)).toEqual(['', '', ''])
    expect(rows.map(row => row.textContent)).toEqual(['读取·', '读取·', '读取·'])
    for (const [index, summary] of summaries.entries()) {
      expect(registered(upsert, `read:${index}`).map(segment => [segment.text, segment.baselineChars])).toEqual([
        ['读取', 2], [summary, undefined], ['Inspect', 7],
      ])
    }
    expect(view.container.querySelectorAll('pre')).toHaveLength(3)
    expect(Array.from(view.container.querySelectorAll('pre')).map(node => node.textContent)).toEqual(Array(3).fill('hidden file output'))
    await paint()
    expect(buttons.map(button => button.textContent)).toEqual(['s', '', ''])
    fireEvent.click(buttons[0]!)
    expect(openFile).toHaveBeenCalledWith(summaries[0])
    expect(toggle).not.toHaveBeenCalled()
    for (let index = 0; index < 80; index++) await paint()
    expect(buttons.map(button => button.textContent)).toEqual(summaries)
    expect(buttons[0]!.getAttribute('title')).toBe(`/full/project/${summaries[0]}`)
    expect(Array.from(view.container.querySelectorAll('[data-read-icon]'))).toEqual(icons)
    expect(view.getAllByRole('button', { name: 'Inspect' }).map(button => button.textContent)).toEqual(['Inspect', 'Inspect', 'Inspect'])
  })

  it('keeps native file-summary appends paced through host text changes and local subtree scans', async () => {
    const playback = engine()
    const tree = (summary: string, second = false) => <Probe playback={playback}>
      <div data-inspect-scope data-variant="read" data-tool="read">
        <DisclosureRow icon={null} title="读取" open={false} expandable expandOnRowClick onToggle={() => {}}
          collapsedContent={<><button data-read-summary><TextShimmer>{summary}</TextShimmer></button>
            {second && <button data-added-summary>next.ts</button>}
            <button aria-label="tooltip action"><TextShimmer>tooltip</TextShimmer></button>
            <button aria-haspopup="menu">Menu</button>
            <span role="toolbar"><button>Copy</button></span></>} />
      </div>
      <DisclosureRow icon={null} title="Details" open={false} expandable expandOnRowClick onToggle={() => {}}
        collapsedContent={<button>ordinary action</button>} />
    </Probe>
    const view = render(tree('first.ts'))
    await settle()
    await paint(2)
    const button = view.container.querySelector('[data-read-summary]')!
    expect(button.textContent).toBe('fi')
    view.rerender(tree('first.ts:24', true))
    await settle()
    expect(button.textContent).toBe('fi')
    expect(view.container.querySelector('[data-added-summary]')!.textContent).toBe('')
    expect(view.getByRole('button', { name: 'Copy' }).textContent).toBe('Copy')
    expect(view.getByRole('button', { name: 'tooltip action' }).textContent).toBe('tooltip')
    expect(view.getByRole('button', { name: 'Menu' }).textContent).toBe('Menu')
    expect(view.getByRole('button', { name: 'ordinary action' }).textContent).toBe('ordinary action')
    for (let index = 0; index < 30; index++) await paint()
    expect(button.textContent).toBe('first.ts:24')
    expect(view.container.querySelector('[data-added-summary]')!.textContent).toBe('next.ts')
  })

  it('paces clickable message paths and references without changing native actions or toolbar labels', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const openPath = vi.fn()
    const openReference = vi.fn()
    const action = vi.fn()
    const view = render(<Probe playback={playback}>
      <div role="button" tabIndex={0} onClick={openPath} data-testid="path-target">
        <span data-path-label title="/full/hidden-prefix/src/main.ts">src/main.ts</span>
      </div>
      <ReferenceChip appearance="file" label="AGENTS.md" title="/full/AGENTS.md" onActivate={openReference} />
      <button onClick={action}>Copy</button>
      <div role="toolbar"><button><span data-path-label>toolbar/path</span></button><span>Tools</span></div>
    </Probe>)
    await settle()
    expect(registered(upsert).map(segment => [segment.text, segment.baselineChars])).toEqual([
      ['src/main.ts', undefined], ['AGENTS.md', undefined], ['Copy', 4], ['toolbar/path', 12], ['Tools', 5],
    ])
    const path = view.getByTestId('path-target')
    const reference = view.container.querySelector<HTMLElement>('[data-ref-chip]')!
    expect(path.textContent).toBe('')
    expect(reference.textContent).toBe('')
    expect(view.getByRole('toolbar').textContent).toBe('toolbar/pathTools')
    expect(path.querySelector('span')!.getAttribute('title')).toBe('/full/hidden-prefix/src/main.ts')
    fireEvent.click(path)
    fireEvent.click(reference)
    fireEvent.click(view.getByRole('button', { name: 'Copy' }))
    expect(openPath).toHaveBeenCalledTimes(1)
    expect(openReference).toHaveBeenCalledTimes(1)
    expect(action).toHaveBeenCalledTimes(1)
    await paint()
    expect(path.textContent).toBe('s')
    await paint(100)
    expect(path.textContent).toBe('src/main.ts')
    expect(reference.textContent).toBe('AGENTS.md')
  })

  it('paces unmarked role=button text and appended targets while retaining toolbar and accessory labels', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const click = vi.fn()
    const view = render(<Probe playback={playback}>
      <div role="button" tabIndex={0} onClick={click} data-testid="unmarked"><span>ab</span></div>
      <div role="toolbar"><div role="button">Copy</div></div>
      <DisclosureRow icon={null} title="Details" open={false} expandable expandOnRowClick onToggle={() => {}}
        headerAccessory={<div role="button">Inspect</div>} />
    </Probe>)
    await settle()
    expect(registered(upsert).map(segment => [segment.text, segment.baselineChars])).toEqual([
      ['ab', undefined], ['Copy', 4], ['Details', 7], ['Inspect', 7],
    ])
    const target = view.getByTestId('unmarked')
    expect(target.textContent).toBe('')
    expect(view.getByRole('toolbar').textContent).toBe('Copy')
    fireEvent.click(target)
    expect(click).toHaveBeenCalledTimes(1)
    await paint()
    expect(target.textContent).toBe('a')
    const addition = document.createElement('span')
    addition.textContent = 'cd'
    const tail = document.createElement('div')
    tail.setAttribute('role', 'button')
    tail.textContent = 'ef'
    act(() => {
      target.appendChild(addition)
      view.getByTestId('card:visible').appendChild(tail)
    })
    await settle()
    expect(addition.textContent).toBe('')
    expect(tail.textContent).toBe('')
    await paint(100)
    expect(target.textContent).toBe('abcd')
    expect(tail.textContent).toBe('ef')
    expect(view.getByRole('button', { name: 'Inspect' }).textContent).toBe('Inspect')
  })

  it('observes role changes between unmarked content targets and native menu actions', async () => {
    const playback = engine()
    const tree = (role: string, text: string) => <Probe playback={playback}>
      <div role={role} data-testid="changing-role">{text}</div>
    </Probe>
    const view = render(tree('button', 'seed'))
    await settle()
    const target = view.getByTestId('changing-role')
    await paint()
    expect(target.textContent).toBe('s')
    // A role-only mutation must synchronously restore native action copy.
    view.rerender(tree('menuitem', 'seed'))
    await settle()
    expect(target.textContent).toBe('seed')
    expect(frames.size).toBe(0)
    view.rerender(tree('button', 'seed'))
    await settle()
    expect(target.textContent).toBe('seed')
    view.rerender(tree('button', 'seedXY'))
    await settle()
    expect(target.textContent).toBe('seed')
    await paint()
    expect(target.textContent).toBe('seedX')
    await paint()
    expect(target.textContent).toBe('seedXY')
  })

  it('retains content control policy for host edits, local scans and appended clickable summaries', async () => {
    const playback = engine()
    const tree = (source: string) => <Probe playback={playback}>
      <DisclosureRow icon={null} title="上下文注入" open={false} expandable expandOnRowClick onToggle={() => {}}
        collapsedContent={<span data-context-source>{source}</span>} />
    </Probe>
    const view = render(tree('runtime'))
    await settle()
    await paint(2)
    const source = view.container.querySelector<HTMLElement>('[data-context-source]')!
    expect(source.textContent).toBe('ru')
    view.rerender(tree('runtime-context'))
    await settle()
    expect(source.textContent).toBe('ru')
    act(() => { source.className = 'changed' })
    await settle()
    expect(source.textContent).toBe('ru')
    const path = document.createElement('span')
    path.setAttribute('data-path-label', '')
    path.textContent = 'src/new.ts'
    act(() => source.parentElement!.appendChild(path))
    await settle()
    expect(path.textContent).toBe('')
    await paint(100)
    expect(source.textContent).toBe('runtime-context')
    expect(path.textContent).toBe('src/new.ts')
    expect(view.container.querySelector('[data-disclosure-row]')!.textContent).toBe('上下文注入runtime-contextsrc/new.ts')
  })

  it('does not spend budget on folded details and snapshots expansion before pacing later output', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const view = render(<Probe playback={playback}>
      <span>ab</span><details><summary>Expand</summary><pre>{'hidden'.repeat(200)}</pre></details><em>z</em>
    </Probe>)
    await settle()
    expect(registered(upsert).map(source => source.text)).toEqual(['ab', 'Expand', 'z'])
    await paint(3)
    expect(view.container.querySelector('em')!.textContent).toBe('z')
    const details = view.container.querySelector('details')!
    details.open = true
    await settle()
    const pre = view.container.querySelector('pre')!
    expect(pre.textContent).toBe('hidden'.repeat(200))
    expect(frames.size).toBe(0)
    ;(pre.firstChild as Text).data += 'XY'
    await settle()
    expect(pre.textContent).toBe('hidden'.repeat(200))
    await paint()
    expect(pre.textContent).toBe(`${'hidden'.repeat(200)}X`)
  })

  it('snapshots a previously hidden ancestor and preserves native hidden text while folded', async () => {
    const playback = engine()
    const view = render(<section hidden><Probe playback={playback}><span>abcdef</span></Probe></section>)
    await settle()
    expect(frames.size).toBe(0)
    expect(view.container.querySelector('span')!.textContent).toBe('abcdef')
    view.container.querySelector('section')!.hidden = false
    await settle()
    expect(view.container.querySelector('span')!.textContent).toBe('abcdef')
    expect(frames.size).toBe(0)
  })

  it('snapshots a DisclosureRow detail body mounted by the host on expansion', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}><div data-tool="read"><button>Expand</button></div></Probe>)
    await settle()
    view.rerender(<Probe playback={playback}><div data-tool="read"><button>Collapse</button><pre data-tool-body>large existing result</pre></div></Probe>)
    await settle()
    expect(view.container.querySelector('pre')!.textContent).toBe('large existing result')
    expect(frames.size).toBe(0)
  })

  it('snapshots the shipped DisclosureRow on expansion and animates only later body changes', async () => {
    const playback = engine()
    const body = 'native existing result'
    const toggle = vi.fn()
    const tree = (open: boolean, text = body, extra: ReactNode = null) => <Probe playback={playback}>
      <DisclosureRow icon={null} title="Details" open={open} expandable expandOnRowClick onToggle={toggle}>
        <pre>{text}</pre>{extra}
      </DisclosureRow>
    </Probe>
    const view = render(tree(false))
    await settle()
    fireEvent.click(view.getByRole('button', { name: 'Details' }))
    expect(toggle).toHaveBeenCalledTimes(1)
    view.rerender(tree(true))
    await settle()
    expect(view.container.querySelector('pre')!.textContent).toBe(body)
    expect(frames.size).toBe(0)
    view.rerender(tree(true, `${body}XY`, <em>z</em>))
    await settle()
    expect(view.container.querySelector('pre')!.textContent).toBe(body)
    expect(view.container.querySelector('em')!.textContent).toBe('')
    await paint()
    expect(view.container.querySelector('pre')!.textContent).toBe(`${body}X`)
    await paint(2)
    expect(view.container.querySelector('pre')!.textContent).toBe(`${body}XY`)
    expect(view.container.querySelector('em')!.textContent).toBe('z')
  })

  it('snapshots direct Text children on native disclosure expansion', async () => {
    const playback = engine()
    const tree = (open: boolean, text = 'inline history') => <Probe playback={playback}>
      <DisclosureRow icon={null} title="Details" open={open} expandable expandOnRowClick onToggle={() => {}}>{text}</DisclosureRow>
    </Probe>
    const view = render(tree(false))
    await settle()
    view.rerender(tree(true))
    await settle()
    expect(view.container.textContent).toBe('Detailsinline history')
    expect(frames.size).toBe(0)
    view.rerender(tree(true, 'inline historyX'))
    await settle()
    expect(view.container.textContent).toBe('Detailsinline history')
    await paint()
    expect(view.container.textContent).toBe('Detailsinline historyX')
  })

  it('paces an initially open native DisclosureRow rather than adopting new card output', async () => {
    const playback = engine()
    const view = render(<Probe playback={playback}>
      <DisclosureRow icon={null} title="Details" open expandable onToggle={() => {}}><pre>ab</pre></DisclosureRow>
    </Probe>)
    await settle()
    expect(view.container.querySelector('pre')!.textContent).toBe('')
    await paint(100)
    expect(view.container.querySelector('pre')!.textContent).toBe('ab')
  })

  it('rebinds changed owners and sessions without losing the renderer source', async () => {
    const first = engine()
    const second = engine()
    const remove = vi.spyOn(first, 'remove')
    const ready = vi.fn()
    const view = render(<Probe playback={first} onReady={ready}><span>abcd</span></Probe>)
    await settle()
    await paint()
    const node = view.container.querySelector('span')!.firstChild
    expect(node!.textContent).toBe('a')
    view.rerender(<Probe playback={first} owner="replacement" onReady={ready}><span>abcd</span></Probe>)
    await settle()
    expect(remove).toHaveBeenCalledWith('card:visible')
    expect(node!.textContent).toBe('')
    await paint()
    expect(node!.textContent).toBe('a')
    view.rerender(<Probe playback={second} owner="replacement" onReady={ready}><span>abcd</span></Probe>)
    await settle()
    expect(remove).toHaveBeenCalledWith('replacement')
    expect(node!.textContent).toBe('')
    expect(view.container.querySelector('span')!.firstChild).toBe(node)
    expect(ready).toHaveBeenCalledTimes(3)
    await paint(4)
    expect(node!.textContent).toBe('abcd')
  })

  it('restores full source on disable and resumes with a fresh native snapshot when requested', async () => {
    const playback = engine()
    const remove = vi.spyOn(playback, 'remove')
    const view = render(<Probe playback={playback}><span>abcd</span></Probe>)
    await settle()
    await paint()
    view.rerender(<Probe playback={playback} enabled={false}><span>new terminal result</span></Probe>)
    await settle()
    expect(view.container.querySelector('span')!.textContent).toBe('new terminal result')
    expect(remove).toHaveBeenCalledWith('card:visible')
    expect(frames.size).toBe(0)
    view.rerender(<Probe playback={playback} revealInitial={false}><span>new terminal result</span></Probe>)
    await settle()
    expect(view.container.querySelector('span')!.textContent).toBe('new terminal result')
  })

  it('reuses structural segment identity across remounts and survives StrictMode cleanup', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const remove = vi.spyOn(playback, 'remove')
    const first = render(<StrictMode><Probe playback={playback}><span>abcd</span></Probe></StrictMode>)
    await settle()
    const id = registered(upsert)[0]!.id
    await paint()
    expect(first.container.querySelector('span')!.textContent).toBe('a')
    const oldText = first.container.querySelector('span')!.firstChild as Text
    first.unmount()
    expect(oldText.data).toBe('abcd')
    await settle()
    expect(frames.size).toBe(0)
    const second = render(<StrictMode><Probe playback={playback}><span>abcd</span></Probe></StrictMode>)
    await settle()
    expect(registered(upsert)[0]!.id).toBe(id)
    expect(second.container.querySelector('span')!.textContent).toBe('a')
    await paint()
    expect(second.container.querySelector('span')!.textContent).toBe('ab')
    second.unmount()
    await settle()
    expect(frames.size).toBe(0)
    expect(remove).toHaveBeenCalled()
  })

  it('reports pending transitions only on changes and commits only after real visible writes', async () => {
    const playback = engine()
    const pending = vi.fn()
    const commit = vi.fn()
    const view = render(<Probe playback={playback} onPendingChange={pending} onCommit={commit}><span>ab</span></Probe>)
    await settle()
    expect(pending.mock.calls).toEqual([[true]])
    expect(commit).toHaveBeenCalledTimes(1)
    await paint()
    expect(pending.mock.calls).toEqual([[true]])
    await paint()
    expect(pending.mock.calls).toEqual([[true], [false]])
    const commits = commit.mock.calls.length
    view.rerender(<Probe playback={playback} onPendingChange={pending} onCommit={commit}><span>ab</span></Probe>)
    await settle()
    expect(commit).toHaveBeenCalledTimes(commits)
    expect(pending.mock.calls).toEqual([[true], [false]])
  })

  it('rehides later renderer text on source growth and restores its consumed progress without replay', async () => {
    const playback = engine()
    const upsert = vi.spyOn(playback, 'upsert')
    const view = render(<Probe playback={playback}><span>a</span><em>bc</em></Probe>)
    await settle()
    await paint(3)
    expect(view.container.textContent).toBe('abc')
    view.rerender(<Probe playback={playback}><span>aXY</span><em>bc</em></Probe>)
    await settle()
    expect(view.container.querySelector('span')!.textContent).toBe('a')
    expect(view.container.querySelector('em')!.textContent).toBe('')
    expect(registered(upsert).map(source => source.text)).toEqual(['aXY', 'bc'])
    await paint(2)
    expect(view.container.querySelector('span')!.textContent).toBe('aXY')
    expect(view.container.querySelector('em')!.textContent).toBe('bc')
  })
})
