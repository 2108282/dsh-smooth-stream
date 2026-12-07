import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useLayoutEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { debugRuntime } from '../src/client/debugRuntime.ts'
import { SessionPlayback } from '../src/client/sessionPlayback.ts'
import { useConversationFollow } from '../src/client/teleprompterGlide.ts'
import { DEFAULT_STREAM_DEBUG_TUNING } from '../src/settings.ts'

interface Model {
  base: number
  viewport: number
  measurable: boolean
  port: HTMLElement
  row: HTMLElement
  transcript: HTMLElement
  status: HTMLElement
  spacer: HTMLElement
}
let now: number
let nextFrame: number
let frames: Map<number, FrameRequestCallback>
let settled: number
const playbacks: SessionPlayback[] = []
const px = (value: string): number => [...value.matchAll(/(-?[\d.]+)px/g)]
  .reduce((sum, match) => sum + Number(match[1]), 0)

function Arm({ active, entrance = false, entranceHeight = 0 }: { active: boolean; entrance?: boolean; entranceHeight?: number }) {
  const root = useRef<HTMLDivElement>(null)
  const speed = useRef(600)
  const entranceExtent = useRef<number | null>(entranceHeight > 0 ? entranceHeight : null)
  useConversationFollow(root, active, speed, undefined, true, entrance, () => { settled++ }, undefined, entranceExtent)
  return <div ref={root}>A live answer</div>
}

function Surface({ modelRef, active, entrance = false, generation = 0, entranceHeight = 0, userRow = false }: {
  modelRef: { current: Model | null }
  active: boolean
  entrance?: boolean
  generation?: number
  entranceHeight?: number
  userRow?: boolean
}) {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const port = root.current!
    const model: Model = {
      port,
      base: 800,
      viewport: 200,
      measurable: true,
      row: port.querySelector('[data-chat-anchor-key]')!,
      transcript: port.querySelector('[data-chat-transcript]')!,
      status: port.querySelector('[data-chat-turn-status]')!,
      spacer: port.querySelector('[data-chat-turn-spacer]')!,
    }
    modelRef.current = model
    let top = 0
    const height = () => model.base + px(model.transcript.style.paddingBottom)
      + px(model.status.style.marginTop) + px(model.spacer.style.height)
    Object.defineProperty(port, 'clientHeight', { configurable: true, get: () => model.measurable ? model.viewport : 0 })
    Object.defineProperty(port, 'scrollHeight', { configurable: true, get: height })
    Object.defineProperty(port, 'scrollTop', {
      configurable: true,
      get: () => Math.max(0, Math.min(top, height() - port.clientHeight)),
      set: value => { top = Math.max(0, Math.min(Number(value), height() - port.clientHeight)) },
    })
    vi.spyOn(port, 'getBoundingClientRect').mockImplementation(() => ({ top: 0, bottom: port.clientHeight, height: port.clientHeight }) as DOMRect)
    vi.spyOn(model.row, 'getBoundingClientRect').mockImplementation(() => {
      const bottom = model.base - port.scrollTop + shift(model.transcript) + shift(model.row)
      return { top: bottom - 40, bottom, height: 40 } as DOMRect
    })
    vi.spyOn(model.transcript, 'getBoundingClientRect').mockImplementation(() => {
      const top = -port.scrollTop + shift(model.transcript)
      return { top, bottom: top + model.base + px(model.transcript.style.paddingBottom), height: model.base + px(model.transcript.style.paddingBottom) } as DOMRect
    })
    vi.spyOn(model.status, 'getBoundingClientRect').mockImplementation(() => {
      const top = model.base + px(model.status.style.marginTop) - port.scrollTop + shift(model.transcript)
      return model.measurable ? { top, bottom: top + 20, height: 20 } as DOMRect : { top: 0, bottom: 0, height: 0 } as DOMRect
    })
  }, [modelRef])
  return <div ref={root} data-conversation-scroll>
    <div data-chat-transcript style={{ paddingBottom: '13px', minHeight: '29px' }}>
      <div data-chat-anchor-key="answer" data-chat-flow-kind="assistant"><Arm key={generation} active={active} entrance={entrance} entranceHeight={entranceHeight} /></div>
      {userRow ? <div data-chat-anchor-key="user" data-chat-flow-kind="user">Prompt</div> : null}
      <div data-chat-turn-status role="status" style={{ marginTop: '7px' }}>Working</div>
    </div>
    <div data-chat-turn-spacer style={{ height: '48px' }} />
  </div>
}

