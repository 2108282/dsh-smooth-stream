import type {
  ConversationLocation, ConversationMatch, ConversationNodeDefinition, ConversationNodeDefinitionInput,
  ConversationViewDefinition, ConversationViewNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEntryBaseline } from '../src/client/entryBaseline.ts'
import { PlaybackScope } from '../src/client/sessionPlaybackReact.tsx'
import { alignStreamOrder, STREAM_ORDER_DATA_KEY, streamOrderDefinition, type StreamOrderData } from '../src/client/streamOrder.ts'

// Exercise the shipped assembler and Assistant definition, not a hand-built
// approximation of their compact blocks, settlement retirement, or replay.
interface Entry {
  readonly type: 'event' | 'transient'
  readonly event: ConversationMatch['event']
}
interface TestAssembler {
  replaceWindow(entries: readonly Entry[], hasMore: boolean): unknown
  append(entry: Entry): unknown
  settleAssistant(attemptId: string, entry?: Entry): unknown
  activateTarget(target: string): unknown
  flush(): unknown
  snapshot(target: string): unknown
}
interface TestNode extends ConversationViewNode {
  readonly anchorSeq: number
  readonly location: ConversationLocation
  readonly data: {
    readonly blocks: readonly { readonly kind: string; readonly text?: string }[]
    readonly status: 'running' | 'settled' | 'interrupted'
  }
}
const { ConversationNodeAssembler } = await vi.importActual<{
  ConversationNodeAssembler: new (
    events: { entries: () => readonly ConversationNodeDefinition[]; fallbackEntry: () => undefined },
    views: { entries: () => readonly ConversationViewDefinition[] },
  ) => TestAssembler
}>('@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembler.ts')
const { assistantDefinition } = await vi.importActual<{ assistantDefinition: ConversationNodeDefinition }>(
  '@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/assistant.ts')

function entry(type: string, seq: number, data: unknown, extras: Record<string, unknown> = {}): Entry {
  return {
    type: type === 'assistant/live-chunk' ? 'transient' : 'event',
    event: { type, seq, time: seq * 1000, data, ...extras } as ConversationMatch['event'],
  }
}
function chunk(seq: number, value: Record<string, unknown>, attemptId = 'attempt-a', step = 1): Entry {
  return entry('assistant/live-chunk', seq, { turn: 1, step, attemptId, chunk: value })
}
function message(seq: number, content: unknown[], interrupted = false, surfaceOp = 'append'): Entry {
  return entry('assistant/message', seq, {
    turn: 1, step: 1, message: { role: 'assistant', content }, stream: [],
    ...(interrupted ? { interrupted: true } : {}),
  }, { surfaceOp })
}
function definition(input = streamOrderDefinition()): ConversationNodeDefinition {
  // The production registration accepts function or keyed-table handlers. This
  // definition uses the function form; keep the test registry's types canonical.
  return input as unknown as ConversationNodeDefinition
}
function fixture(initial: readonly Entry[] = []) {
  let nodes: readonly ConversationViewNode[] = []
  const view: ConversationViewDefinition = {
    target: 'chat',
    create: () => ({
      empty: [],
      replace: input => { nodes = input.nodes; return nodes },
      apply: input => {
        const changed = new Map(nodes.map(node => [node.key, node]))
        for (const node of input.upserts) changed.set(node.key, node)
        nodes = [...changed.values()]
        return nodes
      },
    }),
  }
  const order = definition()
  const assembler = new ConversationNodeAssembler({
    entries: () => [order, assistantDefinition], fallbackEntry: () => undefined,
  }, { entries: () => [view] })
  const prefix = [entry('turn/start', 1, { turn: 1 }), entry('step/start', 2, { turn: 1, step: 1 })]
  assembler.replaceWindow([...prefix, ...initial], false)
  assembler.activateTarget('chat')
  assembler.flush()
  const node = (): TestNode => {
    const found = (assembler.snapshot('chat') as readonly TestNode[]).find(candidate => candidate.kind === 'assistant-step')
    if (found === undefined) throw new Error('expected official Assistant node')
    return found
  }
  const data = (): StreamOrderData => {
    const location = node().location
    const found = location.kind === 'step' ? location.step.data.get(STREAM_ORDER_DATA_KEY) : undefined
    if (found === undefined) throw new Error('expected Step-scoped stream order data')
    return found
  }
  return {
    assembler, prefix, node, data,
    append: (next: Entry) => { assembler.append(next); assembler.flush() },
    aligned: () => alignStreamOrder(data(), node().data.blocks, node().data.status),
  }
}

