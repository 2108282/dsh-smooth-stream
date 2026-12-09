import { StrictMode, useMemo, useSyncExternalStore } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createEntryBaseline, getFallbackEntryBaseline, installEntryBaselineSource,
  type EntryBaselineBinding, type EntryBaselineWindow, type EntryBlockSource,
} from '../src/client/entryBaseline.ts'
import { SessionPlayback } from '../src/client/sessionPlayback.ts'

function observable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next: T) { value = next; for (const listener of [...listeners]) listener() },
    listeners,
  }
}
type Entry = EntryBaselineWindow['entries'][number]
function chunk(seq: number, type: string, text = '', index = 0, attemptId = 'attempt-a', blockType = 'text'): Entry {
  return { type: 'transient', event: { type: 'assistant/live-chunk', seq,
    data: { turn: 1, step: 0, attemptId, chunk: { type, text, index, blockType } } } }
}
function finalChunk(seq: number, text: string, kind = 'text', attemptId = 'attempt-a'): Entry {
  return { type: 'transient', event: { type: 'assistant/live-chunk', seq,
    data: { turn: 1, step: 0, attemptId, chunk: { type: 'block-end', index: 0,
      block: { type: kind, text } } } } }
}
function source(blockSeq = 1, blockIndex = 0, attemptId = 'attempt-a'): EntryBlockSource {
  return { turn: 1, step: 0, attemptId, blockIndex, blockSeq }
}
const disposers: (() => void)[] = []
function fixture(openState: 'cold' | 'loading' | 'open' | 'error' = 'open', entries: readonly Entry[] = [], initial?: EntryBaselineWindow) {
  const session = observable({ openState })
  const events = observable<EntryBaselineWindow>(initial ?? { entries, revision: 0, change: { kind: 'replace', entries } })
  let binding: EntryBaselineBinding | undefined = { session, eventSource: events }
  disposers.push(installEntryBaselineSource({ binding: () => binding }))
  const baseline = createEntryBaseline('session-a')
  disposers.push(() => baseline.dispose())
  disposers.push(baseline.subscribe(() => {}))
  return {
    baseline, session, events,
    bind(next: EntryBaselineBinding | undefined) { binding = next },
    publish(kind: EntryBaselineWindow['change']['kind'], added: readonly Entry[] = [], revisionStep = 1) {
      const previous = events.getSnapshot()
      const entries = kind === 'replace' ? added : kind === 'prepend' ? [...added, ...previous.entries]
        : kind === 'append' ? [...previous.entries, ...added] : []
      events.set({ entries, revision: previous.revision + revisionStep, change: { kind, entries: added } })
    },
  }
}

afterEach(() => {
  cleanup()
  for (const dispose of disposers.splice(0).reverse()) dispose()
})