function shift(element: HTMLElement): number {
  return Number(/translate3d\(0(?:px)?,\s*(-?[\d.]+)px,\s*0(?:px)?\)/.exec(element.style.transform)?.[1] ?? 0)
}

interface EntranceModel {
  port: HTMLElement
  row: HTMLElement
  base: number
  viewport: number
  measurable: boolean
}

function EntranceArm({ onSettled }: { onSettled?: (() => void) | undefined }) {
  const root = useRef<HTMLDivElement>(null)
  const speed = useRef(600)
  // Atomic card entrances use measured native height and no predictive runway.
  useConversationFollow(root, true, speed, undefined, false, true, () => { settled++; onSettled?.() })
  return <div ref={root} data-native-card>Native card</div>
}

function EntranceSurface({ modelRef, entranceHeight, onSettled }: {
  modelRef: { current: EntranceModel | null }
  entranceHeight: number
  onSettled?: (() => void) | undefined
}) {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const port = root.current!
    const flow = port.querySelector<HTMLElement>('[data-chat-flow]')!
    const row = port.querySelector<HTMLElement>('[data-chat-anchor-key]')!
    const card = port.querySelector<HTMLElement>('[data-native-card]')!
    const status = port.querySelector<HTMLElement>('[data-chat-running]')!
    const model: EntranceModel = { port, row, base: 800, viewport: 200, measurable: true }
    modelRef.current = model
    // Native message rows and status are separate paint surfaces. The 32px
    // gap leaves real entrance room; a transcript wrapping its own status
    // would report a zero safeShiftLimit and finish on the first frame.
    const height = () => model.base + 32 + 20 + px(status.style.marginTop) + px(flow.style.paddingBottom)
    let top = height() - model.viewport
    Object.defineProperty(port, 'clientHeight', { configurable: true, get: () => model.measurable ? model.viewport : 0 })
    Object.defineProperty(port, 'scrollHeight', { configurable: true, get: height })
    Object.defineProperty(port, 'scrollTop', {
      configurable: true,
      get: () => Math.max(0, Math.min(top, height() - port.clientHeight)),
      set: value => { top = Math.max(0, Math.min(Number(value), height() - port.clientHeight)) },
    })
    vi.spyOn(port, 'getBoundingClientRect').mockImplementation(() => ({ top: 0, bottom: port.clientHeight, height: port.clientHeight }) as DOMRect)
    const rowRect = () => {
      const bottom = model.base - port.scrollTop + shift(row)
      return { top: bottom - entranceHeight, bottom, height: entranceHeight } as DOMRect
    }
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(rowRect)
    vi.spyOn(card, 'getBoundingClientRect').mockImplementation(rowRect)
    vi.spyOn(flow, 'getBoundingClientRect').mockImplementation(() => ({
      top: -port.scrollTop, bottom: height() - port.scrollTop, height: height(),
    }) as DOMRect)
    vi.spyOn(status, 'getBoundingClientRect').mockImplementation(() => {
      const top = model.base + 32 + px(status.style.marginTop) - port.scrollTop
      return model.measurable ? { top, bottom: top + 20, height: 20 } as DOMRect : { top: 0, bottom: 0, height: 0 } as DOMRect
    })
  }, [modelRef, entranceHeight])
  return <div ref={root} data-conversation-scroll>
    <div data-chat-flow>
      <div data-chat-anchor-key="card" data-chat-flow-kind="assistant"><EntranceArm onSettled={onSettled} /></div>
      <div data-chat-running role="status">Working</div>
    </div>
  </div>
}