describe('stream order Conversation metadata', () => {
  it('does not reuse a settled attempt for a second durable message of the same shape', () => {
    const f = fixture([chunk(3, { type: 'text-delta', index: 8, text: 'first' })])
    f.append(message(10, [{ type: 'text', text: 'first' }]))
    expect(f.aligned().blockSeqs).toEqual([3])
    const first = f.data()
    f.append(message(20, [{ type: 'text', text: 'first plus a different message' }]))
    expect(f.aligned().blockSeqs).toEqual([20])
    expect(f.aligned().blockIndices).toEqual([undefined])
    expect(f.aligned().attemptId).toBeUndefined()
    expect(f.data().blockSeqs.size).toBe(0)
    expect(first.blockSeqs.get(8)).toBe(3)
  })

  it('maps sparse/out-of-order raw wire indices to the official compact blocks', () => {
    const f = fixture([chunk(2.5, { type: 'text-delta', index: 8, text: 'response' })])
    const open = f.data()
    expect(f.node().data.blocks).toEqual([{ kind: 'text', text: 'response' }])
    expect(f.aligned().blockIndices).toEqual([8])
    expect(f.aligned().blockSeqs).toEqual([2.5])
    expect(f.aligned().sealedBlocks).toEqual([false])
    f.append(chunk(2.6, { type: 'block-end', index: 8, block: { type: 'text', text: 'response' } }))
    const sealed = f.data()
    expect(sealed.blockSeqs).toBe(open.blockSeqs)
    expect(sealed.revision).toBe(open.revision)
    f.append(chunk(2.7, { type: 'reasoning-delta', index: 3, text: 'thought' }))
    expect(f.node().data.blocks.map(block => block.kind)).toEqual(['reasoning', 'text'])
    expect(f.aligned().blockIndices).toEqual([3, 8])
    expect(f.aligned().blockSeqs).toEqual([2.7, 2.5])
    expect(f.aligned().sealedBlocks).toEqual([false, true])
    expect(open.sealedBlocks.has(8)).toBe(false)
    expect(sealed.blockIndices).toEqual([8])
    expect(sealed.sealedBlocks.has(8)).toBe(true)
  })

  it('never infers a seal from a later block, finish/usage, or elapsed silence', () => {
    vi.useFakeTimers()
    try {
      const f = fixture([chunk(2.5, { type: 'text-delta', index: 0, text: 'first' })])
      f.append(chunk(2.6, { type: 'reasoning-delta', index: 4, text: 'later' }))
      const before = f.data()
      f.append(chunk(2.7, { type: 'finish', reason: 'stop' }))
      f.append(chunk(2.8, { type: 'usage', usage: {} }))
      vi.advanceTimersByTime(60_000)
      expect(f.data()).toBe(before)
      expect(f.aligned().sealedBlocks).toEqual([false, false])
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves metadata/maps/revision identity across ordinary token deltas', () => {
    const f = fixture([chunk(2.5, { type: 'block-start', index: 7, blockType: 'text' })])
    f.append(chunk(2.6, { type: 'text-delta', index: 7, text: 'first' }))
    const before = f.data()
    for (let index = 1; index <= 100; index++) {
      f.append(chunk(2.6 + index / 1000, { type: 'text-delta', index: 7, text: '.' }))
    }
    expect(f.data()).toBe(before)
    expect(f.aligned().blockSeqs).toEqual([2.5])
    expect(f.aligned().sealedBlocks).toEqual([false])
  })

  it('opens a reused index only on explicit replacement and issues a fresh revision', () => {
    const f = fixture([chunk(2.5, { type: 'block-end', index: 7, block: { type: 'text', text: 'old' } })])
    const old = f.data()
    f.append(chunk(2.6, { type: 'block-start', index: 7, blockType: 'text' }))
    expect(f.data().revision).not.toBe(old.revision)
    expect(f.data().revision.reason).toBe('block-reset')
    expect(f.aligned().sealedBlocks).toEqual([false])
    expect(f.aligned().blockSeqs).toEqual([2.6])
    expect(old.sealedBlocks.has(7)).toBe(true)
  })

  it('drops all prior-attempt seals/indices when the live attempt changes', () => {
    const f = fixture([chunk(2.5, { type: 'block-end', index: 7, block: { type: 'text', text: 'failed' } })])
    const before = f.data()
    // The actual controller retires attempt-a first. Direct event updates must
    // still not let its raw index 7 seal attempt-b's index 0.
    f.append(chunk(2.6, { type: 'text-delta', index: 0, text: 'retry' }, 'attempt-b'))
    expect(f.data().attemptId).toBe('attempt-b')
    expect(f.data().revision).not.toBe(before.revision)
    expect([...f.data().blockSeqs]).toEqual([[0, 2.6]])
    expect([...f.data().sealedBlocks]).toEqual([])
  })

  it('follows the official llm/retry reset and clears the abandoned block frontier', () => {
    const f = fixture([chunk(2.5, { type: 'block-end', index: 5, block: { type: 'text', text: 'failed' } })])
    const before = f.data()
    f.append(entry('llm/retry', 3, { turn: 1, step: 1 }))
    expect(f.node().data.blocks).toEqual([])
    expect(f.data().revision.reason).toBe('retry')
    expect(f.data().revision).not.toBe(before.revision)
    expect(f.data().attemptId).toBeUndefined()
    f.append(chunk(3.5, { type: 'text-delta', index: 0, text: 'new' }, 'attempt-b'))
    expect(f.aligned().blockIndices).toEqual([0])
    expect(f.aligned().sealedBlocks).toEqual([false])
  })

  it('uses actual attempt settlement retirement/replay without replaying its embedded failed stream', () => {
    const f = fixture([chunk(2.5, { type: 'block-end', index: 5, block: { type: 'text', text: 'failed' } })])
    const before = f.data()
    f.assembler.settleAssistant('attempt-a', entry('assistant/attempt', 3, {
      turn: 1, step: 1, stream: [{ type: 'text-chunks', time0: 1, index: 5, dt: [], texts: ['failed'] }],
    }))
    f.assembler.flush()
    expect(f.node().data.blocks).toEqual([])
    expect(f.data().revision).not.toBe(before.revision)
    expect(f.data().revision.reason).toBe('settlement')
    expect(f.data().settled).toBe(false)
    expect(f.data().blockSeqs.size).toBe(0)
    expect(f.data().sealedBlocks.size).toBe(0)
  })

  it('clears an abandoned attempt when the official controller retires it without settlement', () => {
    const f = fixture([chunk(2.5, { type: 'block-end', index: 5, block: { type: 'text', text: 'abandoned' } })])
    const before = f.data()
    f.assembler.settleAssistant('attempt-a')
    f.assembler.flush()
    expect(f.node().data.blocks).toEqual([])
    expect(f.data().revision).not.toBe(before.revision)
    expect(f.data().blockSeqs.size).toBe(0)
    expect(f.data().sealedBlocks.size).toBe(0)
  })

  it('gets a new revision and reconstructs only current evidence on rebaseline', () => {
    const live = chunk(2.5, { type: 'text-delta', index: 5, text: 'current' })
    const f = fixture([live, chunk(2.6, { type: 'block-end', index: 5, block: { type: 'text', text: 'current' } })])
    const before = f.data()
    f.assembler.replaceWindow([...f.prefix, live], false)
    f.assembler.flush()
    expect(f.data().attemptId).toBe(before.attemptId)
    expect(f.data().revision).not.toBe(before.revision)
    expect(f.aligned().sealedBlocks).toEqual([false])
    expect(before.sealedBlocks.has(5)).toBe(true)
  })

  it('uses durable message settlement as a seal fallback, preserving valid sparse order', () => {
    const f = fixture([
      chunk(2.5, { type: 'reasoning-delta', index: 3, text: 'thought' }),
      chunk(2.6, { type: 'text-delta', index: 8, text: 'answer' }),
    ])
    const before = f.data()
    f.append(message(3, [{ type: 'reasoning', text: 'thought' }, { type: 'text', text: 'answer' }]))
    expect(f.aligned().sealedBlocks).toEqual([true, true])
    expect(f.aligned().blockIndices).toEqual([3, 8])
    expect(f.aligned().blockSeqs).toEqual([2.5, 2.6])
    expect(f.data().revision).toBe(before.revision)
    expect(before.settled).toBe(false)
  })

  it('does not misattach raw seals when an interrupted settlement drops Tool calls', () => {
    const f = fixture([
      chunk(2.5, { type: 'tool-call-delta', index: 2, id: 'not-dispatched', argumentsDelta: '', name: 'tool' }),
      chunk(2.6, { type: 'text-delta', index: 8, text: 'prefix' }),
    ])
    f.assembler.settleAssistant('attempt-a', message(3, [{ type: 'text', text: 'prefix' }], true))
    f.assembler.flush()
    expect(f.node().data.status).toBe('interrupted')
    expect(f.aligned().blockIndices).toEqual([undefined])
    expect(f.aligned().blockSeqs).toEqual([3])
    expect(f.aligned().sealedBlocks).toEqual([true])
  })

  it('supports settled-only history and explicit closed-boundary interrupted fallback', () => {
    const history = fixture([message(3, [{ type: 'text', text: 'historical' }])])
    expect(history.aligned().sealedBlocks).toEqual([true])
    expect(history.aligned().blockSeqs).toEqual([3])
    const interrupted = fixture([chunk(2.5, { type: 'text-delta', index: 8, text: 'prefix' })])
    interrupted.append(entry('step/end', 3, { turn: 1, step: 1 }))
    expect(interrupted.node().data.status).toBe('interrupted')
    expect(interrupted.data().settled).toBe(false)
    expect(interrupted.aligned().sealedBlocks).toEqual([true])
  })

  it('keeps a missing or mismatched running projection unsealed and allows final status fallback', () => {
    const blocks = [{ kind: 'text' }, { kind: 'reasoning' }]
    expect(alignStreamOrder(undefined, blocks).sealedBlocks).toEqual([false, false])
    expect(alignStreamOrder(undefined, blocks, 'settled').sealedBlocks).toEqual([true, true])
    const f = fixture([chunk(2.5, { type: 'block-end', index: 5, block: { type: 'text', text: 'one' } })])
    expect(alignStreamOrder(f.data(), blocks).blockSeqs).toEqual([undefined, undefined])
    expect(alignStreamOrder(f.data(), blocks).sealedBlocks).toEqual([false, false])
  })

  it('ignores non-append Assistant surface updates like the official definition', () => {
    const input: ConversationNodeDefinitionInput<unknown> = definition()
    expect(typeof input.match).toBe('function')
    if (typeof input.match !== 'function') throw new Error('expected match function')
    expect(input.match(message(3, [{ type: 'text', text: 'reset surface' }], false, 'replace').event)).toBeNull()
  })
})

const scopes: PlaybackScope[] = []
afterEach(() => {
  for (const scope of scopes.splice(0)) { scope.playback.dispose(); scope.baseline.dispose() }
  vi.unstubAllGlobals()
})
function playbackScope(): PlaybackScope {
  const scope = new PlaybackScope(createEntryBaseline('block-identity'))
  scopes.push(scope)
  return scope
}
function sourceNode(node: TestNode, withoutMetadata = false): ChatNode {
  const source = node as unknown as ChatNode
  if (!withoutMetadata || source.location.kind !== 'step') return source
  return { ...source, location: { ...source.location, step: { ...source.location.step, data: new Map() } } } as unknown as ChatNode
}

describe('playback block identity', () => {
  it.each(['prefix', 'identical', 'different', 'empty'] as const)('does not inherit an earlier durable identity for %s text', (shape: 'prefix' | 'identical' | 'different' | 'empty') => {
    const firstText = shape === 'empty' ? '' : 'first'
    const nextText = shape === 'identical' ? firstText : shape === 'different' ? 'other' : `${firstText} next`
    const f = fixture([message(10, [{ type: 'text', text: firstText }])])
    const warm = playbackScope()
    const first = warm.blocks(sourceNode(f.node()))[0]!
    f.append(message(20, [{ type: 'text', text: nextText }]))
    const next = warm.blocks(sourceNode(f.node()))[0]!
    const cold = playbackScope().blocks(sourceNode(f.node()))[0]!
    expect(next).toEqual(cold)
    expect(next.seq).toBe(20)
    expect(next.generation).not.toBe(first.generation)
  })

  it.each([false, true])('keeps a later reply behind the tool in the real playback queue (warm: %s)', async (warm: boolean) => {
    vi.stubGlobal('performance', { now: () => 0 })
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const f = fixture([message(10, [{ type: 'text', text: 'first' }])])
    const scope = playbackScope()
    if (warm) scope.blocks(sourceNode(f.node()))
    f.append(message(20, [{ type: 'text', text: 'first and a different message' }]))
    const block = scope.blocks(sourceNode(f.node()))[0]!
    scope.playback.upsert('owner', [
      { id: 'reply', order: [block.seq], text: 'first and a different message', generation: block.generation, sealed: true },
      { id: 'tool', order: [15], text: '', sealed: true, awaitPresentation: true },
    ], true)
    await Promise.resolve()
    // Empty atomic entry is synchronous; its presentation acknowledgement, not
    // an animation frame, holds the later reply behind the real tool barrier.
    expect(scope.playback.readCurrent('tool')).toMatchObject({ entered: true, pending: true })
    expect(scope.playback.readCurrent('reply')).toMatchObject({ entered: false, text: '' })
  })

  it('keeps the same durable identity when the native node is republished without metadata', () => {
    const f = fixture([message(10, [{ type: 'text', text: 'same message' }])])
    const scope = playbackScope()
    const node = sourceNode(f.node(), true)
    const first = scope.blocks(node)
    expect(scope.blocks({ ...node })).toEqual(first)
  })

  it('uses the durable event instead of a retained live row anchor when metadata is absent', () => {
    const f = fixture([chunk(3, { type: 'text-delta', index: 8, text: 'first' })])
    f.append(message(10, [{ type: 'text', text: 'first' }]))
    expect(f.node().anchorSeq).toBe(3)
    const identity = playbackScope().blocks(sourceNode(f.node(), true))[0]!
    expect(identity.seq).toBe(10)
    expect(identity.attemptId).toBeUndefined()
  })

  it('does not keep an earlier live attempt on a later independent durable message', () => {
    const f = fixture([chunk(3, { type: 'text-delta', index: 8, text: 'first' })])
    const scope = playbackScope()
    scope.blocks(sourceNode(f.node()))
    f.append(message(10, [{ type: 'text', text: 'first' }]))
    const first = scope.blocks(sourceNode(f.node()))[0]!
    expect(first.seq).toBe(3)
    f.append(message(20, [{ type: 'text', text: 'first plus a different message' }]))
    const next = scope.blocks(sourceNode(f.node()))[0]!
    expect(next.seq).toBe(20)
    expect(next.attemptId).toBeUndefined()
    expect(next.generation).not.toBe(first.generation)
    expect(next).toEqual(playbackScope().blocks(sourceNode(f.node()))[0])
  })

  it('resets the dense playback ledger for a new same-prefix durable message', async () => {
    let time = 0
    let frameId = 0
    const frames = new Map<number, FrameRequestCallback>()
    vi.stubGlobal('performance', { now: () => time })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
    const answer = 'shared prefix '.repeat(30)
    const f = fixture([message(10, [{ type: 'text', text: answer }])])
    const scope = playbackScope()
    const publish = () => {
      const block = scope.blocks(sourceNode(f.node()))[0]!
      const id = JSON.stringify([f.node().key, block.key])
      const text = f.node().data.blocks[0]!.text!
      scope.playback.upsert('owner', [{ id, order: [block.seq], generation: block.generation, text, sealed: true }], true)
      return id
    }
    const id = publish()
    for (let index = 0; index < 8; index++) {
      await Promise.resolve()
      time += 16
      const batch = [...frames.values()]
      frames.clear()
      for (const callback of batch) callback(time)
    }
    const prefix = scope.playback.read(id).text
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(answer.length)
    f.append(message(20, [{ type: 'text', text: `${answer} new message` }]))
    expect(publish()).toBe(id)
    await Promise.resolve()
    await Promise.resolve()
    expect(scope.playback.read(id)).toMatchObject({ text: '', entered: false, pending: true })
  })
})