describe('session entry baseline', () => {
  it('never reads or walks full history on entry, replace, prepend, or static admission', () => {
    const scan = vi.fn(() => { throw new Error('historical event window was inspected') })
    const unread = new Proxy([] as Entry[], { get: scan })
    const { baseline, events } = fixture('open', [], {
      get entries() { return scan() }, revision: 4, change: { kind: 'replace', entries: unread },
    })
    const staticBlock = () => {
      expect(baseline.isLiveStep(1, 0)).toBe(false)
      expect(baseline.isAnimatedBlock(source())).toBe(false)
      expect(baseline.readBlock(source(), 'historical')).toMatchObject({ initialText: 'historical', animate: false })
    }
    staticBlock()
    events.set({ get entries() { return scan() }, revision: 5, change: { kind: 'replace', entries: unread } })
    staticBlock()
    events.set({ get entries() { return scan() }, revision: 6, change: { kind: 'prepend', entries: unread } })
    staticBlock()
    baseline.setPlaybackActive(false)
    baseline.setPlaybackActive(true)
    expect(scan).not.toHaveBeenCalled()
  })

  it('defers an already-retained rope until a real unknown-block continuation needs its prefix', () => {
    const history = [chunk(1, 'block-start'), chunk(2, 'text-delta', 'old😀')]
    const materialize = vi.fn(() => history)
    const { baseline, events } = fixture('open', [], {
      get entries() { return materialize() }, revision: 8, change: { kind: 'append', entries: history.slice(1) },
    })
    expect(baseline.readBlock(source(), 'old😀').animate).toBe(false)
    expect(materialize).not.toHaveBeenCalled()
    events.set({ entries: [], revision: 9, change: { kind: 'append', entries: [chunk(3, 'text-delta', ' live')] } })
    expect(materialize).toHaveBeenCalledTimes(1)
    // A stale React publication cannot consume or shorten the frozen prefix.
    expect(baseline.readBlock(source(), 'old😀')).toMatchObject({ initialText: 'old😀', animate: true })
    expect(baseline.readBlock(source(), 'old😀 live')).toMatchObject({ initialText: 'old😀', animate: true })
    events.set({ entries: [], revision: 10, change: { kind: 'append', entries: [chunk(4, 'text-delta', ' tail')] } })
    expect(materialize).toHaveBeenCalledTimes(1)
    expect(baseline.readBlock(source(), 'old😀 live tail').initialText).toBe('old😀')
  })

  it('hydrates only the active attempt tail and leaves preceding durable history unread', () => {
    const inspectHistory = vi.fn(() => { throw new Error('durable history was inspected') })
    const older: Entry = { type: 'event', get event() { return inspectHistory() } }
    const boundary: Entry = { type: 'event', event: { type: 'step/start', seq: 0, data: { turn: 1, step: 0 } } }
    const { baseline, publish } = fixture('open', [older, boundary, chunk(1, 'block-start'), chunk(2, 'text-delta', 'old')])
    publish('append', [chunk(3, 'text-delta', ' live')])
    expect(baseline.readBlock(source(), 'old live')).toMatchObject({ initialText: 'old', animate: true })
    expect(inspectHistory).not.toHaveBeenCalled()
  })

  it('indexes live steps without giving replayed or prepended history live provenance', () => {
    const { baseline, publish } = fixture()
    publish('prepend', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'old')])
    expect(baseline.isLiveStep(1, 0)).toBe(false)
    publish('append', [{ type: 'event', event: { type: 'assistant/message', seq: 10,
      surfaceOp: { replay: true }, data: { turn: 1, step: 0 } } }])
    publish('append', [{ ...chunk(11, 'text-delta', 'history'), type: 'event' }])
    publish('append', [{ type: 'event', event: { type: 'tool/result', seq: 11.5, data: { turn: 1, step: 0 } } }])
    expect(baseline.isLiveStep(1, 0)).toBe(false)
    expect(baseline.isLiveSeq(10)).toBe(false)
    expect(baseline.isLiveSeq(11)).toBe(false)
    expect(baseline.isLiveSeq(11.5)).toBe(true)
    publish('append', [chunk(12, 'block-start'), chunk(13, 'text-delta', 'new')])
    expect(baseline.isLiveStep(1, 0)).toBe(true)
    expect(baseline.isLiveStep(2, 0)).toBe(false)
    baseline.setPlaybackActive(false)
    baseline.setPlaybackActive(true)
    expect(baseline.isLiveStep(1, 0)).toBe(false)
    publish('append', [chunk(14, 'text-delta', '+new')])
    expect(baseline.isLiveStep(1, 0)).toBe(true)
    publish('replace', [])
    expect(baseline.isLiveStep(1, 0)).toBe(false)
  })

  it('shows cached open content immediately, including a running attempt', () => {
    const { baseline } = fixture('open', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'already here')])
    expect(baseline.readBlock(source(), 'already here')).toMatchObject({ initialText: 'already here', animate: false })
    expect(baseline.isLiveSeq(2)).toBe(false)
  })

  it('does not seal an empty cold layout and freezes the first replace before later live deltas', () => {
    const { baseline, session, publish } = fixture('cold')
    expect(baseline.readBlock(source(), '')).toMatchObject({ initialText: '', animate: false })
    session.set({ openState: 'loading' })
    publish('replace', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'old')])
    publish('append', [chunk(3, 'text-delta', '+new')])
    session.set({ openState: 'open' })
    // React may see neither the empty layout nor the intermediate old snapshot.
    expect(baseline.readBlock(source(), 'old+new')).toMatchObject({ initialText: 'old', animate: true })
  })

  it('records appended live suffixes synchronously before a delayed React publication', () => {
    const { baseline, publish } = fixture('open', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'old😀')])
    let rendered = 'old😀'
    function View() {
      useSyncExternalStore(baseline.subscribe, baseline.getSnapshot, baseline.getSnapshot)
      const value = baseline.readBlock(source(), rendered)
      return <output>{value.initialText}|{String(value.animate)}</output>
    }
    const view = render(<View />)
    act(() => {
      publish('append', [chunk(3, 'text-delta', ' live')])
      // An early old-text read must not consume the new provenance marker.
      expect(baseline.readBlock(source(), 'old😀').initialText).toBe('old😀')
      publish('append', [chunk(4, 'text-delta', ' tail')])
      rendered = 'old😀 live tail'
    })
    expect(view.container.textContent).toBe('old😀|true')
    expect(baseline.readBlock(source(), rendered).initialText).toBe('old😀')
  })

  it('freezes observed and disabled-period content in place without rescanning history', () => {
    const { baseline, events, publish } = fixture('open', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'old')])
    publish('append', [chunk(3, 'text-delta', '+live')])
    expect(baseline.readBlock(source(), 'old+live')).toMatchObject({ initialText: 'old', animate: true })

    const snapshot = vi.spyOn(events, 'getSnapshot')
    snapshot.mockClear()
    baseline.setPlaybackActive(false)
    expect(snapshot).not.toHaveBeenCalled()
    expect(baseline.readBlock(source(), 'old+live')).toMatchObject({ initialText: 'old+live', animate: false })
    expect(baseline.isLiveSeq(3)).toBe(false)

    publish('append', [chunk(4, 'text-delta', '+while-disabled')])
    expect(baseline.readBlock(source(), 'old+live+while-disabled'))
      .toMatchObject({ initialText: 'old+live+while-disabled', animate: false })

    baseline.setPlaybackActive(true)
    expect(baseline.readBlock(source(), 'old+live+while-disabled'))
      .toMatchObject({ initialText: 'old+live+while-disabled', animate: false })
    publish('append', [chunk(5, 'text-delta', '+new-live')])
    expect(baseline.readBlock(source(), 'old+live+while-disabled+new-live'))
      .toMatchObject({ initialText: 'old+live+while-disabled', animate: true })
  })

  it('checks live provenance without materializing the historical text prefix', () => {
    const { baseline, publish } = fixture('open', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'old')])
    expect(baseline.isAnimatedBlock(source())).toBe(false)
    publish('append', [chunk(3, 'text-delta', '+live')])
    expect(baseline.isAnimatedBlock(source())).toBe(true)
    expect(baseline.readBlock(source(), 'old+live')).toMatchObject({ initialText: 'old', animate: true })
  })

  it.each(['text', 'reasoning'])('ingests continuing live %s deltas without publishing unchanged entry baselines', (kind: string) => {
    const delta = `${kind}-delta`
    const { baseline, publish } = fixture('open', [chunk(1, 'block-start', '', 0, 'attempt-a', kind), chunk(2, delta, 'old')])
    const listener = vi.fn()
    disposers.push(baseline.subscribe(listener))
    publish('append', [chunk(3, delta, '+live')])
    expect(listener).toHaveBeenCalledTimes(1)
    const first = baseline.readBlock(source(), 'old+live')
    const revision = baseline.getSnapshot()
    listener.mockClear()

    publish('append', [chunk(4, delta, '+tail'), chunk(5, delta, '😀')])
    expect(listener).not.toHaveBeenCalled()
    expect(baseline.getSnapshot()).toBe(revision)
    expect(baseline.readBlock(source(), 'old+live+tail😀')).toEqual(first)
    expect(baseline.isLiveSeq(5)).toBe(true)

    // A correcting block-end notifies presentation subscribers, but cannot
    // make unknown replacement text an already displayed historical prefix.
    publish('append', [finalChunk(6, 'corrected', kind)])
    expect(listener).toHaveBeenCalledTimes(1)
    expect(baseline.readBlock(source(), 'corrected').initialText).toBe('')
  })

  describe.each(['text', 'reasoning'])('live %s final snapshots', (kind: string) => {
    it.each([
      ['partial', 'partial with an authoritative tail'],
      ['an overlong partial', 'short final'],
      ['same length', 'replacement'],
      ['', 'snapshot without deltas'],
    ])('keeps delta %j and final %j queued before the first body read', (delta: string, final: string) => {
      const { baseline, publish } = fixture()
      publish('append', [chunk(1, 'block-start', '', 0, 'attempt-a', kind), chunk(2, `${kind}-delta`, delta)])
      // Auto expansion can publish the final body before any intermediate read.
      publish('append', [finalChunk(3, final, kind)])
      expect(baseline.readBlock(source(), final)).toMatchObject({ initialText: '', animate: true })
      expect(baseline.isAnimatedBlock(source())).toBe(true)
    })

    it('preserves only the confirmed historical prefix when a snapshot corrects the live tail', () => {
      const { baseline, publish } = fixture('open', [
        chunk(1, 'block-start', '', 0, 'attempt-a', kind), chunk(2, `${kind}-delta`, 'old😀'),
      ])
      publish('append', [chunk(3, `${kind}-delta`, ' pending')])
      const before = baseline.readBlock(source(), 'old😀 pending')
      publish('append', [finalChunk(4, 'old😀 corrected live tail', kind)])
      expect(baseline.readBlock(source(), 'old😀 corrected live tail'))
        .toMatchObject({ initialText: 'old😀', animate: true, generation: before.generation })
    })

    it('hydrates the historical prefix when the first live packet is the final snapshot', () => {
      const { baseline, publish } = fixture('open', [
        chunk(1, 'block-start', '', 0, 'attempt-a', kind), chunk(2, `${kind}-delta`, 'old😀'),
      ])
      publish('append', [finalChunk(3, 'old😀 final-only tail', kind)])
      expect(baseline.readBlock(source(), 'old😀 final-only tail')).toMatchObject({ initialText: 'old😀', animate: true })
      // A shorter stale publication is still a confirmed prefix, not a reset.
      expect(baseline.readBlock(source(), 'old')).toMatchObject({ initialText: 'old', animate: true })
      expect(baseline.readBlock(source(), 'old😀 final-only tail').initialText).toBe('old😀')
    })

    it.each(['\n\n', '\r\n\r\n'])('retains history when the first final packet trims %j, before or after a body read', (ending: string) => {
      for (const readBeforeFinal of [false, true]) {
        const historical = `body${ending}`
        const { baseline, publish } = fixture('open', [
          chunk(1, 'block-start', '', 0, 'attempt-a', kind), chunk(2, `${kind}-delta`, historical),
        ])
        if (readBeforeFinal) {
          expect(baseline.readBlock(source(), historical)).toMatchObject({ initialText: historical, animate: false })
        }
        publish('append', [finalChunk(3, 'body', kind)])
        const final = baseline.readBlock(source(), 'body')
        expect(final).toMatchObject({ initialText: 'body', animate: true })
        const requestFrame = vi.fn(() => 1)
        const playback = new SessionPlayback({ requestFrame, cancelFrame: () => {} })
        disposers.push(() => playback.dispose())
        playback.upsert('owner', [{ id: 'body', order: [1], text: 'body', sealed: true,
          generation: final.generation, baselineChars: Array.from(final.initialText).length }], final.animate)
        expect(playback.readCurrent('body')).toEqual({ text: 'body', entered: true, pending: false })
        expect(requestFrame).not.toHaveBeenCalled()
        // A stale pre-final publication must neither restore the removed newlines
        // nor erase the surviving historical prefix for the next live packet.
        expect(baseline.readBlock(source(), historical)).toEqual(final)
        publish('append', [chunk(4, `${kind}-delta`, '+live')])
        expect(baseline.readBlock(source(), 'body+live')).toEqual(final)
      }
    })

    it('does not promote a live suffix when the final snapshot trims its newlines', () => {
      for (const ending of ['\n\n', '\r\n\r\n']) {
        const { baseline, publish } = fixture('open', [
          chunk(1, 'block-start', '', 0, 'attempt-a', kind), chunk(2, `${kind}-delta`, 'body'),
        ])
        publish('append', [chunk(3, `${kind}-delta`, ` live${ending}`)])
        expect(baseline.readBlock(source(), `body live${ending}`).initialText).toBe('body')
        publish('append', [finalChunk(4, 'body live', kind)])
        expect(baseline.readBlock(source(), 'body live')).toMatchObject({ initialText: 'body', animate: true })
      }
    })

    it('rejects final snapshots that remove body text, spaces, or a bare carriage return', () => {
      for (const [historical, final] of [
        ['body removed\n\n', 'body'],
        ['body\n\n', 'copy'],
        ['body \n', 'body'],
        ['body\n \n', 'body'],
        ['body\r', 'body'],
        ['body\r\r\n', 'body'],
      ] as const) {
        const { baseline, publish } = fixture('open', [
          chunk(1, 'block-start', '', 0, 'attempt-a', kind), chunk(2, `${kind}-delta`, historical),
        ])
        publish('append', [finalChunk(3, final, kind)])
        expect(baseline.readBlock(source(), final)).toMatchObject({ initialText: '', animate: true })
      }
    })

    it('does not borrow matching newline-trimmed history for a new attempt', () => {
      const { baseline, publish } = fixture('open', [
        chunk(1, 'block-start', '', 0, 'attempt-a', kind), chunk(2, `${kind}-delta`, 'body\n\n'),
      ])
      publish('append', [chunk(3, 'block-start', '', 0, 'attempt-b', kind),
        chunk(4, `${kind}-delta`, 'body\n\n', 0, 'attempt-b')])
      publish('append', [finalChunk(5, 'body', kind, 'attempt-b')])
      expect(baseline.readBlock(source(3, 0, 'attempt-b'), 'body')).toMatchObject({ initialText: '', animate: true })
    })

    it.each(['old pending', 'old pending with a tail'])('does not borrow an unrelated same-source prefix from %j', (partial: string) => {
      const { baseline, publish } = fixture('open', [
        chunk(1, 'block-start', '', 0, 'attempt-a', kind), chunk(2, `${kind}-delta`, 'old'),
      ])
      publish('append', [chunk(3, `${kind}-delta`, partial.slice(3))])
      const final = 'new pending'
      // Both a durable publication without block-end and block-end must prove
      // the frozen prefix instead of slicing replacement content by old length.
      expect(baseline.readBlock(source(), final)).toMatchObject({ initialText: '', animate: true })
      publish('append', [finalChunk(4, final, kind)])
      expect(baseline.readBlock(source(), final)).toMatchObject({ initialText: '', animate: true })
    })
  })

  it('keeps unread live and disabled-period content frozen across a correcting final snapshot', () => {
    const { baseline, publish } = fixture('open', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'old')])
    publish('append', [chunk(3, 'text-delta', '+live')])
    baseline.setPlaybackActive(false)
    publish('append', [chunk(4, 'text-delta', '+disabled')])
    baseline.setPlaybackActive(true)
    publish('append', [finalChunk(5, 'old+live+disabled+final')])
    expect(baseline.readBlock(source(), 'old+live+disabled+final'))
      .toMatchObject({ initialText: 'old+live+disabled', animate: true })
    publish('append', [finalChunk(6, 'replacement')])
    expect(baseline.readBlock(source(), 'replacement')).toMatchObject({ initialText: '', animate: true })
  })

  it('adopts a final snapshot received while playback is disabled before a later live suffix', () => {
    const { baseline, publish } = fixture()
    publish('append', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'pending')])
    baseline.setPlaybackActive(false)
    publish('append', [finalChunk(3, 'corrected while disabled')])
    baseline.setPlaybackActive(true)
    publish('append', [chunk(4, 'text-delta', '+live')])
    expect(baseline.readBlock(source(), 'corrected while disabled+live'))
      .toMatchObject({ initialText: 'corrected while disabled', animate: true })
  })

  it('publishes prepend, settlement, replacement, and binding changes after quiet live packets', () => {
    const { baseline, publish, bind } = fixture()
    const listener = vi.fn()
    disposers.push(baseline.subscribe(listener))
    publish('append', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'live')])
    listener.mockClear()
    publish('append', [chunk(3, 'text-delta', ' tail')])
    expect(listener).not.toHaveBeenCalled()
    publish('prepend', [chunk(-2, 'block-start', '', 0, 'older'), chunk(-1, 'text-delta', 'history', 0, 'older')])
    publish('settle-assistant')
    publish('replace', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'replacement')])
    expect(listener).toHaveBeenCalledTimes(3)
    expect(baseline.readBlock(source(), 'replacement')).toMatchObject({ initialText: 'replacement', animate: false })
    bind(undefined)
    expect(baseline.readBlock(source(), 'unbound').animate).toBe(false)
    expect(listener).toHaveBeenCalledTimes(4)
  })

  it('accepts an open empty session as ready without a timer', () => {
    const { baseline, publish } = fixture('open')
    publish('append', [chunk(10, 'block-start'), chunk(11, 'text-delta', 'new')])
    expect(baseline.readBlock(source(10), 'new')).toMatchObject({ initialText: '', animate: true })
  })

  it('keeps prepended history static without swallowing the live tail', () => {
    const { baseline, publish } = fixture('open', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'old')])
    publish('append', [chunk(3, 'text-delta', ' live')])
    const tail = baseline.readBlock(source(), 'old live')
    publish('prepend', [chunk(-2, 'block-start', '', 0, 'older'), chunk(-1, 'text-delta', 'history', 0, 'older')])
    expect(baseline.readBlock(source(-2, 0, 'older'), 'history')).toMatchObject({ initialText: 'history', animate: false })
    expect(baseline.readBlock(source(), 'old live')).toEqual(tail)
    expect(baseline.isLiveSeq(-1)).toBe(false)
    expect(baseline.isLiveSeq(3)).toBe(true)
  })

  it('distinguishes attempts, sparse wire blocks, and restarted wire generations', () => {
    const { baseline, publish } = fixture()
    publish('append', [chunk(1, 'block-start', '', 7), chunk(2, 'text-delta', 'one', 7)])
    const first = baseline.readBlock(source(1, 7), 'one')
    expect(first).toMatchObject({ initialText: '', animate: true })
    expect(baseline.readBlock(source(1, 0), 'one').animate).toBe(false)
    publish('append', [chunk(3, 'block-start', '', 7, 'attempt-b'), chunk(4, 'text-delta', 'two', 7, 'attempt-b')])
    const second = baseline.readBlock(source(3, 7, 'attempt-b'), 'two')
    expect(second.animate).toBe(true)
    expect(second.generation).not.toBe(first.generation)
    publish('append', [chunk(5, 'block-start', '', 7, 'attempt-b'), chunk(6, 'text-delta', 'three', 7, 'attempt-b')])
    expect(baseline.readBlock(source(3, 7, 'attempt-b'), 'three').animate).toBe(false)
    expect(baseline.readBlock(source(5, 7, 'attempt-b'), 'three').generation).not.toBe(second.generation)
  })

  it('keeps same-source regroup reads stable and durable settlement preserves the pending suffix', () => {
    const { baseline, publish } = fixture('open', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'old')])
    publish('append', [chunk(3, 'text-delta', ' pending')])
    const first = baseline.readBlock(source(), 'old pending')
    expect(baseline.readBlock(source(), 'old pending')).toEqual(first)
    publish('settle-assistant')
    expect(baseline.readBlock(source(), 'old pending')).toEqual(first)
    // Durable settlement may contain an authoritative tail not seen in deltas.
    expect(baseline.readBlock(source(), 'old pending final')).toMatchObject({ initialText: 'old', animate: true })
  })

  it('maps sparse retired blocks without rendering live nodes, retaining each historical prefix', () => {
    const { baseline, events, publish } = fixture('open', [
      chunk(1, 'block-start', '', 3, 'attempt-a', 'reasoning'),
      chunk(2, 'reasoning-delta', 'old thought', 3),
      chunk(3, 'block-start', '', 8), chunk(4, 'text-delta', 'old answer', 8),
    ])
    publish('append', [chunk(5, 'reasoning-delta', ' new thought', 3), chunk(6, 'text-delta', ' new answer', 8)])
    const previous = events.getSnapshot()
    const entry: Entry = { type: 'event', event: { type: 'assistant/message', surfaceOp: 'append', seq: 7,
      data: { turn: 1, step: 0, message: { content: [{ type: 'reasoning', text: 'old thought new thought' },
        { type: 'text', text: 'old answer new answer' }] } } } }
    events.set({ entries: [entry], revision: previous.revision + 1,
      change: { kind: 'settle-assistant', attemptId: 'attempt-a', entry } })
    const thought = baseline.settledBlock(1, 0, 7, 0, 'reasoning')!
    const answer = baseline.settledBlock(1, 0, 7, 1, 'text')!
    expect(thought).toEqual(source(1, 3))
    expect(answer).toEqual(source(3, 8))
    expect(baseline.readBlock(thought, 'old thought new thought')).toMatchObject({ initialText: 'old thought', animate: true })
    expect(baseline.readBlock(answer, 'old answer new answer')).toMatchObject({ initialText: 'old answer', animate: true })
    expect(baseline.settledBlock(1, 0, 7, 0, 'text')).toBeUndefined()
    expect(baseline.settledBlock(1, 0, 8, 0, 'reasoning')).toBeUndefined()
    baseline.setPlaybackActive(false)
    baseline.setPlaybackActive(true)
    expect(baseline.settledBlock(1, 0, 7, 1, 'text')).toEqual(answer)
    expect(baseline.readBlock(answer, 'old answer new answer'))
      .toMatchObject({ initialText: 'old answer new answer', animate: false })
    publish('replace', [entry])
    expect(baseline.settledBlock(1, 0, 7, 0, 'reasoning')).toBeUndefined()
  })

  it('invalidates old animation generations on an explicit replacement', () => {
    const { baseline, publish } = fixture()
    publish('append', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'queued')])
    const old = baseline.readBlock(source(), 'queued')
    publish('replace', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'queued')])
    const next = baseline.readBlock(source(), 'queued')
    expect(next).toMatchObject({ initialText: 'queued', animate: false })
    expect(next.generation).not.toBe(old.generation)
    expect(baseline.isLiveSeq(2)).toBe(false)
  })

  it.each(['append', 'settle-assistant'] as const)('keeps an entry-time prefix static when %s arrives without another live chunk', (kind: 'append' | 'settle-assistant') => {
    const { baseline, events, publish } = fixture('open', [
      chunk(1, 'block-start', '', 8), chunk(2, 'text-delta', 'already displayed', 8),
    ])
    const message: Entry = { type: 'event', event: { type: 'assistant/message', seq: 3, surfaceOp: 'append',
      data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'already displayed' }] } } } }
    if (kind === 'append') publish('append', [message])
    else events.set({ entries: [message], revision: events.getSnapshot().revision + 1,
      change: { kind, attemptId: 'attempt-a', entry: message } })
    const mapped = baseline.settledBlock(1, 0, 3, 0, 'text')
    expect(mapped).toEqual(source(1, 8))
    expect(baseline.readBlock(mapped!, 'already displayed')).toMatchObject({ initialText: 'already displayed', animate: false })
  })

  it.each(['assistant/attempt', 'step/start', 'step/end', 'llm/retry', 'retired-attempt'])('does not revive an entry-time attempt after %s', (boundary: string) => {
    const { baseline, events, publish } = fixture('open', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'same text')])
    const entry: Entry = { type: 'event', event: { type: boundary, seq: 3, data: { turn: 1, step: 0 } } }
    if (boundary === 'retired-attempt') events.set({ entries: [], revision: events.getSnapshot().revision + 1,
      change: { kind: 'settle-assistant', attemptId: 'attempt-a' } })
    else publish('append', [entry])
    publish('append', [{ type: 'event', event: { type: 'assistant/message', seq: 4, surfaceOp: 'append',
      data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'same text' }] } } } }])
    expect(baseline.settledBlock(1, 0, 4, 0, 'text')).toBeUndefined()
    expect(baseline.readBlock({ turn: 1, step: 0, attemptId: undefined, blockIndex: undefined, blockSeq: 4 }, 'same text'))
      .toMatchObject({ initialText: '', animate: true })
  })

  it('preserves unmounted block identities through the official successful append then retirement order', () => {
    const { baseline, events, publish } = fixture('open', [
      chunk(1, 'block-start', '', 3, 'attempt-a', 'reasoning'),
      chunk(2, 'reasoning-delta', 'old thought', 3),
    ])
    // New response starts live without requiring a read of the old thought.
    publish('append', [chunk(3, 'block-start', '', 8), chunk(4, 'text-delta', 'new answer', 8)])
    const message: Entry = { type: 'event', event: { type: 'assistant/message', seq: 5, surfaceOp: 'append',
      data: { turn: 1, step: 0, message: { content: [
        { type: 'reasoning', text: 'old thought' }, { type: 'text', text: 'new answer' },
      ] } } } }
    publish('append', [message])
    events.set({ entries: [message], revision: events.getSnapshot().revision + 1,
      change: { kind: 'settle-assistant', attemptId: 'attempt-a' } })
    const thought = baseline.settledBlock(1, 0, 5, 0, 'reasoning')!
    const answer = baseline.settledBlock(1, 0, 5, 1, 'text')!
    expect(thought).toEqual(source(1, 3))
    expect(answer).toEqual(source(3, 8))
    expect(baseline.readBlock(thought, 'old thought')).toMatchObject({ initialText: 'old thought', animate: false })
    expect(baseline.readBlock(answer, 'new answer')).toMatchObject({ initialText: '', animate: true })
    publish('append', [{ ...message, event: { ...message.event, seq: 6 } }])
    expect(baseline.settledBlock(1, 0, 6, 1, 'text')).toBeUndefined()
  })

  it('uses conservative static content for missing binding, unknown mapping and missed source revisions', () => {
    const { baseline, bind, publish } = fixture()
    expect(baseline.readBlock(source(), 'unknown')).toMatchObject({ initialText: 'unknown', animate: false })
    publish('append', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'missed')], 2)
    expect(baseline.readBlock(source(), 'missed').animate).toBe(false)
    bind(undefined)
    expect(baseline.readBlock(source(), 'unbound')).toMatchObject({ initialText: 'unbound', animate: false })
  })

  it('animates directly appended durable assistant messages only with explicit source seq proof', () => {
    const { baseline, publish } = fixture()
    publish('append', [{ type: 'event', event: { type: 'assistant/message', surfaceOp: 'append', seq: 20, data: {} } }])
    const durable = { turn: 1, step: 0, attemptId: undefined, blockIndex: undefined, blockSeq: 20 }
    expect(baseline.readBlock(durable, 'new final')).toMatchObject({ initialText: '', animate: true })
    expect(baseline.readBlock({ ...durable, blockSeq: undefined }, 'unknown').animate).toBe(false)
    expect(baseline.isLiveSeq(20.05)).toBe(false)
  })

  it('reentering a retained session starts a fresh static baseline', () => {
    const { baseline, publish } = fixture()
    publish('append', [chunk(1, 'block-start'), chunk(2, 'text-delta', 'existing')])
    expect(baseline.readBlock(source(), 'existing').animate).toBe(true)
    baseline.dispose()
    const next = createEntryBaseline('session-a')
    disposers.push(() => next.dispose())
    expect(next.readBlock(source(), 'existing')).toMatchObject({ initialText: 'existing', animate: false })
  })

  it('defers fallback source subscriptions until a row is committed and releases them after unmount', async () => {
    const { events, session } = fixture()
    // Remove the fixture observer so this test can count only fallback ownership.
    for (const dispose of disposers.splice(1).reverse()) dispose()
    const fallback = getFallbackEntryBaseline('fallback-session')!
    expect(events.listeners.size).toBe(0)
    expect(session.listeners.size).toBe(0)
    const release = fallback.retain()
    expect(events.listeners.size).toBe(1)
    expect(session.listeners.size).toBe(1)
    release()
    await act(async () => { await Promise.resolve() })
    expect(events.listeners.size).toBe(0)
    expect(session.listeners.size).toBe(0)
  })

  it('owns no subscriptions for abandoned renders and detaches after StrictMode unmount', () => {
    const { events, session } = fixture()
    // Remove the fixture observer so this test can count exactly this component's ownership.
    for (const dispose of disposers.splice(1).reverse()) dispose()
    const abandoned = createEntryBaseline('session-a')
    abandoned.readBlock(source(), 'unknown')
    expect(events.listeners.size).toBe(0)
    expect(session.listeners.size).toBe(0)
    function View() {
      const baseline = useMemo(() => createEntryBaseline('session-a'), [])
      useSyncExternalStore(baseline.subscribe, baseline.getSnapshot, baseline.getSnapshot)
      return null
    }
    const view = render(<StrictMode><View /></StrictMode>)
    expect(events.listeners.size).toBe(1)
    expect(session.listeners.size).toBe(1)
    view.unmount()
    expect(events.listeners.size).toBe(0)
    expect(session.listeners.size).toBe(0)
  })
})