async function paint(count = 1, delta = 16) {
  for (let index = 0; index < count; index++) await act(async () => {
    now += delta
    const batch = [...frames.values()]
    frames.clear()
    for (const callback of batch) callback(now)
  })
}

async function lifecycle(hidden: boolean) {
  await act(async () => window.dispatchEvent(new Event(hidden ? 'dsha:background' : 'dsha:foreground')))
}

beforeEach(() => {
  now = 0
  nextFrame = 0
  settled = 0
  frames = new Map()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.stubGlobal('performance', { now: () => now })
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
    const id = ++nextFrame
    frames.set(id, callback)
    return id
  }))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  debugRuntime.resetRuntime()
  debugRuntime.syncSettings({
    enabled: false, tuningEnabled: true, writable: true, dirty: false, status: 'ready',
    tuning: { ...DEFAULT_STREAM_DEBUG_TUNING, runwayPx: 72, reserveResponseMs: 350 },
  })
})
afterEach(() => {
  cleanup()
  for (const playback of playbacks.splice(0)) playback.dispose()
  debugRuntime.resetRuntime()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('follow ownership boundary regressions', () => {
  it.each([
    ['dsha:foreground', 120], ['pageshow', 240], ['focus', 120], ['visibilitychange', 240],
  ] as const)('recovers a discarded entrance frame on %s and releases the real playback queue', async (
    event: 'dsha:foreground' | 'pageshow' | 'focus' | 'visibilitychange', entranceHeight: number,
  ) => {
    const playback = new SessionPlayback({ charsPerSecond: 600 })
    playbacks.push(playback)
    playback.upsert('card-and-reply', [
      { id: 'card', order: [0], text: '', sealed: true, awaitPresentation: true },
      { id: 'reply', order: [1], text: 'Text after the card.', sealed: true },
    ], true)
    const modelRef = { current: null as EntranceModel | null }
    const view = render(<EntranceSurface modelRef={modelRef} entranceHeight={entranceHeight}
      onSettled={() => { playback.acknowledgePresentation('card') }} />)
    await paint()
    expect(settled).toBe(0)
    expect(shift(modelRef.current!.row)).toBeGreaterThan(0)
    expect(playback.read('card')).toMatchObject({ entered: true, pending: true })
    expect(playback.read('reply').entered).toBe(false)
    expect(frames.size).toBe(1)
    const discarded = [...frames.values()][0]!
    frames.clear()
    now += 60000
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const target = event === 'visibilitychange' ? document : window
    await act(async () => {
      for (let repeat = 0; repeat < 3; repeat++) target.dispatchEvent(new Event(event))
    })
    expect(settled).toBe(0)
    expect(playback.read('card').pending).toBe(true)
    expect(playback.read('reply').entered).toBe(false)
    expect(frames.size).toBe(1)
    const pending = [...frames.keys()]
    const model = modelRef.current!
    const position = model.port.scrollTop
    await act(async () => { discarded(now + 16) })
    expect([...frames.keys()]).toEqual(pending)
    expect(model.port.scrollTop).toBe(position)
    expect(settled).toBe(0)

    await paint(180)
    expect(settled).toBe(1)
    expect(playback.read('card').pending).toBe(false)
    expect(playback.read('reply')).toMatchObject({ text: 'Text after the card.', pending: false })
    await act(async () => {
      window.dispatchEvent(new Event('dsha:foreground'))
      window.dispatchEvent(new Event('focus'))
    })
    await paint(20)
    expect(settled).toBe(1)

    const retired = [...frames.values()][0]!
    view.unmount()
    // Unmount may start a separate completion-settle clock. Drop it so this
    // assertion asks only whether a retired active owner can be resurrected.
    frames.clear()
    const requestFrame = vi.mocked(requestAnimationFrame)
    requestFrame.mockClear()
    await act(async () => {
      target.dispatchEvent(new Event(event))
      window.dispatchEvent(new Event('dsha:foreground'))
      discarded(now + 16)
      retired(now + 16)
    })
    expect(requestFrame).not.toHaveBeenCalled()
    expect(settled).toBe(1)
  })

  it('keeps a recovered entrance pending until temporarily unmeasured layout returns', async () => {
    const modelRef = { current: null as EntranceModel | null }
    render(<EntranceSurface modelRef={modelRef} entranceHeight={240} />)
    await paint()
    expect(settled).toBe(0)
    const model = modelRef.current!
    model.measurable = false
    frames.clear()
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(frames.size).toBe(0)
    visibility.mockReturnValue('visible')
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(frames.size).toBe(1)
    await paint(30)
    expect(settled).toBe(0)
    model.measurable = true
    await paint(180)
    expect(settled).toBe(1)
    expect(model.port.hasAttribute('data-follow-owned')).toBe(true)
  })

  it('does not reclaim reader-released follow when a discarded frame is recovered', async () => {
    const modelRef = { current: null as EntranceModel | null }
    render(<EntranceSurface modelRef={modelRef} entranceHeight={240} />)
    await paint(2)
    expect(settled).toBe(0)
    const model = modelRef.current!
    fireEvent.wheel(model.port, { deltaY: -80 })
    expect(settled).toBe(1)
    expect(model.port.hasAttribute('data-follow-owned')).toBe(false)
    const readerTop = model.port.scrollTop
    frames.clear()
    model.base += 160
    await lifecycle(false)
    await paint(80)
    expect(model.port.scrollTop).toBe(readerTop)
    expect(model.port.hasAttribute('data-follow-owned')).toBe(false)
    expect(settled).toBe(1)
  })

  it('keeps the ordinary owner while layout is temporarily unmeasured', async () => {
    const modelRef = { current: null as Model | null }
    const view = render(<Surface modelRef={modelRef} active />)
    const model = modelRef.current!
    await paint(20)
    expect(model.port.scrollTop).toBe(model.port.scrollHeight - model.port.clientHeight)

    await lifecycle(true)
    model.measurable = false
    await lifecycle(false)
    // No measured frame has run yet; lifecycle events do not reset the owner.
    model.base += 120
    await lifecycle(true)
    model.base += 160
    model.measurable = true
    await lifecycle(false)
    await paint(80)

    expect(model.port.scrollTop).toBe(model.port.scrollHeight - model.port.clientHeight)
    expect(model.port.hasAttribute('data-follow-owned')).toBe(true)
    expect(model.status.textContent).toBe('Working')
    view.unmount()
  })

  it('keeps the first-frame policy identical after zero or five seconds of foreground idle', async () => {
    const run = async (idleMs: number) => {
      const modelRef = { current: null as Model | null }
      const view = render(<Surface modelRef={modelRef} active />)
      const model = modelRef.current!
      await paint(20)
      view.rerender(<Surface modelRef={modelRef} active={false} />)
      await paint(200)
      settled = 0
      now += idleMs
      model.base += 240
      view.rerender(<Surface modelRef={modelRef} active entrance generation={1} entranceHeight={240} userRow />)
      await paint()
      const firstFrame = {
        settled: settled,
        margin: model.status.style.marginTop,
        padding: model.transcript.style.paddingBottom,
        shift: shift(model.transcript),
        scrollTop: model.port.scrollTop,
        owned: model.port.hasAttribute('data-follow-owned'),
      }
      await paint(100)
      expect(model.port.scrollTop).toBe(model.port.scrollHeight - model.port.clientHeight)
      expect(model.status.textContent).toBe('Working')
      view.unmount()
      await act(async () => {})
      return firstFrame
    }

    const immediate = await run(0)
    const afterIdle = await run(5000)
    expect(afterIdle).toEqual(immediate)
  })
})
