import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { DOMSelector } from '@asamuzakjp/dom-selector'
import { transform, type Selector } from 'lightningcss'
import { DisclosureRow, MarkdownDelegateProvider, MarkdownText, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  createElement, Fragment, memo, StrictMode, Suspense, useRef, useState, useSyncExternalStore,
  type ComponentType, type ReactElement, type ReactNode,
} from 'react'
import type { AssistantBlock, ChatConversationViewNode, ChatFlowSlotProps, ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  ConversationGroupData, ConversationMatch, ConversationNodeDefinition, ConversationViewDefinition, ConversationViewNode, GroupSnapshot,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlaybackScope, SessionPlaybackFlow, SessionPlaybackNode, useSessionPlayback } from '../src/client/sessionPlaybackReact.tsx'
import { SessionPlayback } from '../src/client/sessionPlayback.ts'
import { installEntryBaselineSource, type EntryBaselineBinding, type EntryBaselineWindow } from '../src/client/entryBaseline.ts'
import * as followHost from '../src/client/FollowHost.tsx'
import type { SettingsSource } from '../src/client/flowPresentationAdapter.tsx'
import { apply, inject } from '../src/client/index.ts'
import { reasoningSummary, visibleReasoningText } from '../src/client/reasoningPlayback.ts'
import { debugRuntime } from '../src/client/debugRuntime.ts'
import { DEFAULT_STREAM_SETTINGS, type StreamSettings } from '../src/settings.ts'
import { STREAM_ORDER_DATA_KEY, streamOrderDefinition, type StreamOrderData } from '../src/client/streamOrder.ts'
import projectionCss from '../src/client/SessionPlaybackAssistant.module.css'
import nativeChatCss from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatView.module.css'
import nativeGroupCss from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatGroupSeat.module.css'

type SourceNode = ChatConversationViewNode
type AssistantOwner = ChatNodeViewProps<'assistant-step'>
type Entry = ChatFlowSlotProps['entries'][number]
type Group = GroupSnapshot<ConversationGroupData<'chat'>>
type ProbeOwner = AssistantOwner & {
  children?: ReactNode
  renderSlot: (name: string, props: Record<string, unknown>) => ReactNode
}

let frames: Map<number, FrameRequestCallback>
let timestamp: number
let nextFrame: number
const baselineDisposers: (() => void)[] = []

beforeEach(() => {
  frames = new Map()
  timestamp = 0
  nextFrame = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
  vi.stubGlobal('performance', { now: () => timestamp })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
})

afterEach(async () => {
  cleanup()
  if (debugRuntime.diagnosticsActive()) debugRuntime.stopDiagnostics()
  await Promise.resolve()
  for (const dispose of baselineDisposers.splice(0).reverse()) dispose()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function paint(count = 1): Promise<void> {
  for (let index = 0; index < count; index++) await act(async () => {
    timestamp += 16
    const batch = [...frames.values()]
    frames.clear()
    for (const callback of batch) callback(timestamp)
  })
}

async function until(check: () => boolean, inspect: () => void = () => {}): Promise<void> {
  for (let index = 0; index < 1200 && !check(); index++) {
    await paint()
    inspect()
  }
  expect(check()).toBe(true)
}

/** Test the cascade against native DOM. verify-host-layout measures actual pixel heights. */
function layoutStyles() {
  const native = readFileSync('node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatView.module.css', 'utf8')
  const group = readFileSync('node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatGroupSeat.module.css', 'utf8')
  const resolve = (text: string, names: Record<string, string>) => {
    let result = text.replaceAll(/:global\(([^)]+)\)/g, '$1')
    for (const [name, value] of Object.entries(names)) result = result.replaceAll(new RegExp(`\\.${name}(?![\\w-])`, 'g'), `.${value}`)
    return result
  }
  const style = document.createElement('style')
  // Vitest's CSS module proxy resolves property reads but has no own entries.
  style.textContent = resolve(native, Object.fromEntries(
    ['column', 'textInteraction', 'flowItem', 'older', 'running'].map(name => [name, nativeChatCss[name]!])))
    + '\n' + resolve(group, { content: nativeGroupCss.content! })
    + '\n' + resolve(readFileSync('src/client/SessionPlaybackAssistant.module.css', 'utf8'), Object.fromEntries(
      ['projectionAnchor', 'atomicHost', 'flowScope'].map(name => [name, projectionCss[name]!])))
  document.head.append(style)
  // Select actual layout rules, not comment-delimited fragments of the old stylesheet.
  const parsed = Array.from(style.sheet!.cssRules).filter((rule): rule is CSSStyleRule =>
    rule instanceof CSSStyleRule && (rule.style.getPropertyValue('--dsh-chat-flow-gap') !== ''
      || rule.style.getPropertyValue('margin-top') !== '' || rule.style.getPropertyValue('height') === '0'
      || rule.style.getPropertyValue('display') === 'none'))
  // Keep the parsed production rules, without asking nwsapi to match them.
  style.remove()
  const nativeGroupSpace = parsed.find(rule => rule.selectorText.includes(`.${nativeGroupCss.content}`)
    && rule.style.getPropertyValue('margin-top') === '4px')!
  // Resolve each selector-list branch separately: an unmatched high-specificity
  // branch must never lend its weight to another matching branch in the rule.
  const specificity = (selector: Selector): number => selector.reduce((score, part) => {
    if (part.type === 'id') return score + 1_000_000
    if (part.type === 'type' || part.type === 'pseudo-element') return score + 1
    if (part.type === 'class' || part.type === 'attribute') return score + 1_000
    if (part.type !== 'pseudo-class' || part.kind === 'where') return score
    if (part.kind === 'has') {
      // Lightning CSS inserts a synthetic :scope into relative :has selectors.
      // That parser anchor is not an authored pseudo-class and adds no weight.
      return score + Math.max(0, ...part.selectors.map(relative => specificity(
        relative[0]?.type === 'pseudo-class' && relative[0].kind === 'scope' ? relative.slice(1) : relative)))
    }
    if (part.kind === 'is' || part.kind === 'not' || part.kind === 'any') {
      return score + Math.max(0, ...part.selectors.map(specificity))
    }
    return score + 1_000
  }, 0)
  const splitSelectors = (text: string): string[] => {
    const branches: string[] = []
    let start = 0
    let depth = 0
    let quote = ''
    for (let index = 0; index < text.length; index++) {
      const char = text[index]!
      if (char === '\\') { index++; continue }
      if (quote !== '') { if (char === quote) quote = ''; continue }
      if (char === '"' || char === "'") { quote = char; continue }
      if (char === '(' || char === '[') depth++
      else if (char === ')' || char === ']') depth--
      else if (char === ',' && depth === 0) { branches.push(text.slice(start, index).trim()); start = index + 1 }
    }
    branches.push(text.slice(start).trim())
    return branches
  }
  const cascade = parsed.flatMap((rule, index) => splitSelectors(rule.selectorText).map(selector => {
    let weight = 0
    transform({ filename: 'layout-cascade.css', code: Buffer.from(`${selector} { margin-top: 0 }`),
      visitor: { Rule: { style(parsedRule) {
        expect(parsedRule.value.selectors).toHaveLength(1)
        weight = specificity(parsedRule.value.selectors[0]!)
      } } },
    })
    return { rule, index, selector, weight }
  }))
  expect(cascade.find(({ rule }) => rule === nativeGroupSpace)?.weight).toBe(6_000)
  const topNative = cascade.filter(({ rule, selector }) => selector.includes('[data-slot="conversation.chat.flow"]')
    && !selector.includes('data-smooth-') && rule.style.getPropertyValue('margin-top') !== '')
  expect(topNative.map(({ weight }) => weight)).toEqual([1_000, 2_000, 4_000, 6_000])
  expect(parsed.some(rule => rule.selectorText === `.${nativeChatCss.flowItem}[data-chat-empty]`
    && rule.style.getPropertyValue('height') === '0')).toBe(true)
  const topReset = cascade.filter(({ rule }) => rule.style.getPropertyValue('margin-top') === '0'
    && rule.selectorText.includes('[data-slot="conversation.chat.flow"]') && rule.selectorText.includes('data-smooth-'))
  expect(topReset.map(({ weight }) => weight)).toEqual([8_000, 12_000, 9_000])
  const selectors = new DOMSelector(window, document, { maxLength: 16384 })
  const winningValue = (node: Element, property: string, nativeOnly = false): string | undefined => {
    const candidates = cascade.filter(({ rule, selector }) => {
      if (nativeOnly && rule.selectorText.includes('data-smooth-')) return false
      if (rule.style.getPropertyValue(property) === '') return false
      selectors.clear()
      return selectors.matches(selector, node)
    }).sort((left, right) => {
      const importance = (rule: CSSStyleRule) => Number(rule.style.getPropertyPriority(property) === 'important')
      return importance(left.rule) - importance(right.rule) || left.weight - right.weight || left.index - right.index
    })
    return candidates.at(-1)?.rule.style.getPropertyValue(property)
  }
  return {
    collapses: (node: Element) => winningValue(node, 'height') === '0',
    hidesHost: (node: Element) => winningValue(node, 'display') === 'none',
    spaces: (node: Element) => winningValue(node, 'margin-top')?.includes('var(') ?? false,
    nativeGroupSpaces: (node: Element) => winningValue(node, 'margin-top', true) === '4px',
    groupSpaces: (node: Element) => winningValue(node, 'margin-top')?.includes('var(') ?? false,
    clearsInheritedGap: (node: Element) => winningValue(node, '--dsh-chat-flow-gap') === 'initial',
    gapValue: (node: Element) => winningValue(node, '--dsh-chat-flow-gap'),
    marginTop: (node: Element) => winningValue(node, 'margin-top'),
  }
}

function cell<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next: T) { value = next; for (const listener of [...listeners]) listener() },
  }
}

interface AssemblerEntry {
  readonly type: 'event' | 'transient'
  readonly event: ConversationMatch['event']
}
interface OfficialAssembler {
  replaceWindow(entries: readonly AssemblerEntry[], hasMore: boolean): unknown
  settleAssistant(attemptId: string, entry: AssemblerEntry): unknown
  activateTarget(target: string): unknown
  flush(): unknown
  snapshot(target: string): unknown
}
const { ConversationNodeAssembler } = await vi.importActual<{
  ConversationNodeAssembler: new (
    events: { entries: () => readonly ConversationNodeDefinition[]; fallbackEntry: () => undefined },
    views: { entries: () => readonly ConversationViewDefinition[] },
  ) => OfficialAssembler
}>('@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembler.ts')
const { assistantDefinition } = await vi.importActual<{ assistantDefinition: ConversationNodeDefinition }>(
  '@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/assistant.ts')
const { AssistantMarkdown } = await vi.importActual<{
  AssistantMarkdown: ComponentType<Record<string, unknown>>
}>('@deepseek-ai/dsh-client-ui-chat/src/client/chat/AssistantMarkdown.tsx')
const { RetryNodeView } = await vi.importActual<{
  RetryNodeView: ComponentType<Record<string, unknown>>
}>('@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageItem.tsx')
const { TurnTailNodeView } = await vi.importActual<{
  TurnTailNodeView: ComponentType<Record<string, unknown>>
}>('@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnTailNodeView.tsx')
const { ChatGroupSeat } = await vi.importActual<{
  ChatGroupSeat: ComponentType<Record<string, unknown>>
}>('@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatGroupSeat.tsx')
const { useSearchableHidden } = await vi.importActual<{
  useSearchableHidden: ChatFlowSlotProps['useGroupAction']
}>('@deepseek-ai/dsh-client-ui-chat/src/client/chat/searchable-hidden.ts')

/** Retirement must replay the shipped assembler, rather than append a durable event beside live chunks. */
function retiringAssistant(answer: string) {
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
  const order = streamOrderDefinition() as unknown as ConversationNodeDefinition
  const assembler = new ConversationNodeAssembler({
    entries: () => [order, assistantDefinition],
    fallbackEntry: () => undefined,
  }, { entries: () => [view] })
  const event = (type: string, seq: number, data: unknown, extras: Record<string, unknown> = {}): AssemblerEntry => ({
    type: type === 'assistant/live-chunk' ? 'transient' : 'event',
    event: { type, seq, time: seq * 1000, data, ...extras } as ConversationMatch['event'],
  })
  assembler.replaceWindow([
    event('turn/start', 1, { turn: 1 }),
    event('step/start', 2, { turn: 1, step: 1 }),
    event('assistant/live-chunk', 2.5, { turn: 1, step: 1, attemptId: 'retiring-attempt',
      chunk: { type: 'text-delta', index: 8, text: answer } }),
    event('assistant/live-chunk', 2.6, { turn: 1, step: 1, attemptId: 'retiring-attempt',
      chunk: { type: 'block-end', index: 8, block: { type: 'text', text: answer } } }),
  ], false)
  assembler.activateTarget('chat')
  assembler.flush()
  const node = (): SourceNode => {
    const value = (assembler.snapshot('chat') as readonly SourceNode[]).find(candidate => candidate.kind === 'assistant-step')
    if (value === undefined) throw new Error('expected an official Assistant node')
    return value
  }
  return {
    node,
    settle() {
      assembler.settleAssistant('retiring-attempt', event('assistant/message', 3, {
        turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: answer }] }, stream: [],
      }, { surfaceOp: 'append' }))
      assembler.flush()
      return node()
    },
  }
}

/** Use the official visibility gate: blank initial chunks do not create a node. */
function liveAssistant(blocks: { kind: 'text' | 'reasoning'; text: string }[]): SourceNode | undefined {
  let nodes: readonly ConversationViewNode[] = []
  const assembler = new ConversationNodeAssembler({
    entries: () => [streamOrderDefinition() as unknown as ConversationNodeDefinition, assistantDefinition],
    fallbackEntry: () => undefined,
  }, { entries: () => [{ target: 'chat', create: () => ({
    empty: [],
    replace: (input: { nodes: readonly ConversationViewNode[] }) => { nodes = input.nodes; return nodes },
    apply: (input: { upserts: readonly ConversationViewNode[] }) => {
      const changed = new Map(nodes.map(node => [node.key, node]))
      for (const node of input.upserts) changed.set(node.key, node)
      nodes = [...changed.values()]
      return nodes
    },
  }) }] as ConversationViewDefinition[] })
  const event = (type: string, seq: number, data: unknown): AssemblerEntry => ({
    type: type === 'assistant/live-chunk' ? 'transient' : 'event',
    event: { type, seq, time: seq * 1000, data } as ConversationMatch['event'],
  })
  assembler.replaceWindow([
    event('turn/start', 1, { turn: 1 }), event('step/start', 2, { turn: 1, step: 1 }),
    ...blocks.flatMap((block, index) => [
      event('assistant/live-chunk', 3 + index * 3, { turn: 1, step: 1, attemptId: 'live-layout',
        chunk: { type: 'block-start', index, blockType: block.kind } }),
      event('assistant/live-chunk', 4 + index * 3, { turn: 1, step: 1, attemptId: 'live-layout',
        chunk: { type: block.kind === 'text' ? 'text-delta' : 'reasoning-delta', index, text: block.text } }),
    ]),
  ], false)
  assembler.activateTarget('chat')
  assembler.flush()
  return (assembler.snapshot('chat') as readonly SourceNode[]).find(node => node.kind === 'assistant-step')
}

function assistant(key: string, text: string, options: {
  status?: 'running' | 'settled' | 'interrupted'; turn?: number; closed?: boolean; blocks?: AssistantBlock[]; sealed?: readonly boolean[]
  seqs?: readonly number[]; attempt?: string; wireIndices?: readonly number[]; anchorSeq?: number
  terminalReason?: 'error' | 'aborted' | 'interrupted'
} = {}): SourceNode {
  const blocks = options.blocks ?? [{ kind: 'text', text }]
  const turn = options.turn ?? 1
  const anchorSeq = options.anchorSeq ?? Number(key.split(':').at(-1)) * 100
  const wireIndices = blocks.map((_, index) => options.wireIndices?.[index] ?? index)
  return {
    key, id: key, kind: 'assistant-step', anchorSeq,
    target: 'chat', visibility: 'visible',
    data: { status: options.status ?? 'settled', blocks, turn, step: 1, time: 0 },
    location: {
      kind: 'step', turn: { turn, status: options.closed ? 'closed' : 'open',
        ...(options.terminalReason === undefined ? {} : { end: { data: { reason: { kind: options.terminalReason } } } }) },
      step: { turn, step: 1, status: options.closed ? 'closed' : 'open',
        data: new Map([[STREAM_ORDER_DATA_KEY, {
          blockSeqs: new Map(blocks.map((_, index) => [wireIndices[index]!, options.seqs?.[index] ?? anchorSeq + index])),
          sealedBlocks: new Set((options.sealed ?? []).flatMap((sealed, index) => sealed ? [wireIndices[index]!] : [])),
          blockIndices: wireIndices, attemptId: options.attempt ?? `${key}:attempt:1`,
          revision: { reason: 'start', seq: 1 }, settled: false, settledSeq: undefined,
        } satisfies StreamOrderData]]) },
    },
  } as unknown as SourceNode
}

function tool(key: string): SourceNode {
  return { key, id: key, kind: 'tool-call', anchorSeq: Number(key.split(':').at(-1)) * 100 + 50,
    data: { turn: 1, step: 1, status: 'settled', root: { callId: key, text: `complete ${key}` } },
    location: { kind: 'step', turn: { turn: 1, status: 'open' }, step: { turn: 1, step: 1, status: 'closed' } },
  } as unknown as SourceNode
}

function readCard(index: number, summary?: string, turn = 1): SourceNode {
  const card = tool(`tool:${index}`)
  return { ...card,
    location: { kind: 'step', turn: { turn, status: 'open' }, step: { turn, step: 1, status: 'open' } },
    data: { turn, step: 1, root: { callId: card.key, name: 'read', title: '读取', text: summary ?? '',
      ...(summary === undefined ? { phase: 'preparing' } : { kind: 'tool-result' }) } },
  } as unknown as SourceNode
}

function atomicCard(key: string, kind: 'context' | 'command' | 'system-prompt'): SourceNode {
  const anchorSeq = Number(key.split(':').at(-1)) * 100 + 50
  return {
    key, id: key, kind, anchorSeq, target: 'chat', visibility: 'visible',
    data: { turn: 1, step: 1, status: 'settled', root: { callId: key, text: `complete ${key}` } },
    location: { kind: 'step', turn: { turn: 1, status: 'open' }, step: { turn: 1, step: 1, status: 'closed' } },
  } as unknown as SourceNode
}

function turnTail(turn: number, seq: number): SourceNode {
  return {
    key: `tail:${turn}`, id: String(turn), kind: 'turn-tail', anchorSeq: seq + 0.1,
    target: 'chat', visibility: 'visible', groupTree: 'turn',
    data: { turn, seq, time: 0, closing: null, branchUnavailable: true },
    location: { kind: 'turn', turn: { turn, status: 'closed', steps: [], data: new Map(),
      end: { seq, data: { turn, reason: { kind: 'completed' } } } } },
  } as unknown as SourceNode
}

function entry(key: string, groupPart?: string): Entry {
  return { kind: 'node', key, ...(groupPart === undefined ? {} : { groupPart }) } as Entry
}

/** Only the shipped Inner renderers are replaced; all admission, projection and clocks are real. */
function fixture(options: { expanded?: boolean; strict?: boolean; ready?: boolean; markdown?: boolean; officialMarkdown?: boolean; officialRetry?: boolean; officialTurnTail?: boolean; officialGroup?: boolean; stepGrouping?: 'history' | 'collapsed'; nativeToolRows?: boolean; children?: boolean; cold?: boolean; nativeSeats?: boolean; nativeLayout?: boolean; groupSelectors?: boolean; managedKinds?: readonly string[]; settings?: Partial<StreamSettings>; reasoningDelta?: (text: string) => string } = {}) {
  const source = cell(new Map<string, SourceNode>())
  let sessionId = 'single-clock-session'
  type WireEntry = EntryBaselineWindow['entries'][number]
  const windows = new Map<string, {
    session: ReturnType<typeof cell<{ openState: 'cold' | 'loading' | 'open' | 'error' }>>
    eventSource: ReturnType<typeof cell<EntryBaselineWindow>>
    nodes: readonly SourceNode[]
    seats: readonly Entry[]
  }>()
  const windowFor = (id: string) => {
    let value = windows.get(id)
    if (value === undefined) {
      value = { session: cell({ openState: options.cold ? 'cold' : 'open' }),
        eventSource: cell<EntryBaselineWindow>({ entries: [], revision: 0, change: { kind: 'replace', entries: [] } }),
        nodes: [], seats: [] }
      windows.set(id, value)
    }
    return value
  }
  const sessions = { binding: (id: string): EntryBaselineBinding => windowFor(id) }
  baselineDisposers.push(installEntryBaselineSource(sessions))
  const wireEvents = (values: readonly SourceNode[], previous: readonly SourceNode[]): WireEntry[] => {
    const events: WireEntry[] = []
    const emit = (type: string, seq: number, data: unknown) => events.push({
      type: type === 'assistant/live-chunk' ? 'transient' : 'event', event: { type, seq, data },
    })
    for (const node of values) {
      const prior = previous.find(candidate => candidate.key === node.key)
      if (node.kind === 'turn-tail') {
        // The native Chat anchor has a synthetic +0.1 offset; provenance is the
        // real integer turn/end event, never a manufactured tool/call packet.
        const data = node.data as { seq: number; turn: number }
        if (prior === undefined) emit('turn/end', data.seq, {
          turn: data.turn, reason: { kind: 'completed' },
        })
        continue
      }
      if (node.kind !== 'assistant-step') {
        if (prior === undefined) emit('tool/call', node.anchorSeq, node.data)
        continue
      }
      if (node.location.kind !== 'step') continue
      const order = node.location.step.data.get(STREAM_ORDER_DATA_KEY) as StreamOrderData | undefined
      if (order?.attemptId === undefined) continue
      const oldOrder = prior?.location.kind === 'step'
        ? prior.location.step.data.get(STREAM_ORDER_DATA_KEY) as StreamOrderData | undefined : undefined
      const assistantNode = node as AssistantOwner['node']
      for (const [dense, block] of assistantNode.data.blocks.entries()) {
        if (block.kind === 'tool-call') continue
        const index = order.blockIndices[dense]!
        const seq = order.blockSeqs.get(index)!
        const oldDense = oldOrder?.attemptId === order.attemptId ? oldOrder.blockIndices.indexOf(index) ?? -1 : -1
        const oldBlock = prior?.kind === 'assistant-step' && oldDense >= 0
          ? (prior as AssistantOwner['node']).data.blocks[oldDense] : undefined
        const data = { turn: node.location.step.turn, step: node.location.step.step, attemptId: order.attemptId }
        const chunk = (part: unknown, offset: number) => emit('assistant/live-chunk', seq + offset, { ...data, chunk: part })
        if (block.kind !== 'text' && block.kind !== 'reasoning') {
          if (oldBlock?.kind === block.kind && JSON.stringify(oldBlock) === JSON.stringify(block)) continue
          chunk({ type: 'block-start', index, blockType: block.kind }, 0)
          chunk({ type: 'block-end', index, block: { type: block.kind } }, 0.0002)
          continue
        }
        const oldText = oldBlock?.kind === block.kind ? oldBlock.text : undefined
        const finalReplacement = oldText !== undefined && !block.text.startsWith(oldText)
          && order.sealedBlocks.has(index) && !oldOrder?.sealedBlocks.has(index)
        if (!finalReplacement && (oldText === undefined || !block.text.startsWith(oldText))) {
          chunk({ type: 'block-start', index, blockType: block.kind }, 0)
          chunk({ type: block.kind === 'text' ? 'text-delta' : 'reasoning-delta', index,
            text: block.kind === 'reasoning' ? options.reasoningDelta?.(block.text) ?? block.text : block.text }, 0.0001)
        } else if (!finalReplacement && oldText !== block.text) {
          chunk({ type: block.kind === 'text' ? 'text-delta' : 'reasoning-delta', index, text: block.text.slice(oldText.length) }, 0.0001)
        }
        if (order.sealedBlocks.has(index) && (!oldOrder?.sealedBlocks.has(index) || oldText !== block.text)) {
          chunk({ type: 'block-end', index, block: { type: block.kind, text: block.text } }, 0.0002)
        }
      }
    }
    return events.sort((a, b) => a.event.seq - b.event.seq)
  }
  const groupSource = cell(new Map<string, Group>())
  const lookup = vi.fn((key: string) => source.getSnapshot().get(key))
  let builder = { get: lookup }
  const chat = { nodes: builder,
    locations: { getTurn: (turn: number) => [...source.getSnapshot().values()].filter(node =>
      (node.location.kind === 'turn' || node.location.kind === 'step') && node.location.turn.turn === turn).map(node => node.key) },
    timeline: { turnOrder: [1] },
  }
  const preferences = cell<StreamSettings>({ ...DEFAULT_STREAM_SETTINGS, enabled: true, controlScroll: false, ...options.settings })
  const ready = cell(options.ready ?? true)
  const settings: SettingsSource = {
    getSnapshot: preferences.getSnapshot,
    takeoverEnabled: ready.getSnapshot,
    subscribe(listener) {
      const offPreferences = preferences.subscribe(listener)
      const offReady = ready.subscribe(listener)
      return () => { offPreferences(); offReady() }
    },
  }
  const seenNodes: ProbeOwner[] = []
  const seenFlows: ChatFlowSlotProps[] = []
  const mounts: string[] = []
  let currentPlayback: PlaybackScope | undefined
  const child = createElement('small', { 'data-testid': 'official-child' }, 'official child')
  const tailContent = cell({ label: '已编辑 4 个文件 +82 -0', path: 'src/edited.ts' })
  // This is the feature slot's probe content, not a replacement implementation
  // of ChangedFiles. The surrounding TurnTailNodeView and slot owner are native.
  const TailSlotProbe = ({ openFile }: { openFile: (path: string) => void }) => {
    const value = useSyncExternalStore(tailContent.subscribe, tailContent.getSnapshot, tailContent.getSnapshot)
    const [expanded, setExpanded] = useState(false)
    return createElement('section', { 'data-changed-files': '' },
      createElement('header', null, value.label),
      createElement('button', { 'data-tail-toggle': '', 'aria-expanded': expanded,
        onClick: () => setExpanded(current => !current) }, 'Files'),
      expanded ? createElement('button', { 'data-tail-open': '', 'data-path-label': '',
        onClick: () => openFile(value.path) }, value.path) : null)
  }
  const slot = vi.fn((name: string, props: Record<string, unknown>) => name === 'conversation.chat.reasoning.body'
    ? renderText(String(props.text ?? ''), Boolean(props.running))
    : options.officialTurnTail && name === 'conversation.chat.turnTail'
      ? createElement(TailSlotProbe, { openFile: props.openFile as (path: string) => void }) : null)
  const t = vi.fn((key: string, values?: Record<string, unknown>) => {
    if (options.officialRetry && values !== undefined) {
      if (key === 'message.retry.countdown') return `retry in ${values.seconds}s`
      if (key === 'message.retry.title') return `${values.label} ${values.retry}/${values.maximum}`
      if (key === 'message.retry.status') return `${values.label} ${values.retry}/${values.maximum} in ${values.seconds}s`
    }
    return `官方:${key}`
  })
  const labels = { code: { copyLabel: 'Copy', copiedLabel: 'Copied' }, footnotes: 'Footnotes' }
  const renderText = (text: string, running: boolean) => options.markdown
    ? createElement(MarkdownDelegateProvider, { openFile: extras.openFile,
      children: createElement(MarkdownText, { text, streaming: running, labels }) }) : text
  let entries: readonly Entry[] = []
  const nodeReads = vi.fn()
  const useChatNode = ((key: string, selector: (node: SourceNode | undefined) => unknown = value => value) => {
    nodeReads(key)
    return useSyncExternalStore(source.subscribe, () => selector(source.getSnapshot().get(key)), () => selector(source.getSnapshot().get(key)))
  }) as ChatFlowSlotProps['useChatNode']
  const useChatGroup = ((key: string, selector: (group: Group | undefined) => unknown = value => value) => {
    const group = useSyncExternalStore(groupSource.subscribe, () => groupSource.getSnapshot().get(key), () => groupSource.getSnapshot().get(key))
    return selector(group)
  }) as ChatFlowSlotProps['useChatGroup']
  const useChat = ((selector: (snapshot: typeof chat) => unknown) => selector(chat)) as unknown as ChatFlowSlotProps['useChat']
  const useGroupAction: ChatFlowSlotProps['useGroupAction'] = options.stepGrouping === 'collapsed'
    ? useSearchableHidden : () => useRef<HTMLDivElement>(null)
  const useDisclosure: AssistantOwner['useDisclosure'] = () => {
    const [expanded, setExpanded] = useState(options.expanded ?? true)
    return { expanded, setExpanded, toggle: () => setExpanded(value => !value) }
  }
  const ReasoningProbe = ({ props, text, index }: { props: ProbeOwner; text: string; index: number }) => {
    const disclosure = props.useDisclosure()
    const displayText = visibleReasoningText(text)
    const running = props.node.data.status === 'running' && index === props.node.data.blocks.length - 1
    const body = disclosure.expanded ? props.renderSlot('conversation.chat.reasoning.body', {
      rawText: text, text: displayText, running,
    }) : null
    const summary = reasoningSummary(displayText, running).text
    return createElement('section', null,
      createElement('button', { onClick: disclosure.toggle, 'aria-label': `toggle ${props.node.key}` }, props.t('message.think')),
      createElement('div', { 'data-block': index, hidden: !disclosure.expanded }, disclosure.expanded ? body : summary))
  }
  const NodeInner = (props: ProbeOwner) => {
    const { node } = props
    seenNodes.push(props)
    const [mounted] = useState(() => { mounts.push(node.key); return true })
    if (options.officialRetry && (node.kind as string) === 'model-retry') return createElement(RetryNodeView, { ...props })
    if (options.officialTurnTail && (node.kind as string) === 'turn-tail') return createElement(TurnTailNodeView, {
      ...props, useChat, useAccess: () => false, usePerformanceUsage: (select: (mode: string) => unknown) => select('compact'),
    })
    if (options.nativeToolRows && (node.kind as string) === 'tool-call') {
      const root = (node.data as unknown as { root: { name: string; text: string; title: string; phase?: string } }).root
      const summary = createElement(TextShimmer, null, root.text)
      return createElement('aside', { 'data-node': node.key },
        createElement('div', { 'data-inspect-scope': '', 'data-tool': root.name, 'data-variant': root.name === 'read' ? 'read' : 'others' },
          createElement(DisclosureRow, {
            icon: null, title: root.title, open: false, running: root.phase !== undefined,
            expandable: true, expandOnRowClick: true, onToggle: () => {},
            collapsedContent: root.text === '' ? null : root.name === 'read'
              ? createElement('button', { 'data-tool-summary': '' }, summary)
              : createElement('span', { 'data-tool-summary': '' }, summary),
            children: createElement('pre', null, 'unmounted tool output'),
          }),
          createElement('pre', { hidden: true }, 'hidden tool output')))
    }
    if (node.kind !== 'assistant-step') return createElement('aside', { 'data-node': node.key },
      createElement('svg', { 'data-card-icon': node.key }),
      createElement('header', null, (node.data as { root?: { text?: string } }).root?.text ?? `complete ${node.key}`),
      createElement('button', null, 'official action'))
    if (options.officialMarkdown) return createElement(AssistantMarkdown, {
      ...props, blocks: node.data.blocks, streaming: node.data.status === 'running',
      interrupted: node.data.status === 'interrupted',
      usePresentation: (select: (policy: Record<string, boolean>) => unknown) => select({ settledReasoningPreview: true }),
    })
    return createElement('article', { 'data-node': node.key, 'data-part': props.groupPart, 'data-status': node.data.status, 'data-mounted': String(mounted) },
      ...node.data.blocks.map((block, index) => {
        if (props.groupPart === 'reasoning' && block.kind !== 'reasoning') return null
        if (props.groupPart === 'response' && block.kind === 'reasoning') return null
        if (block.kind === 'reasoning' && block.text.trim() !== '') {
          return createElement(ReasoningProbe, { key: index, props, text: block.text, index })
        }
        if (block.kind === 'text') return createElement('div', { key: index, 'data-block': index }, renderText(block.text, node.data.status === 'running'))
        if (block.kind === 'image') return createElement('img', { key: index, 'data-block': index, alt: `image ${index}` })
        if (block.kind === 'other') return createElement('pre', { key: index, 'data-other': index }, JSON.stringify(block.block))
        return null
      }), options.children === false ? null : props.children)
  }
  const WrappedNode = (props: ProbeOwner) => {
    const playback = useSessionPlayback()
    return playback === null
      ? createElement(NodeInner, props)
      : createElement(SessionPlaybackNode, { Inner: NodeInner, owner: props as never })
  }
  let NodeRenderer: ComponentType<ProbeOwner> = WrappedNode
  function Seat({ flow, nodeKey, groupPart }: { flow: ChatFlowSlotProps; nodeKey: string; groupPart?: string | undefined }) {
    const node = flow.useChatNode(nodeKey, value => value)
    const rendered = node === undefined ? null : createElement(NodeRenderer, {
      node, groupPart, sessionId: flow.sessionId, useDisclosure, useGroupAction: flow.useGroupAction,
      renderSlot: flow.renderSlot, renderFactorySlot: flow.renderFactorySlot, t: flow.t,
      openFile: flow.openFile, forkAt: flow.forkAt, loadImage: flow.loadImage, inspectCall: undefined,
      useTurnData: () => undefined, children: child,
    } as unknown as ProbeOwner)
    const slot = options.nativeSeats || options.nativeLayout
      ? createElement('div', { 'data-slot': 'conversation.chat.node', 'data-seat': nodeKey }, rendered) : rendered
    return options.nativeLayout ? createElement('div', {
      className: nativeChatCss.flowItem, 'data-chat-node-key': nodeKey,
      'data-chat-flow-key': nodeKey,
      'data-chat-group-part': groupPart, 'data-chat-flow-kind': node?.kind,
    }, slot) : slot
  }
  function GroupSeat({ flow, groupKey }: { flow: ChatFlowSlotProps; groupKey: string }) {
    const [expanded, setExpanded] = useState(true)
    const group = flow.useChatGroup(groupKey as never, value => value)
    return group === undefined ? null : createElement('section', { 'data-group': groupKey },
      createElement('button', { 'data-group-toggle': groupKey, 'aria-expanded': expanded,
        onClick: () => setExpanded(value => !value) }, groupKey),
      ... (expanded ? group.members.map(member => createElement(Seat, {
        key: `${member.key}:${member.groupPart ?? ''}`, flow, nodeKey: member.key, groupPart: member.groupPart,
      })) : []))
  }
  function OfficialGroupSeat({ flow, groupKey }: { flow: ChatFlowSlotProps; groupKey: string }) {
    return createElement(ChatGroupSeat, {
      ...flow, groupKey,
      useChatNodeBottom: () => false,
      useChatNodeProcess: () => undefined,
      usePresentation: (select: (policy: Record<string, unknown>) => unknown) => select({ stepGrouping: options.stepGrouping ?? 'history', foldCompletedTurns: false }),
      useStore: (select: (state: object) => unknown) => select({}),
      renderSlot: (name: string, props: Record<string, unknown>) => name === 'conversation.chat.node'
        ? createElement('div', { 'data-slot': name }, createElement(NodeRenderer, {
          ...props, sessionId: flow.sessionId, useDisclosure, useGroupAction: flow.useGroupAction,
          renderSlot: flow.renderSlot, renderFactorySlot: flow.renderFactorySlot, t: flow.t,
        } as unknown as ProbeOwner)) : null,
    })
  }
  function GroupSelectorSeat({ flow, groupKey }: { flow: ChatFlowSlotProps; groupKey: string }) {
    // Match the shipped ChatGroupSeat's separate selectors on the same group.
    const [expanded, setExpanded] = useState(true)
    const members = flow.useChatGroup(groupKey as never, group => group?.members)
    const turn = flow.useChatGroup(groupKey as never, group => group?.data.turn)
    const closed = flow.useChatGroup(groupKey as never, group => group?.data.closed)
    return members === undefined ? null : createElement('section', {
      'data-group': groupKey, 'data-group-turn': turn, 'data-group-closed': String(closed),
    }, createElement('button', { 'data-group-toggle': groupKey, 'aria-expanded': expanded,
      onClick: () => setExpanded(value => !value) }, groupKey),
    ...(expanded ? members.map(member => createElement(Seat, {
      key: `${member.key}:${member.groupPart ?? ''}`, flow, nodeKey: member.key, groupPart: member.groupPart,
    })) : []))
  }
  const FlowInner = (flow: ChatFlowSlotProps) => {
    seenFlows.push(flow)
    currentPlayback = useSessionPlayback() ?? undefined
    return createElement(options.nativeLayout ? Fragment : 'main', null, ...flow.entries.map(item => item.kind === 'node'
      ? createElement(Seat, { key: `${item.key}:${item.groupPart ?? ''}`, flow, nodeKey: item.key, groupPart: item.groupPart })
      : createElement(options.officialGroup ? OfficialGroupSeat : options.groupSelectors ? GroupSelectorSeat : GroupSeat, { key: item.key, flow, groupKey: item.key })))
  }
  const extras = { renderSlot: slot, renderFactorySlot: () => null, t,
    openFile: vi.fn(), forkAt: vi.fn(), loadImage: Object.assign(async () => '', { peek: () => undefined }) }
  function props(): ChatFlowSlotProps {
    return { sessionId, entries, useChatNode, useChatGroup, useChat, useGroupAction,
      useGroupHeaderAction: () => {}, ...extras } as unknown as ChatFlowSlotProps
  }
  let FlowRenderer: ComponentType<ChatFlowSlotProps> | undefined
  const managedNodeKinds = new Set(options.managedKinds ?? ['assistant-step', 'tool-call'])
  const tree = () => {
    const flow = FlowRenderer === undefined
      ? createElement(SessionPlaybackFlow, { Inner: FlowInner, props: props(), settings, managedNodeKinds,
        readGroup: (_sessionId: string, key: string) => groupSource.getSnapshot().get(key) })
      : createElement(FlowRenderer, props())
    const tree = options.strict ? createElement(StrictMode, null, flow) : flow
    return options.nativeLayout ? createElement('div', { 'data-slot': 'conversation.chat.flow' }, tree) : tree
  }
  return {
    tree, props, preferences, ready, seenNodes, seenFlows, mounts, slot, t, extras, FlowInner, NodeInner, sessions, lookup, nodeReads, tailContent,
    playback: () => currentPlayback,
    replaceBuilder() {
      builder = { get: lookup }
      chat.nodes = builder
    },
    set(values: SourceNode[], nextEntries: readonly Entry[] = values.map(node => entry(node.key)),
      kind: EntryBaselineWindow['change']['kind'] = 'append', deferNodes = false) {
      const window = windowFor(sessionId)
      const previous = window.eventSource.getSnapshot()
      const additions = kind === 'replace' ? wireEvents(values, []) : wireEvents(values, window.nodes)
      const next = kind === 'replace' ? additions : kind === 'prepend'
        ? [...additions, ...previous.entries] : [...previous.entries, ...additions]
      window.nodes = values
      window.seats = nextEntries
      window.eventSource.set({ entries: next, revision: previous.revision + 1,
        change: { kind, entries: kind === 'settle-assistant' ? [] : additions } })
      entries = nextEntries
      if (!deferNodes) source.set(new Map(values.map(node => [node.key, node])))
    },
    publishNodes() { source.set(new Map(windowFor(sessionId).nodes.map(node => [node.key, node]))) },
    retire(attemptId: string, node: SourceNode, values: SourceNode[] = [node], kind: 'append' | 'settle-assistant' | 'retire-only' = 'settle-assistant') {
      if (node.kind !== 'assistant-step') throw new Error('expected durable Assistant')
      const assistantNode = node as AssistantOwner['node']
      const window = windowFor(sessionId)
      const previous = window.eventSource.getSnapshot()
      const order = node.location.kind === 'step' ? node.location.step.data.get(STREAM_ORDER_DATA_KEY) as StreamOrderData | undefined : undefined
      const durable: WireEntry = { type: 'event', event: { type: 'assistant/message', surfaceOp: 'append',
        seq: order?.settledSeq ?? node.anchorSeq,
        data: { turn: assistantNode.data.turn, step: assistantNode.data.step, message: { content: assistantNode.data.blocks.map(block => ({
          type: block.kind, ...('text' in block ? { text: block.text } : {}),
        })) } } } }
      const retained = kind === 'append' ? previous.entries
        : previous.entries.filter(entry => (entry.event.data as { attemptId?: string }).attemptId !== attemptId)
      window.eventSource.set({ entries: kind === 'retire-only' ? retained : [...retained, durable], revision: previous.revision + 1,
        change: kind === 'append' ? { kind, entries: [durable] }
          : { kind: 'settle-assistant', attemptId, ...(kind === 'retire-only' ? {} : { entry: durable }) } })
      window.nodes = values
      window.seats = values.map(value => entry(value.key))
      entries = window.seats
      source.set(new Map(values.map(value => [value.key, value])))
    },
    open() { windowFor(sessionId).session.set({ openState: 'open' }) },
    switchSession(id: string) {
      sessionId = id
      const window = windowFor(id)
      entries = window.seats
      source.set(new Map(window.nodes.map(node => [node.key, node])))
    },
    group(key: string, members: (string | { key: string; groupPart: string })[], data: { closed?: boolean; turn?: number } = {}) {
      groupSource.set(new Map([[key, { key, data: { closed: false, turn: 1, summary: { counts: [] }, ...data }, members: members.map(value => ({ kind: 'node', ...(typeof value === 'string' ? { key: value } : value) })) } as unknown as Group]]))
    },
    useRuntime(Flow: ComponentType<ChatFlowSlotProps>, Node: ComponentType<ProbeOwner>) { FlowRenderer = Flow; NodeRenderer = Node },
  }
}

function row(container: HTMLElement, key: string, groupPart?: string): HTMLElement | null {
  return container.querySelector(`[data-node="${key}"]${groupPart === undefined ? '' : `[data-part="${groupPart}"]`}`)
}
function text(container: HTMLElement, key: string, block = 0, groupPart?: string): string | undefined {
  return row(container, key, groupPart)?.querySelector(`[data-block="${block}"]`)?.textContent ?? undefined
}

describe('session playback injected into the official flow and keyed renderers', () => {
  it('does not attach per-card growth observers to settled history', async () => {
    const observe = vi.fn()
    vi.stubGlobal('ResizeObserver', class {
      observe = observe
      unobserve() {}
      disconnect() {}
    })
    const f = fixture({ settings: { controlScroll: true } })
    f.set(Array.from({ length: 120 }, (_, index) => tool(`tool:${index + 1}`)))
    const view = render(f.tree())
    await paint(2)
    expect(view.container.querySelectorAll('aside[data-node]')).toHaveLength(120)
    expect(observe).not.toHaveBeenCalled()
  })

  it('renders loaded history natively without playback registrations or queue entries', () => {
    const f = fixture()
    const history = Array.from({ length: 160 }, (_, index) => assistant(`assistant:${index + 1}`,
      `long cached answer ${index} `.repeat(40), { closed: true }))
    f.set(history, history.map(node => entry(node.key)), 'replace')
    const register = vi.spyOn(PlaybackScope.prototype, 'register')
    const upsert = vi.spyOn(SessionPlayback.prototype, 'upsert')
    const blocks = vi.spyOn(PlaybackScope.prototype, 'blocks')
    const follow = vi.spyOn(followHost, 'FollowHost')
    const view = render(f.tree())
    expect(view.container.querySelectorAll('article[data-node]')).toHaveLength(history.length)
    expect(text(view.container, 'assistant:1')).toBe(`long cached answer 0 `.repeat(40))
    expect(register).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(blocks).not.toHaveBeenCalled()
    expect(follow).not.toHaveBeenCalled()
    expect((f.playback()!.playback as unknown as { sourceListeners: Map<string, unknown> }).sourceListeners.size).toBe(0)
    expect(f.nodeReads).toHaveBeenCalledTimes(history.length)
    expect(row(view.container, 'assistant:1')?.parentElement?.tagName).toBe('MAIN')
  })

  it('shows static groups without observing their members or consulting playback', () => {
    const f = fixture({ groupSelectors: true })
    const history = Array.from({ length: 100 }, (_, index) => assistant(`assistant:${index + 1}`,
      `cached process ${index}`, { closed: true }))
    f.group('process:history', history.map(node => node.key), { closed: true })
    f.set(history, [{ kind: 'group', key: 'process:history' } as Entry], 'replace')
    const register = vi.spyOn(PlaybackScope.prototype, 'register')
    const blocks = vi.spyOn(PlaybackScope.prototype, 'blocks')
    const follow = vi.spyOn(followHost, 'FollowHost')
    const view = render(f.tree())
    expect(view.container.querySelectorAll('article[data-node]')).toHaveLength(history.length)
    expect(register).not.toHaveBeenCalled()
    expect(blocks).not.toHaveBeenCalled()
    expect((f.playback()!.playback as unknown as { sourceListeners: Map<string, unknown> }).sourceListeners.size).toBe(0)
    expect(follow).not.toHaveBeenCalled()
    expect(f.nodeReads).toHaveBeenCalledTimes(history.length)
    expect(view.container.querySelector('[data-group="process:history"]')).not.toBeNull()
  })

  it('admits a live member published later into an existing open historical group', async () => {
    const f = fixture()
    const old = assistant('assistant:1', 'already visible', { closed: true })
    const entries = [{ kind: 'group', key: 'process:1' } as Entry]
    f.group('process:1', [old.key], { closed: false })
    f.set([old], entries, 'replace')
    const view = render(f.tree())
    const answer = 'live member arrives after the raw source '.repeat(12)
    const next = assistant('assistant:2', answer, { status: 'running' })
    await act(async () => { f.set([old, next], entries, 'append', true) })
    await act(async () => { f.publishNodes(); f.group('process:1', [old.key, next.key]) })
    expect(text(view.container, old.key)).toBe('already visible')
    await until(() => (text(view.container, next.key)?.length ?? 0) > 0)
    expect(text(view.container, next.key)!.length).toBeLessThan(answer.length)
    await until(() => text(view.container, next.key) === answer)
  })

  it.each(['image', 'other'] as const)('keeps live %s blocks behind the unsealed text that precedes them', async (kind: 'image' | 'other') => {
    const f = fixture()
    const view = render(f.tree())
    const answer = 'ordered text must finish first '.repeat(8)
    const extra: AssistantBlock = kind === 'image'
      ? { kind: 'image', attachment: {} as never }
      : { kind: 'other', block: { type: 'future-block', value: 1 } }
    const makeNode = (sealedText: boolean) => assistant('assistant:1', '', { status: 'running',
      blocks: [{ kind: 'text', text: answer }, extra], sealed: [sealedText, true] })
    await act(async () => { f.set([makeNode(false)]); view.rerender(f.tree()) })
    await until(() => text(view.container, 'assistant:1')?.length === answer.length)
    expect(kind === 'image'
      ? row(view.container, 'assistant:1')?.querySelector('img[data-block="1"]')
      : row(view.container, 'assistant:1')?.querySelector('pre[data-other="1"]')).toBeNull()
    await act(async () => { f.set([makeNode(true)]); view.rerender(f.tree()) })
    await until(() => kind === 'image'
      ? row(view.container, 'assistant:1')?.querySelector('img[data-block="1"]') !== null
      : row(view.container, 'assistant:1')?.querySelector('pre[data-other="1"]') !== null)
  })

  it.each(['expanded', 'collapsed'] as const)('retains a manually %s reasoning disclosure when a history row starts streaming', async (state: 'expanded' | 'collapsed') => {
    const follow = vi.spyOn(followHost, 'FollowHost')
    const f = fixture({ expanded: true })
    const view = render(f.tree())
    const key = 'assistant:1'
    const original = 'historical reasoning paragraph stays attached'
    const makeNode = (textValue: string) => assistant(key, '', { status: 'running',
      blocks: [{ kind: 'reasoning', text: textValue }], sealed: [false] })
    await act(async () => { f.set([makeNode(original)], [entry(key)], 'replace'); view.rerender(f.tree()) })
    expect(follow).not.toHaveBeenCalled()
    const toggle = view.getByRole('button', { name: `toggle ${key}` })
    if (state === 'collapsed') fireEvent.click(toggle)
    else { fireEvent.click(toggle); fireEvent.click(toggle) }
    const article = row(view.container, key)!
    expect(article.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(state === 'collapsed')
    const continued = `${original} additional reasoning from the same assistant`
    await act(async () => { f.set([makeNode(continued)]); view.rerender(f.tree()) })
    expect(row(view.container, key)).toBe(article)
    expect(view.getByRole('button', { name: `toggle ${key}` })).toBe(toggle)
    expect(article.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(state === 'collapsed')
  })

  it('preserves a live official reasoning row and manual disclosure across playback toggles', async () => {
    const f = fixture({ expanded: true, settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const key = 'assistant:1'
    const answer = 'manual disclosure belongs to the native row '.repeat(20)
    await act(async () => {
      f.set([assistant(key, '', { status: 'running', blocks: [{ kind: 'reasoning', text: answer }] })])
      view.rerender(f.tree())
    })
    await until(() => (text(view.container, key)?.length ?? 0) > 0)
    const article = row(view.container, key)!
    const toggle = view.getByRole('button', { name: `toggle ${key}` })
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    expect(article.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(false)
    for (const enabled of [false, true]) {
      await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled }) })
      expect(row(view.container, key)).toBe(article)
      expect(view.getByRole('button', { name: `toggle ${key}` })).toBe(toggle)
      expect(article.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(false)
    }
  })

  it('keeps a settled historical assistant native when its step receives a new tool', async () => {
    const f = fixture()
    const old = assistant('assistant:1', 'already displayed', { closed: true })
    f.set([old], undefined, 'replace')
    const view = render(f.tree())
    const article = row(view.container, old.key)!
    await act(async () => { f.set([old, tool('tool:1')]); view.rerender(f.tree()) })
    expect(row(view.container, old.key)).toBe(article)
    expect(article.parentElement?.tagName).toBe('MAIN')
    expect(f.mounts.filter(key => key === old.key)).toHaveLength(1)
  })

  it('preserves the process-group disclosure state when smoothing is disabled and re-enabled', async () => {
    const f = fixture({ groupSelectors: true })
    const member = assistant('assistant:1', 'cached group member', { closed: true })
    f.group('process:1', [member.key])
    f.set([member], [{ kind: 'group', key: 'process:1' } as Entry], 'replace')
    const view = render(f.tree())
    const baseline = f.playback()!.baseline
    const toggle = view.container.querySelector<HTMLButtonElement>('[data-group-toggle="process:1"]')!
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(row(view.container, member.key)).toBeNull()
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
    expect(f.playback()!.baseline).toBe(baseline)
    expect(view.container.querySelector('[data-group-toggle="process:1"]')).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true }) })
    expect(f.playback()!.baseline).toBe(baseline)
    expect(view.container.querySelector('[data-group-toggle="process:1"]')).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps an unadmitted native slot empty until its assistant can enter', async () => {
    const f = fixture({ nativeSeats: true })
    const view = render(f.tree())
    const head = (sealed: boolean) => assistant('assistant:1', 'unsealed earlier reply', {
      status: sealed ? 'settled' : 'running', sealed: [sealed],
    })
    const following = assistant('assistant:2', 'queued reply '.repeat(30))
    await act(async () => { f.set([head(false), following]); view.rerender(f.tree()) })
    const seat = view.container.querySelector('[data-seat="assistant:2"]')!
    expect(seat.matches(':empty')).toBe(true)
    await until(() => text(view.container, 'assistant:1') === 'unsealed earlier reply')
    expect(seat.matches(':empty')).toBe(true)
    await act(async () => { f.set([head(true), following]); view.rerender(f.tree()) })
    await until(() => row(view.container, following.key) !== null)
    expect(view.container.querySelector('[data-seat="assistant:2"]')).toBe(seat)
    expect(seat.matches(':empty')).toBe(false)
  })

  it.each(['\n\n', `[source]: https://example.invalid/${'x'.repeat(200)}\n\n`])(
    'marks the whole response as layout-empty until the shipped Markdown renders content (%j)', async (prefix: string) => {
      const layout = layoutStyles()
      expect(liveAssistant([{ kind: 'text', text: ' \n' }])).toBeUndefined()
      const node = liveAssistant([{ kind: 'text', text: `${prefix}Visible response` }])!
      expect(node.visibility).toBe('visible')
      const f = fixture({ officialMarkdown: true, nativeLayout: true })
      const view = render(f.tree())
      await act(async () => { f.set([node], [entry(node.key, 'response')]); view.rerender(f.tree()) })
      const seat = view.container.querySelector('[data-seat]')!
      await until(() => seat.querySelector('[data-streaming]') !== null && seat.textContent === '')
      const native = seat.querySelector('[data-streaming]')
      expect(native).not.toBeNull()
      expect(seat.textContent).toBe('')
      const outer = seat.parentElement!
      expect(layout.collapses(outer)).toBe(true)
      expect(layout.spaces(outer)).toBe(false)
      expect(outer.getAttribute('data-smooth-empty')).toBe('assistant')
      expect(seat.getAttribute('data-smooth-empty')).toBe('assistant')
      expect(outer.getAttribute('data-smooth-layout-item')).toBe('empty')
      expect(outer.parentElement?.hasAttribute('data-smooth-layout')).toBe(true)
      await until(() => seat.textContent === 'Visible response', () => {
        if (seat.textContent === '') expect(layout.collapses(outer)).toBe(true)
      })
      expect(layout.collapses(outer)).toBe(false)
      expect(outer.hasAttribute('data-smooth-empty')).toBe(false)
      expect(seat.hasAttribute('data-smooth-empty')).toBe(false)
      expect(outer.getAttribute('data-smooth-layout-item')).toBe('content')
      expect(seat.querySelector('[data-streaming]')).toBe(native)
      await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
      expect(layout.collapses(outer)).toBe(false)
      expect(view.container.querySelector('[data-smooth-layout], [data-smooth-layout-item], [data-smooth-empty]')).toBeNull()
    })

  it.each([false, true].flatMap(thinkAutoExpand => [
    '<signature>', '<signature>private</signature>', '<signature>private</signature>\n\n',
  ].map(signature => ({ thinkAutoExpand, signature }))))(
    'does not admit signature-only reasoning (auto=$thinkAutoExpand, raw=$signature)', async ({ thinkAutoExpand, signature }: { thinkAutoExpand: boolean; signature: string }) => {
    const node = liveAssistant([{ kind: 'reasoning', text: signature }])!
    const f = fixture({ officialMarkdown: true, nativeSeats: true, groupSelectors: true,
      expanded: false, settings: { thinkAutoExpand } })
    const view = render(f.tree())
    const entries = [{ kind: 'group', key: 'process:signature' } as Entry]
    await act(async () => {
      f.group('process:signature', [{ key: node.key, groupPart: 'reasoning' }])
      f.set([node], entries)
      view.rerender(f.tree())
    })
    await paint(3)
    expect(view.container.querySelector('[data-group]')).toBeNull()
    // A later visible suffix must still wake the original source and group.
    const visible = liveAssistant([{ kind: 'reasoning', text: `${signature}${signature === '<signature>' ? 'private</signature>' : ''}Visible thought\n` }])!
    await act(async () => { f.set([visible], entries); view.rerender(f.tree()) })
    await until(() => view.container.querySelector('[data-group]') !== null)
    expect(view.container.textContent).toContain('官方:message.think')
  })

  it.each([false, true])('drains sealed signature-only reasoning before a following reply (auto=%s)', async (thinkAutoExpand: boolean) => {
    const f = fixture({ officialMarkdown: true, nativeSeats: true, groupSelectors: true, settings: { thinkAutoExpand } })
    const view = render(f.tree())
    const metadata = assistant('assistant:1', '', { status: 'running', sealed: [true],
      blocks: [{ kind: 'reasoning', text: '<signature>private</signature>' }] })
    const reply = assistant('assistant:2', 'Visible reply', { sealed: [true] })
    await act(async () => {
      f.group('process:metadata', [{ key: metadata.key, groupPart: 'reasoning' }])
      f.set([metadata, reply], [{ kind: 'group', key: 'process:metadata' } as Entry, entry(reply.key, 'response')])
      view.rerender(f.tree())
    })
    await until(() => view.container.textContent === 'Visible reply')
    expect(view.container.querySelector('[data-group]')).toBeNull()
    expect(f.playback()!.playback.read(JSON.stringify([metadata.key, 'wire:0'])).pending).toBe(false)
  })

  it('excludes retained empty seats from first-row and neighbour spacing without touching native content', async () => {
    const layout = layoutStyles()
    const f = fixture({ officialMarkdown: true, nativeLayout: true })
    const view = render(f.tree())
    const blank = assistant('assistant:1', '[source]: https://example.invalid/reference\n', { sealed: [true] })
    const following = tool('tool:2')
    await act(async () => { f.set([blank, following], [entry(blank.key, 'response'), entry(following.key)]); view.rerender(f.tree()) })
    await until(() => view.container.querySelector('aside') !== null)
    const empty = view.container.querySelector('[data-chat-node-key="assistant:1"]')!
    const card = view.container.querySelector('[data-chat-node-key="tool:2"]')!
    expect(layout.collapses(empty)).toBe(true)
    expect(layout.spaces(empty)).toBe(false)
    expect(layout.spaces(card)).toBe(false)
    expect(layout.marginTop(empty)).toBe('0')
    expect(layout.marginTop(card)).toBe('0')
    expect(layout.clearsInheritedGap(card)).toBe(true)
    // A real predecessor restores the normal gap. The older-history control
    // also keeps its own initial gap, without making the empty row count.
    const flow = empty.parentElement!
    const preceding = document.createElement('div')
    preceding.textContent = 'native user input'
    await act(async () => { flow.insertBefore(preceding, empty) })
    expect(layout.spaces(card)).toBe(true)
    expect(layout.marginTop(empty)).toBe('0')
    await act(async () => { preceding.remove() })
    const older = document.createElement('button')
    older.textContent = 'older history'
    flow.before(older)
    expect(layout.spaces(empty)).toBe(false)
    expect(layout.spaces(card)).toBe(true)
    // Normal response and status rows keep their own native gap policies.
    card.setAttribute('data-chat-group-part', 'response')
    expect(layout.clearsInheritedGap(card)).toBe(false)
    card.removeAttribute('data-chat-group-part')
    card.setAttribute('data-chat-running', '')
    expect(layout.clearsInheritedGap(card)).toBe(false)
    card.classList.add(nativeChatCss.running!)
    expect(layout.gapValue(card)).toBe('12px')
    card.classList.remove(nativeChatCss.running!)
    card.removeAttribute('data-chat-running')
    for (const kind of ['question-reply', 'turn-process']) {
      card.setAttribute('data-chat-flow-kind', kind)
      // Native response adjacency wins over the Turn header's own 16px rule.
      expect(layout.gapValue(card)).toBe('12px')
    }
    empty.removeAttribute('data-chat-group-part')
    expect(layout.gapValue(card)).toBe('16px')
    empty.setAttribute('data-chat-group-part', 'response')
    card.setAttribute('data-chat-flow-kind', 'tool-call')
    // ChatNodeSeat now sets the batch mark directly on the seat, not its bubble.
    await act(async () => { card.setAttribute('data-chat-steering-batch', 'start') })
    expect(card.hasAttribute('data-smooth-steering')).toBe(true)
    expect(layout.gapValue(card)).toBe('calc(44px + var(--dsh-content-font-delta, 0px))')
    await act(async () => { card.removeAttribute('data-chat-steering-batch') })
    expect(card.hasAttribute('data-smooth-steering')).toBe(false)
    expect(layout.clearsInheritedGap(card)).toBe(true)
    // An empty response must not add a response gap to an ordinary admitted input.
    const input = document.createElement('div')
    input.textContent = 'Admitted input'
    await act(async () => { empty.after(input) })
    input.setAttribute('data-inbox-admitting', '')
    expect(layout.clearsInheritedGap(input)).toBe(true)
    input.removeAttribute('data-inbox-admitting')
    for (const marker of ['data-submission-echo', 'data-pending-steering']) {
      input.setAttribute(marker, '')
      expect(layout.gapValue(input), marker).toBe('12px')
      input.removeAttribute(marker)
    }
    await act(async () => { input.remove() })
    empty.removeAttribute('data-chat-group-part')
    empty.classList.add(nativeChatCss.running!)
    card.setAttribute('data-pending-steering', '')
    expect(layout.gapValue(card)).toBe('0px')
  })

  it('does not accumulate sibling margins on queued seats inside the shipped process group', async () => {
    const layout = layoutStyles()
    const f = fixture({ officialGroup: true, officialMarkdown: true, nativeLayout: true })
    const view = render(f.tree())
    const head = (sealed: boolean) => assistant('assistant:1', 'visible open response', {
      status: sealed ? 'settled' : 'running', sealed: [sealed],
    })
    const queued = Array.from({ length: 32 }, (_, index) => tool(`tool:${index + 2}`))
    const entries = [{ kind: 'group', key: 'process:queue' } as Entry]
    await act(async () => {
      f.group('process:queue', [head(false).key, ...queued.map(node => node.key)])
      f.set([head(false), ...queued], entries)
      view.rerender(f.tree())
    })
    await until(() => view.container.querySelector('[data-step-process-content]')?.textContent === 'visible open response')
    const content = view.container.querySelector('[data-step-process-content]')!
    const seats = Array.from(content.children)
    expect(seats).toHaveLength(33)
    const waiting = seats.slice(1)
    // These are the real ChatGroupSeat/ChatNodeSeat nodes: the slot is empty,
    // but its parent Seat is not. Native .content spacing counts all 32 Seats.
    expect(waiting.every(seat => seat.querySelector('[data-slot]')?.matches(':empty'))).toBe(true)
    expect(waiting.every(seat => !seat.matches(':empty'))).toBe(true)
    expect(waiting.filter(layout.nativeGroupSpaces)).toHaveLength(32)
    expect(waiting.filter(layout.groupSpaces)).toHaveLength(0)
    expect(waiting.every(seat => layout.marginTop(seat) === '0')).toBe(true)
    expect(content.hasAttribute('data-smooth-layout-group')).toBe(true)
    await act(async () => { f.set([head(true), ...queued], entries); view.rerender(f.tree()) })
    await until(() => content.querySelector('aside') !== null)
    expect(content.children[1]).toBe(seats[1])
    expect(layout.groupSpaces(seats[1]!)).toBe(true)
  })

  it('ignores retained empty Markdown in group spacing while preserving images, code and stopped content', async () => {
    const layout = layoutStyles()
    const f = fixture({ officialGroup: true, officialMarkdown: true, nativeLayout: true })
    f.slot.mockImplementation((name: string) => name === 'conversation.chat.message.images'
      ? createElement('img', { alt: 'native image' }) : null)
    const view = render(f.tree())
    const blank = assistant('assistant:1', '[source]: https://example.invalid/reference\n', { sealed: [true] })
    const image = assistant('assistant:2', '', { sealed: [true], blocks: [{ kind: 'image', attachment: {} as never }] })
    const code = assistant('assistant:3', '```text\nvalue\n```', { sealed: [true] })
    const entries = [{ kind: 'group', key: 'process:content' } as Entry]
    await act(async () => {
      f.group('process:content', [blank.key, image.key, code.key])
      f.set([blank, image, code], entries)
      view.rerender(f.tree())
    })
    await until(() => view.container.querySelector('pre') !== null)
    const content = view.container.querySelector('[data-step-process-content]')!
    const [emptySeat, imageSeat, codeSeat] = Array.from(content.children)
    expect(layout.collapses(emptySeat!)).toBe(true)
    expect(layout.nativeGroupSpaces(imageSeat!)).toBe(true)
    expect(layout.groupSpaces(emptySeat!)).toBe(false)
    expect(layout.groupSpaces(imageSeat!)).toBe(false)
    expect(layout.groupSpaces(codeSeat!)).toBe(true)
    expect(layout.collapses(imageSeat!)).toBe(false)
    expect(layout.collapses(codeSeat!)).toBe(false)
    expect(imageSeat!.querySelector('img')).not.toBeNull()
    await act(async () => {
      f.set([blank, image, assistant(code.key, '', { status: 'interrupted', blocks: [] })], entries)
      view.rerender(f.tree())
    })
    expect(content.children[2]).toBe(codeSeat)
    expect(codeSeat!.textContent).toContain('官方:message.stopped')
    expect(layout.groupSpaces(codeSeat!)).toBe(true)
    expect(layout.collapses(codeSeat!)).toBe(false)
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
    expect(layout.marginTop(imageSeat!)).toBe('4px') // Disabled: the native group rule owns spacing again.
    expect(content.children[1]).toBe(imageSeat)
    expect(view.container.querySelector('[data-smooth-layout], [data-smooth-layout-group], [data-smooth-layout-item], [data-smooth-empty]')).toBeNull()
  })

  it('keeps a native image visible even when the response has no text', async () => {
    const layout = layoutStyles()
    const f = fixture({ officialMarkdown: true, nativeLayout: true })
    f.slot.mockImplementation((name: string) => name === 'conversation.chat.message.images'
      ? createElement('img', { alt: '', src: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///w==' }) : null)
    const view = render(f.tree())
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [true],
        blocks: [{ kind: 'image', attachment: {} as never }] })], [entry('assistant:1', 'response')])
      view.rerender(f.tree())
    })
    await until(() => view.container.querySelector('img') !== null)
    const outer = view.container.querySelector('[data-chat-node-key]')!
    expect(outer.textContent).toBe('')
    expect(layout.collapses(outer)).toBe(false)
  })

  it('preserves native code and a stopped marker after an empty live prefix', async () => {
    const layout = layoutStyles()
    const f = fixture({ officialMarkdown: true, nativeLayout: true })
    const view = render(f.tree())
    const publish = async (node: SourceNode) => act(async () => {
      f.set([node], [entry(node.key, 'response')]); view.rerender(f.tree())
    })
    await publish(assistant('assistant:1', '\n\n```text\nvalue\n```', { status: 'running', sealed: [true] }))
    await until(() => view.container.querySelector('pre') !== null)
    const outer = view.container.querySelector('[data-chat-node-key]')!
    expect(layout.collapses(outer)).toBe(false)
    await publish(assistant('assistant:1', '', { status: 'interrupted', blocks: [] }))
    expect(outer.textContent).toContain('官方:message.stopped')
    expect(layout.collapses(outer)).toBe(false)
  })

  it('keeps an empty custom atomic renderer mounted without a layout-bearing wrapper', async () => {
    const layout = layoutStyles()
    const f = fixture({ nativeLayout: true, managedKinds: ['context'] })
    const state = cell(false)
    let mounts = 0
    const Inner = () => {
      useState(() => { mounts++; return true })
      const visible = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot)
      return visible ? createElement('button', { 'aria-label': 'native action' }, createElement('svg')) : null
    }
    const Node = (props: ProbeOwner) => createElement(SessionPlaybackNode, { Inner, owner: props as never })
    const Flow = (props: ChatFlowSlotProps) => createElement(SessionPlaybackFlow, {
      Inner: f.FlowInner, props, settings: f.preferences, managedNodeKinds: new Set(['context']),
    })
    f.useRuntime(Flow, Node)
    const view = render(f.tree())
    await act(async () => { f.set([atomicCard('context:1', 'context')]); view.rerender(f.tree()) })
    await paint(2)
    const host = view.container.querySelector(`.${projectionCss.atomicHost}`)!
    expect(host).not.toBeNull()
    expect(host.matches(':empty')).toBe(true)
    expect(layout.hidesHost(host)).toBe(true)
    const outer = host.closest('[data-chat-node-key]')!
    expect(layout.collapses(outer)).toBe(true)
    expect(outer.getAttribute('data-smooth-empty')).toBe('atomic')
    expect(mounts).toBe(1)
    await act(async () => { state.set(true) })
    expect(view.container.querySelector(`.${projectionCss.atomicHost}`)).toBe(host)
    expect(host.matches(':empty')).toBe(false)
    expect(layout.hidesHost(host)).toBe(false)
    expect(layout.collapses(outer)).toBe(false)
    expect(outer.hasAttribute('data-smooth-empty')).toBe(false)
    expect(host.querySelector('button > svg')).not.toBeNull()
    expect(mounts).toBe(1)
    await act(async () => { state.set(false) })
    expect(view.container.querySelector(`.${projectionCss.atomicHost}`)).toBe(host)
    expect(layout.hidesHost(host)).toBe(true)
    expect(layout.collapses(outer)).toBe(true)
    expect(outer.getAttribute('data-smooth-empty')).toBe('atomic')
    expect(mounts).toBe(1)
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
    expect(view.container.querySelector('[data-smooth-layout], [data-smooth-layout-item], [data-smooth-empty]')).toBeNull()
  })

  it('keeps an initially empty running assistant slot empty while its first live block waits', async () => {
    const f = fixture({ officialMarkdown: true, nativeSeats: true })
    const view = render(f.tree())
    const head = (sealed: boolean) => assistant('assistant:1', 'earlier reply stays open', {
      status: sealed ? 'settled' : 'running', sealed: [sealed],
    })
    const empty = assistant('assistant:2', '', { status: 'running', blocks: [] })
    await act(async () => { f.set([head(false), empty]); view.rerender(f.tree()) })
    const seat = view.container.querySelector('[data-seat="assistant:2"]')!
    expect(seat.matches(':empty')).toBe(true)

    const following = assistant(empty.key, 'first queued text', { status: 'running', sealed: [true] })
    await act(async () => { f.set([head(false), following]); view.rerender(f.tree()) })
    await paint(2)
    expect(seat.matches(':empty')).toBe(true)
    expect(f.playback()!.playback.read(JSON.stringify([empty.key, 'wire:0'])))
      .toMatchObject({ text: '', entered: false, pending: true })

    await act(async () => { f.set([head(true), following]); view.rerender(f.tree()) })
    await until(() => seat.textContent === 'first queued text')
    expect(view.container.querySelector('[data-seat="assistant:2"]')).toBe(seat)
  })

  it.each([
    { label: 'no blocks', blocks: [] },
    { label: 'empty text', blocks: [{ kind: 'text', text: '' }] },
    { label: 'whitespace text', blocks: [{ kind: 'text', text: ' \n' }] },
    { label: 'whitespace reasoning', blocks: [{ kind: 'reasoning', text: ' \n' }] },
    { label: 'tool heads only', blocks: [{ kind: 'tool-call', callId: 'call:1', name: 'tool', argsRaw: '{}' }] },
  ])('does not admit a static running assistant with $label', ({ blocks }: { blocks: AssistantBlock[] }) => {
    const f = fixture({ officialMarkdown: true, nativeSeats: true })
    f.set([assistant('assistant:1', '', { status: 'running', blocks })], undefined, 'replace')
    const view = render(f.tree())
    expect(view.container.querySelector('[data-seat="assistant:1"]')?.matches(':empty')).toBe(true)
  })

  it('restores native empty markup while disabled without admitting it when re-enabled', async () => {
    const f = fixture({ officialMarkdown: true, nativeSeats: true })
    const view = render(f.tree())
    const empty = assistant('assistant:2', '', { status: 'running', blocks: [] })
    const head = assistant('assistant:1', 'earlier reply stays open', { status: 'running', sealed: [false] })
    await act(async () => { f.set([head, empty]); view.rerender(f.tree()) })
    const seat = view.container.querySelector('[data-seat="assistant:2"]')!
    expect(seat.matches(':empty')).toBe(true)
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
    expect(seat.querySelector('[data-streaming]')).not.toBeNull()
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true }) })
    expect(seat.matches(':empty')).toBe(true)
    await act(async () => {
      // Disable adopts existing text. A fresh live suffix creates the next
      // unsealed barrier; the old prefix must not be replayed to make one.
      f.set([
        assistant(head.key, 'earlier reply stays open with a new live suffix', { status: 'running', sealed: [false] }),
        assistant(empty.key, 'queued after enabling', { status: 'running', sealed: [true] }),
      ])
      view.rerender(f.tree())
    })
    await paint(2)
    expect(seat.matches(':empty')).toBe(true)
  })

  it('keeps historical content mounted while a new block waits and preserves an empty stopped marker', async () => {
    const f = fixture({ officialMarkdown: true, nativeSeats: true })
    const historical = assistant('assistant:2', 'historical visible text', { status: 'running', sealed: [true] })
    f.set([historical], undefined, 'replace')
    const view = render(f.tree())
    const seat = view.container.querySelector('[data-seat="assistant:2"]')!
    const native = seat.querySelector('[data-streaming]')!
    expect(seat.textContent).toBe('historical visible text')
    await act(async () => {
      f.set([
        assistant('assistant:1', 'earlier open live text', { status: 'running', sealed: [false] }),
        assistant(historical.key, '', { status: 'running', sealed: [true, true], blocks: [
          { kind: 'text', text: 'historical visible text' }, { kind: 'text', text: 'queued suffix' },
        ] }),
        assistant('assistant:3', '', { status: 'interrupted', blocks: [] }),
      ])
      view.rerender(f.tree())
    })
    await paint(2)
    expect(seat.querySelector('[data-streaming]')).toBe(native)
    expect(seat.textContent).toBe('historical visible text')
    expect(view.container.querySelector('[data-seat="assistant:3"]')?.textContent).toBe('官方:message.stopped')
  })

  it.each([false, true])('queues the model retry row behind open text (grouped: %s)', async (grouped: boolean) => {
    const f = fixture({ nativeSeats: true })
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    ctx.slots.register({ name: 'root', children: {
      'conversation.chat.flow': { kind: 'single', scope: 'session' },
      'conversation.chat.node': { kind: 'keyed', scope: 'session' },
    } } as never, () => null)
    ctx.slots.register({ name: 'conversation.chat.flow' } as never, f.FlowInner as never)
    for (const key of ['assistant-step', 'model-retry', 'turn-error']) {
      ctx.slots.register({ name: 'conversation.chat.node', key } as never, f.NodeInner as never)
    }
    ctx.provide('sessions', f.sessions as never)
    const plugin = ctx.plugin({ inject: [...inject], apply })
    await plugin.await()
    const flow = ctx.slots.entries('conversation.chat.flow')[0]!
    const renderNode = (props: ProbeOwner) => {
      const node = ctx.slots.entries('conversation.chat.node').find(item => item.options.key === props.node.kind)!
      return createElement(node.component as ComponentType<ProbeOwner>, props)
    }
    f.useRuntime(flow.component as ComponentType<ChatFlowSlotProps>, renderNode)
    const view = render(f.tree())
    try {
      const head = (sealed: boolean) => assistant('assistant:1', 'earlier open reply', {
        status: sealed ? 'settled' : 'running', sealed: [sealed],
      })
      const retry = { ...atomicCard('retry:2', 'context'), kind: 'model-retry' } as unknown as SourceNode
      const following = assistant('assistant:3', 'text after retry')
      if (grouped) f.group('process:retry', [retry.key])
      const entries = [entry('assistant:1'), grouped ? { kind: 'group', key: 'process:retry' } as Entry : entry(retry.key), entry(following.key)]
      await act(async () => { f.set([head(false), retry, following], entries); view.rerender(f.tree()) })
      await paint(3)
      expect(row(view.container, retry.key)).toBeNull()
      expect(row(view.container, following.key)).toBeNull()
      if (grouped) expect(view.container.querySelector('[data-group="process:retry"]')).toBeNull()
      const unrelated = ctx.slots.entries('conversation.chat.node').find(item => item.options.key === 'turn-error')!
      expect(unrelated.component).toBe(f.NodeInner)

      await act(async () => { f.set([head(true), retry, following], entries); view.rerender(f.tree()) })
      await until(() => row(view.container, retry.key)?.querySelector('header')?.textContent === 'complete retry:2')
      await until(() => text(view.container, following.key) === 'text after retry')
    } finally {
      view.unmount()
      plugin.dispose()
    }
  })

  it('keeps native retry countdown and status current after queued admission', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const f = fixture({ officialRetry: true, nativeSeats: true, managedKinds: ['assistant-step', 'model-retry'] })
    const view = render(f.tree())
    const head = (sealed: boolean) => assistant('assistant:1', 'open reply before retry', {
      status: sealed ? 'settled' : 'running', sealed: [sealed],
    })
    const retry = (state: 'scheduled' | 'started' | 'cancelled', inFlight = false, attempt = 1): SourceNode => {
      const current = { kind: 'model-retry', seq: 250 + attempt, time: 0, turn: 1, step: 1,
        retry: attempt, maxRetries: 3, mode: 'normal', delayMs: 5000, retryState: state,
        failure: { message: 'native failure detail', code: 'NETWORK' } }
      return { ...atomicCard('retry:2', 'context'), kind: 'model-retry',
        data: { current, attempts: [current], inFlight, failed: false } } as unknown as SourceNode
    }
    const publish = async (sealed: boolean, state: 'scheduled' | 'started' | 'cancelled', inFlight = false, attempt = 1) => act(async () => {
      f.set([head(sealed), retry(state, inFlight, attempt), assistant('assistant:3', 'reply after retry')])
      view.rerender(f.tree())
    })
    try {
      await publish(false, 'scheduled')
      await paint(3)
      expect(view.container.querySelector('[data-retry-row]')).toBeNull()
      await publish(true, 'scheduled')
      await until(() => view.container.querySelector('[data-retry-row]') !== null)
      const native = view.container.querySelector('[data-retry-row]')!
      expect(native.textContent).toContain('retry in 5s')
      await act(async () => { vi.advanceTimersByTime(2000) })
      await paint(2)
      expect(native.textContent).toContain('retry in 3s')
      expect(native.textContent).not.toContain('retry in 5s')
      const disclosure = native.querySelector('[aria-expanded]')!
      fireEvent.click(disclosure)
      await paint(2)
      expect(native.textContent).toContain('native failure detail')
      await publish(true, 'started', true)
      await paint(2)
      expect(view.container.querySelector('[data-retry-row]')).toBe(native)
      expect(disclosure.getAttribute('aria-expanded')).toBe('true')
      expect(native.getAttribute('data-active')).not.toBeNull()
      expect(native.textContent).toContain('官方:message.retry.active 1/3')
      await act(async () => { vi.advanceTimersByTime(1000) })
      await paint(2)
      expect(native.textContent).toContain('retry in 5s')
      await publish(true, 'scheduled', false, 2)
      await paint(2)
      expect(native.textContent).toContain('官方:message.retry.active 2/3')
      await publish(true, 'cancelled', false, 2)
      await paint(2)
      expect(native.hasAttribute('data-active')).toBe(false)
      expect(native.textContent).toContain('官方:message.retry.cancelled 2/3')
      await until(() => text(view.container, 'assistant:3') === 'reply after retry')
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it.each([false, true])('queues the native turn-tail behind a closed final response using the real end seq (strict=%s)', async (strict: boolean) => {
    const f = fixture({ strict, officialTurnTail: true, managedKinds: ['assistant-step', 'tool-call', 'turn-tail'] })
    const view = render(f.tree())
    const answer = 'final response still revealing after the backend closed '.repeat(12)
    const final = assistant('assistant:1', answer, { closed: true })
    const tail = turnTail(1, 200)
    const nextAnswer = 'next response must wait for the file summary'
    const following = assistant('assistant:3', nextAnswer)
    const summary = () => view.container.querySelector('[data-turn-tail="1"] header')?.textContent ?? ''
    await act(async () => { f.set([final, tail, following]); view.rerender(f.tree()) })
    expect(f.playback()!.baseline.isLiveSeq(200)).toBe(true)
    expect(f.playback()!.baseline.isLiveSeq(200.1)).toBe(false)
    await paint(4)
    expect(text(view.container, final.key)!.length).toBeGreaterThan(0)
    expect(text(view.container, final.key)!.length).toBeLessThan(answer.length)
    expect(view.container.querySelector('[data-turn-tail]')).toBeNull()
    expect(row(view.container, following.key)).toBeNull()
    await until(() => text(view.container, final.key) === answer, () => {
      if (text(view.container, final.key) !== answer) expect(view.container.querySelector('[data-turn-tail]')).toBeNull()
    })
    await until(() => summary().length > 0)
    expect(summary().length).toBeLessThan(f.tailContent.getSnapshot().label.length)
    expect(row(view.container, following.key)).toBeNull()
    await until(() => text(view.container, following.key) === nextAnswer)
    expect(summary()).toBe(f.tailContent.getSnapshot().label)
    const owner = f.slot.mock.calls.find((call: [string, Record<string, unknown>]) => call[0] === 'conversation.chat.turnTail')![1]
    expect(owner).toMatchObject({ seq: 200, openFile: f.extras.openFile })
    expect(owner.turn).toBe(tail.location.kind === 'turn' ? tail.location.turn : undefined)
  })

  it('holds a late native turn-tail until an already visible response receives its protocol seal', async () => {
    const f = fixture({ officialTurnTail: true, managedKinds: ['assistant-step', 'turn-tail'] })
    const view = render(f.tree())
    const answer = 'the entire visible response is still an open source'
    const running = assistant('assistant:1', answer, { status: 'running', closed: true })
    const tail = turnTail(1, 200)
    // The end packet is live before its native entry is published to the Flow.
    await act(async () => { f.set([running, tail], [entry(running.key)]); view.rerender(f.tree()) })
    await until(() => text(view.container, running.key) === answer)
    await act(async () => { f.set([running, tail]); view.rerender(f.tree()) })
    await paint(8)
    expect(view.container.querySelector('[data-turn-tail]')).toBeNull()
    expect(f.playback()!.baseline.isLiveSeq(200)).toBe(true)
    await act(async () => { f.set([assistant('assistant:1', answer, { closed: true }), tail]); view.rerender(f.tree()) })
    await until(() => view.container.querySelector('[data-turn-tail] header')?.textContent === f.tailContent.getSnapshot().label)
  })

  it.each(['replace', 'prepend'] as const)('shows %s native turn-tail history without entering the playback ledger', async (kind: 'replace' | 'prepend') => {
    const f = fixture({ officialTurnTail: true, managedKinds: ['assistant-step', 'turn-tail'] })
    const view = render(f.tree())
    const register = vi.spyOn(PlaybackScope.prototype, 'register')
    const upsert = vi.spyOn(SessionPlayback.prototype, 'upsert')
    const history = assistant('assistant:1', 'complete historical final response', { closed: true })
    const tail = turnTail(1, 200)
    await act(async () => { f.set([history, tail], [entry(history.key), entry(tail.key)], kind); view.rerender(f.tree()) })
    expect(text(view.container, history.key)).toBe('complete historical final response')
    expect(view.container.querySelector('[data-turn-tail] header')?.textContent).toBe(f.tailContent.getSnapshot().label)
    expect(f.playback()!.baseline.isLiveSeq(200)).toBe(false)
    expect(register).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect((f.playback()!.playback as unknown as { sourceListeners: Map<string, unknown> }).sourceListeners.size).toBe(0)
  })

  it('keeps the admitted native turn-tail instance, file action and disclosure state across live updates and enable changes', async () => {
    const f = fixture({ strict: true, officialTurnTail: true, managedKinds: ['assistant-step', 'turn-tail'] })
    const view = render(f.tree())
    const tail = turnTail(1, 200)
    await act(async () => { f.set([assistant('assistant:1', 'completed answer'), tail]); view.rerender(f.tree()) })
    await until(() => view.container.querySelector('[data-turn-tail] header')?.textContent === f.tailContent.getSnapshot().label)
    const native = view.container.querySelector('[data-turn-tail]')!
    const toggle = native.querySelector<HTMLButtonElement>('[data-tail-toggle]')!
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const open = native.querySelector<HTMLButtonElement>('[data-tail-open]')!
    await until(() => open.textContent === 'src/edited.ts')
    fireEvent.click(open)
    expect(f.extras.openFile).toHaveBeenLastCalledWith('src/edited.ts')
    const register = vi.spyOn(PlaybackScope.prototype, 'register')
    await act(async () => { f.tailContent.set({ label: '已编辑 5 个文件 +90 -1', path: 'src/changed.ts' }) })
    await until(() => native.querySelector('header')?.textContent === '已编辑 5 个文件 +90 -1' && open.textContent === 'src/changed.ts')
    expect(view.container.querySelector('[data-turn-tail]')).toBe(native)
    expect(native.querySelector('[data-tail-open]')).toBe(open)
    expect(register).not.toHaveBeenCalled()
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
    expect(view.container.querySelector('[data-turn-tail]')).toBe(native)
    expect(native.querySelector('[data-tail-toggle]')).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(open.textContent).toBe('src/changed.ts')
    fireEvent.click(open)
    expect(f.extras.openFile).toHaveBeenLastCalledWith('src/changed.ts')
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true }) })
    expect(view.container.querySelector('[data-turn-tail]')).toBe(native)
    expect(native.querySelector('[data-tail-open]')).toBe(open)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(native.querySelector('header')?.textContent).toBe('已编辑 5 个文件 +90 -1')
    await paint(8)
    expect(open.textContent).toBe('src/changed.ts')
  })

  it.each([false, true])('adopts a pending turn-tail on disable without replaying its file summary on enable (initially disabled=%s)', async (disabled: boolean) => {
    const f = fixture({ officialTurnTail: true, managedKinds: ['assistant-step', 'turn-tail'], settings: { enabled: !disabled } })
    const view = render(f.tree())
    const answer = 'long final response before the native file summary '.repeat(20)
    await act(async () => { f.set([assistant('assistant:1', answer), turnTail(1, 200)]); view.rerender(f.tree()) })
    if (!disabled) {
      await paint(4)
      expect(view.container.querySelector('[data-turn-tail]')).toBeNull()
      await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
    }
    expect(text(view.container, 'assistant:1')).toBe(answer)
    const native = view.container.querySelector('[data-turn-tail]')!
    expect(native.querySelector('header')?.textContent).toBe(f.tailContent.getSnapshot().label)
    fireEvent.click(native.querySelector('[data-tail-toggle]')!)
    const open = native.querySelector('[data-tail-open]')!
    fireEvent.click(open)
    expect(f.extras.openFile).toHaveBeenLastCalledWith('src/edited.ts')
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true }) })
    expect(view.container.querySelector('[data-turn-tail]')).toBe(native)
    expect(native.querySelector('[data-tail-open]')).toBe(open)
    expect(native.querySelector('header')?.textContent).toBe(f.tailContent.getSnapshot().label)
    await paint(8)
    expect(open.textContent).toBe('src/edited.ts')
  })

  it('releases a null native turn-tail without blocking the following response', async () => {
    const f = fixture({ strict: true, officialTurnTail: true, managedKinds: ['assistant-step', 'turn-tail'] })
    f.slot.mockImplementation(() => null)
    const view = render(f.tree())
    const following = 'response after an empty deliverables tail'
    await act(async () => {
      f.set([assistant('assistant:1', 'preceding answer'), turnTail(1, 200), assistant('assistant:3', following)])
      view.rerender(f.tree())
    })
    await until(() => text(view.container, 'assistant:3') === following)
    expect(view.container.querySelector('[data-turn-tail]')).toBeNull()
    expect(f.slot.mock.calls.some((call: [string, Record<string, unknown>]) => call[0] === 'conversation.chat.turnTail')).toBe(true)
    expect(f.playback()!.playback.read(JSON.stringify(['tail:1', -1]))).toMatchObject({ entered: true, pending: false })
  })

  it('keeps native Flow mounted and skips playback sources while the feature is disabled', () => {
    const f = fixture({ settings: { enabled: false } })
    const history = Array.from({ length: 60 }, (_, index) => assistant(`assistant:${index + 1}`,
      `native answer ${index}`, { closed: true }))
    f.set(history, history.map(node => entry(node.key)), 'replace')
    const register = vi.spyOn(PlaybackScope.prototype, 'register')
    const upsert = vi.spyOn(SessionPlayback.prototype, 'upsert')
    const view = render(f.tree())
    expect(view.container.querySelectorAll('article[data-node]')).toHaveLength(history.length)
    expect(f.playback()?.active).toBe(false)
    expect(register).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
  })

  it.each([
    { strict: false, controlScroll: false }, { strict: true, controlScroll: false },
    { strict: false, controlScroll: true }, { strict: true, controlScroll: true },
  ])('serializes preparing tool titles and late visible summaries, including title-only cards ($strict/$controlScroll)', async ({ strict, controlScroll }: { strict: boolean; controlScroll: boolean }) => {
    const f = fixture({ strict, nativeToolRows: true, settings: { controlScroll } })
    const view = render(f.tree())
    const names = ['job_output', 'job_output', 'grep', 'read', 'grep']
    const titles = ['读取任务输出', '读取任务输出', '搜索文件内容', '读取', '搜索文件内容']
    const summaries = ['bash:first · completed', 'bash:second · completed', 'class ConversationBinding|publish', '/usr/local/lib/long/source.ts', '']
    const cards = names.map((name, index) => {
      const card = tool(`tool:${index + 1}`)
      return { ...card,
        location: { kind: 'step', turn: { turn: 1, status: 'open' }, step: { turn: 1, step: 1, status: 'open' } },
        data: { root: { callId: card.key, name, title: titles[index], phase: 'preparing', text: '' } } } as unknown as SourceNode
    })
    const publish = async () => act(async () => { f.set([...cards, assistant('assistant:6', 'response after every tool')]); view.rerender(f.tree()) })
    const summary = (key: string) => row(view.container, key)?.querySelector('[data-tool-summary]')?.textContent ?? ''
    await publish()
    expect(row(view.container, cards[0]!.key)?.querySelector('[data-disclosure-row]')?.textContent).toBe(titles[0])
    await paint(8)
    expect(cards.slice(1).map(card => row(view.container, card.key))).toEqual([null, null, null, null])
    expect(row(view.container, 'assistant:6')).toBeNull()
    // Dispatch fills the summaries, but execution and the final job status can still be pending.
    for (let index = 0; index < cards.length; index++) {
      const card = cards[index]!
      cards[index] = { ...card, data: { root: { ...(card.data as unknown as { root: object }).root,
        phase: 'start', text: index === 0 ? 'bash:first · running' : summaries[index] } } } as unknown as SourceNode
    }
    await publish()
    await until(() => summary(cards[0]!.key) === 'bash:first · running')
    expect(cards.slice(1).every(card => row(view.container, card.key) === null)).toBe(true)
    for (let index = 0; index < cards.length; index++) {
      const card = cards[index]!
      const { phase: _phase, ...root } = (card.data as unknown as { root: { phase: string; name: string; text: string; title: string } }).root
      cards[index] = { ...card, data: { root: { ...root, kind: 'tool-result', text: summaries[index] } } } as unknown as SourceNode
    }
    // All parallel tools settle together. Their visible summaries must still drain one at a time.
    await publish()
    let partial = false
    await until(() => text(view.container, 'assistant:6') === 'response after every tool', () => {
      for (let index = 0; index < cards.length; index++) {
        const key = cards[index]!.key
        if (row(view.container, key) === null) continue
        expect(row(view.container, key)?.querySelector('[data-disclosure-row]')?.textContent?.startsWith(titles[index]!)).toBe(true)
        for (let prior = 0; prior < index; prior++) expect(summary(cards[prior]!.key)).toBe(summaries[prior])
        const visible = summary(key)
        partial ||= visible.length > 0 && visible.length < summaries[index]!.length
        expect(row(view.container, key)?.querySelector('pre[hidden]')?.textContent).toBe('hidden tool output')
        expect(row(view.container, key)?.querySelectorAll('pre')).toHaveLength(1)
      }
      if (row(view.container, 'assistant:6')) expect(cards.every((card, index) => summary(card.key) === summaries[index])).toBe(true)
    })
    expect(partial).toBe(true)
    expect(f.mounts.filter(key => key.startsWith('tool:'))).toEqual(cards.flatMap(card => strict ? [card.key, card.key] : [card.key]))
  })

  it('keeps the reader in long history while out-of-order tool results drain through the real scroll follower', async () => {
    const f = fixture({ nativeToolRows: true, settings: { controlScroll: true } })
    const history = Array.from({ length: 80 }, (_, index) => assistant(`assistant:${index + 1}`,
      `cached answer ${index}`, { turn: index + 1, closed: true }))
    f.set(history, undefined, 'replace')
    const port = document.createElement('div')
    const transcript = document.createElement('div')
    port.setAttribute('data-conversation-scroll', '')
    transcript.setAttribute('data-chat-transcript', '')
    port.append(transcript)
    document.body.append(port)
    let height = 4000
    Object.defineProperties(port, { clientHeight: { value: 500 }, scrollHeight: { get: () => height } })
    port.scrollTop = height - port.clientHeight
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === port) return new DOMRect(0, 0, 320, port.clientHeight)
      if (this === transcript) return new DOMRect(0, -port.scrollTop, 320, height)
      return new DOMRect(0, height - port.scrollTop - 48, 320, 48)
    })
    const view = render(f.tree(), { container: transcript })
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const read = (index: number, summary?: string) => readCard(index, summary, 81)
      const first = read(81)
      const reply = assistant('assistant:84', 'all three reads finished', { turn: 81 })
      const cached = row(transcript, 'assistant:1')
      expect(cached?.textContent).toContain('cached answer 0')
      const summary = (key: string) => row(transcript, key)?.querySelector('[data-tool-summary]')?.textContent ?? ''
      await act(async () => {
        height += 48
        f.set([...history, first, read(82), read(83), reply])
        view.rerender(f.tree())
      })
      await until(() => port.hasAttribute('data-follow-owned'))
      expect(row(transcript, first.key)?.querySelector('[data-disclosure-row]')?.textContent).toBe('读取')
      fireEvent.wheel(port, { deltaY: -90 })
      expect(port.hasAttribute('data-follow-owned')).toBe(false)
      const readerTop = port.scrollTop
      expect(readerTop).toBeLessThan(height - port.clientHeight)
      // The wheel gesture expires before any result arrives. Reader ownership must outlive it.
      await act(async () => { timestamp += 1000; vi.advanceTimersByTime(1000) })

      // Publish keyed updates only. Later calls finish before the head has a summary.
      f.seenNodes.length = 0
      const second = read(82, '/src/second.ts')
      const third = read(83, '/src/third.ts')
      await act(async () => { f.set([...history, first, second, third, reply]) })
      await paint(4)
      expect(row(transcript, second.key)).toBeNull()
      expect(row(transcript, third.key)).toBeNull()
      expect(row(transcript, reply.key)).toBeNull()
      const path = '/src/first-with-a-late-summary.ts'
      await act(async () => { f.set([...history, read(81, path), second, third, reply]) })
      await until(() => summary(first.key).length > 0)
      expect(summary(first.key).length).toBeLessThan(path.length)
      expect(row(transcript, second.key)).toBeNull()
      await until(() => row(transcript, second.key) !== null)
      expect(summary(first.key)).toBe(path)
      height += 96
      await until(() => row(transcript, third.key) !== null)
      expect(summary(second.key)).toBe('/src/second.ts')
      expect(port.scrollTop).toBe(readerTop)
      await until(() => row(transcript, reply.key) !== null)
      expect(summary(third.key)).toBe('/src/third.ts')
      await until(() => text(transcript, reply.key) === 'all three reads finished')
      expect(port.scrollTop).toBe(readerTop)
      expect(port.hasAttribute('data-follow-owned')).toBe(false)
      expect(row(transcript, 'assistant:1')).toBe(cached)
      expect(new Set(f.seenNodes.map(({ node }) => node.key))).toEqual(new Set([first.key, second.key, third.key, reply.key]))
    } finally {
      view.unmount()
      vi.useRealTimers()
      port.remove()
    }
  })

  it('releases queued tools when the native process group closes and keeps late results on reopen', async () => {
    const f = fixture({ officialGroup: true, stepGrouping: 'collapsed', nativeToolRows: true })
    const anchor = assistant('assistant:1', 'existing open process')
    const group = { kind: 'group', key: 'process:reads' } as Entry
    f.group(group.key, [anchor.key])
    f.set([anchor], [group], 'replace')
    const view = render(f.tree())
    const toggle = view.container.querySelector<HTMLButtonElement>('button[data-process-activity]')!
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const reply = assistant('assistant:4', 'reply outside the process')
    const entries = [group, entry(reply.key)]
    await act(async () => {
      f.group(group.key, [anchor.key, 'tool:2', 'tool:3'])
      f.set([anchor, readCard(2), readCard(3), reply], entries)
      view.rerender(f.tree())
    })
    await paint(4)
    expect(row(view.container, 'tool:2')).not.toBeNull()
    expect(row(view.container, 'tool:3')).toBeNull()
    expect(row(view.container, reply.key)).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-step-process-body]')?.hasAttribute('hidden')).toBe(true)
    await until(() => text(view.container, reply.key) === 'reply outside the process')
    const answer = row(view.container, reply.key)
    await act(async () => {
      f.set([anchor, readCard(2, '/a.ts'), readCard(3, '/b.ts'), reply], entries)
    })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect([...view.container.querySelectorAll('[data-tool-summary]')].map(node => node.textContent)).toEqual(['/a.ts', '/b.ts'])
    expect(row(view.container, reply.key)).toBe(answer)
    expect(text(view.container, reply.key)).toBe('reply outside the process')
  })

  it.each(['step', 'turn', 'hidden', 'folded', 'disabled', 'interrupted'] as const)('releases a title-only preparing tool when %s ends its visible playback', async (ending: 'step' | 'turn' | 'hidden' | 'folded' | 'disabled' | 'interrupted') => {
    const f = fixture({ nativeToolRows: true })
    const view = render(f.tree())
    const card = { ...tool('tool:1'), visibility: 'visible',
      location: { kind: 'step', turn: { turn: 1, status: 'open' }, step: { turn: 1, step: 1, status: 'open' } },
      data: { root: { name: 'grep', title: '搜索文件内容', text: '', phase: 'preparing' } },
    } as unknown as SourceNode
    const next = assistant('assistant:2', 'response after an empty tool')
    await act(async () => { f.set([card, next]); view.rerender(f.tree()) })
    await paint(4)
    expect(row(view.container, card.key)?.querySelector('[data-disclosure-row]')?.textContent).toBe('搜索文件内容')
    expect(row(view.container, next.key)).toBeNull()
    await act(async () => {
      if (ending === 'disabled') f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false })
      else if (ending === 'folded') f.playback()!.setFlag(`hidden:${JSON.stringify([card.key, ''])}`, 'test-fold', true)
      else f.set([{ ...card,
        ...(ending === 'hidden' ? { visibility: 'hidden' } : {}),
        location: { kind: 'step',
          step: { turn: 1, step: 1, status: ending === 'step' ? 'closed' : 'open' },
          turn: { turn: 1, status: ending === 'turn' || ending === 'interrupted' ? 'closed' : 'open',
            ...(ending === 'interrupted' ? { end: { data: { reason: { kind: 'aborted' } } } } : {}) },
        },
      } as unknown as SourceNode, next])
    })
    await until(() => text(view.container, next.key) === 'response after an empty tool')
  })

  it('keeps live atomic payload updates behind the native presentation and DOM text barriers without re-registering', async () => {
    type HostProps = Parameters<typeof followHost.FollowHost>[0]
    const gates = new Map<string, HostProps>()
    const NativeFollowHost = followHost.FollowHost
    vi.spyOn(followHost, 'FollowHost').mockImplementation((props: HostProps) => {
      if (props.externalHost) return createElement(NativeFollowHost, props)
      const child = props.children as ReactElement<{ node?: SourceNode }>
      const key = child.props.node?.key
      if (key !== undefined && props.onEntranceSettled !== undefined) gates.set(key, props)
      return createElement('div', { ref: props.hostRef }, props.children)
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 300, bottom: 120, width: 300, height: 120,
      toJSON: () => ({}),
    })
    const port = document.createElement('div')
    port.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(port, 'clientHeight', { configurable: true, value: 500 })
    document.body.appendChild(port)
    const f = fixture({ settings: { controlScroll: true } })
    const view = render(f.tree(), { container: port })
    try {
      const card = tool('tool:1')
      const following = assistant('assistant:2', 'answer after the live card drains')
      let payload = 'live native tool payload '.repeat(40)
      const updatedCard = () => ({ ...card, data: { root: { callId: card.key, text: payload } } }) as SourceNode
      await act(async () => {
        f.set([updatedCard(), following])
        view.rerender(f.tree())
      })
      const header = () => row(view.container, card.key)?.querySelector('header')?.textContent ?? ''
      expect(row(view.container, card.key)).not.toBeNull()
      expect(gates.get(card.key)?.entrance).toBe(true)
      await paint(4)
      expect(row(view.container, following.key)).toBeNull()
      await act(async () => { gates.get(card.key)!.onEntranceSettled!() })
      await until(() => header().length > 0)
      expect(header().length).toBeLessThan(payload.length)
      const register = vi.spyOn(PlaybackScope.prototype, 'register')
      const upsert = vi.spyOn(SessionPlayback.prototype, 'upsert')
      for (let index = 1; index <= 3; index++) {
        payload += ` appended live payload ${index} `.repeat(4)
        await act(async () => { f.set([updatedCard(), following]) })
        await paint(2)
        expect(payload.startsWith(header())).toBe(true)
        expect(header().length).toBeLessThan(payload.length)
        expect(row(view.container, following.key)).toBeNull()
      }
      const owner = JSON.stringify([card.key, ''])
      expect(register.mock.calls.filter(([key]: Parameters<PlaybackScope['register']>) => key === owner)).toHaveLength(0)
      expect(upsert.mock.calls.filter(([key]: Parameters<SessionPlayback['upsert']>) => key === owner)).toHaveLength(0)
      await until(() => header() === payload)
      await until(() => text(view.container, following.key) === 'answer after the live card drains')
    } finally {
      view.unmount()
      port.remove()
    }
  })

  it('releases each admitted group selector subscription under StrictMode while keeping native group data current', async () => {
    const subscriptions: { owners: readonly string[]; active: boolean; playback: SessionPlayback }[] = []
    const originalSubscribe = PlaybackScope.prototype.subscribeOwners
    vi.spyOn(PlaybackScope.prototype, 'subscribeOwners').mockImplementation(function (
      this: PlaybackScope, owners: readonly string[], listener: () => void,
    ) {
      const record = { owners, active: true, playback: this.playback }
      subscriptions.push(record)
      const off = originalSubscribe.call(this, owners, listener)
      return () => { record.active = false; off() }
    })
    const f = fixture({ strict: true, groupSelectors: true })
    const empty = assistant('assistant:1', '', { status: 'running', blocks: [] })
    const entries = [{ kind: 'group', key: 'process:1' } as Entry]
    f.group('process:1', [empty.key])
    f.set([empty], entries)
    const view = render(f.tree())
    const owner = JSON.stringify([empty.key, ''])
    const activeSubscriptions = () => subscriptions.filter(record => record.active && record.owners.includes(owner))
    expect(view.container.querySelector('[data-group]')).toBeNull()
    expect(activeSubscriptions()).toHaveLength(3)
    const sourceSubscriptions: { active: boolean }[] = []
    const playback = subscriptions[0]!.playback
    const originalSourceSubscribe = playback.subscribeSourceChanges
    vi.spyOn(playback, 'subscribeSourceChanges').mockImplementation((
      ids: Iterable<string>, listener: Parameters<SessionPlayback['subscribeSourceChanges']>[1],
    ) => {
      const record = { active: true }
      sourceSubscriptions.push(record)
      const off = originalSourceSubscribe(ids, listener)
      return Object.assign(() => { record.active = false; off() }, { add: off.add, remove: off.remove })
    })
    await act(async () => {
      f.set([assistant(empty.key, 'first visible group block', { status: 'running', sealed: [true] })], entries)
    })
    await until(() => view.container.querySelector('[data-group]') !== null)
    expect(activeSubscriptions()).toHaveLength(0)
    // Owner notifications bind the three gate subscriptions before the newly
    // admitted renderer installs its own independent source subscription.
    expect(sourceSubscriptions.length).toBeGreaterThanOrEqual(3)
    expect(sourceSubscriptions.slice(0, 3).every(record => !record.active)).toBe(true)
    const registrations = subscriptions.length
    await act(async () => {
      f.group('process:1', [empty.key, 'assistant:2'], { closed: true, turn: 2 })
      f.set([assistant(empty.key, 'first visible group block'), assistant('assistant:2', 'second member')], entries)
    })
    const group = view.container.querySelector('[data-group]')!
    expect(group.getAttribute('data-group-turn')).toBe('2')
    expect(group.getAttribute('data-group-closed')).toBe('true')
    await until(() => row(view.container, 'assistant:2') !== null)
    expect(subscriptions).toHaveLength(registrations)
    expect(activeSubscriptions()).toHaveLength(0)
    view.unmount()
    await act(async () => { await Promise.resolve() })
    expect(subscriptions.some(record => record.active)).toBe(false)
    expect(sourceSubscriptions.some(record => record.active)).toBe(false)
  })

  it('rebinds a pending group when its unchanged key replaces an empty member before the new first block', async () => {
    const f = fixture()
    const first = assistant('assistant:1', '', { status: 'running', blocks: [] })
    const next = assistant('assistant:2', '', { status: 'running', blocks: [] })
    const entries = [{ kind: 'group', key: 'process:1' } as Entry]
    f.group('process:1', [first.key])
    f.set([first, next], entries)
    const view = render(f.tree())
    expect(view.container.querySelector('[data-group]')).toBeNull()
    await act(async () => { f.group('process:1', [next.key]) })
    expect(view.container.querySelector('[data-group]')).toBeNull()
    await act(async () => {
      f.set([first, assistant(next.key, 'new member first block', { status: 'running', sealed: [true] })], entries)
    })
    await until(() => row(view.container, next.key) !== null)
    expect(row(view.container, first.key)).toBeNull()
    await until(() => text(view.container, next.key) === 'new member first block')
  })

  it('preserves a shared source cursor when one of its two mounted owners leaves the group', async () => {
    const f = fixture({ strict: true })
    const view = render(f.tree())
    const answer = 'shared source keeps its already visible prefix '.repeat(30)
    const node = assistant('assistant:1', answer, { status: 'running' })
    const entries = [entry(node.key), { kind: 'group', key: 'process:1' } as Entry]
    await act(async () => {
      f.group('process:1', [{ key: node.key, groupPart: 'response' }])
      f.set([node], entries)
      view.rerender(f.tree())
    })
    await until(() => (text(view.container, node.key) ?? '').length > 0)
    const prefix = text(view.container, node.key)!
    expect(prefix.length).toBeLessThan(answer.length)
    expect(row(view.container, node.key, 'response')).not.toBeNull()
    await act(async () => { f.group('process:1', []); await Promise.resolve() })
    expect(row(view.container, node.key, 'response')).toBeNull()
    expect(text(view.container, node.key)!.startsWith(prefix)).toBe(true)
    const complete = `${answer} final suffix after the duplicate owner departs`
    await act(async () => {
      f.set([assistant(node.key, complete, { status: 'running', sealed: [true] })], entries)
    })
    await until(() => text(view.container, node.key) === complete)
  })

  it.each([10, 100, 500])('updates %i tool payloads without re-registering the atomic playback source', async (count: number) => {
    const f = fixture()
    const card = tool('tool:1')
    f.set([card])
    const view = render(f.tree())
    await act(async () => { await Promise.resolve() })
    const register = vi.spyOn(PlaybackScope.prototype, 'register')
    const upsert = vi.spyOn(SessionPlayback.prototype, 'upsert')
    f.seenNodes.length = 0
    for (let index = 1; index <= count; index++) {
      await act(async () => {
        f.set([{ ...card, data: { root: { callId: card.key, text: `updated ${index}` } } } as SourceNode])
      })
    }
    expect(register).not.toHaveBeenCalled()
    expect(upsert.mock.calls.filter(([owner]: Parameters<SessionPlayback['upsert']>) => owner === JSON.stringify([card.key, '']))).toHaveLength(0)
    expect(f.seenNodes.at(-1)?.node.data).toMatchObject({ root: { text: `updated ${count}` } })
    expect(row(view.container, card.key)?.querySelector('header')?.textContent).toBe(`updated ${count}`)
  })

  it('still registers atomic ordering and interruption changes after payload-only updates', async () => {
    const f = fixture()
    const view = render(f.tree())
    const card = tool('tool:1')
    await act(async () => { f.set([card]); view.rerender(f.tree()) })
    const upsert = vi.spyOn(SessionPlayback.prototype, 'upsert')
    const interrupted = { ...card, location: { kind: 'step',
      turn: { turn: 1, status: 'closed', end: { data: { reason: { kind: 'aborted' } } } },
      step: { turn: 1, step: 1, status: 'closed' },
    } } as unknown as SourceNode
    await act(async () => { f.set([interrupted]) })
    expect(f.playback()?.isAnimated(JSON.stringify([card.key, -1]))).toBe(false)
    expect(upsert).not.toHaveBeenCalled()
    const moved = { ...interrupted, anchorSeq: card.anchorSeq + 10 } as SourceNode
    await act(async () => { f.set([moved]) })
    expect(f.playback()?.cardOrder(JSON.stringify([card.key, '']))[0]).toBe(moved.anchorSeq)
  })

  it('does not recheck pending groups during unrelated playback, and observes a later first block', async () => {
    const f = fixture()
    const view = render(f.tree())
    const empty = assistant('assistant:1', '', { status: 'running', blocks: [] })
    const registration = vi.spyOn(PlaybackScope.prototype, 'register')
    await act(async () => {
      f.group('process:1', ['assistant:1'])
      f.set([empty], [{ kind: 'group', key: 'process:1' } as Entry])
      view.rerender(f.tree())
    })
    expect(view.container.querySelector('[data-group]')).toBeNull()
    expect(registration).not.toHaveBeenCalled()
    const playback = f.playback()!.playback
    const instance = vi.spyOn(playback, 'read')
    f.lookup.mockClear()
    // No parent or Chat update: only another playback source is changing.
    await act(async () => { playback.upsert('unrelated', [{ id: 'unrelated', order: [0], text: 'unrelated text', sealed: true }], true) })
    await paint(3)
    expect(instance).not.toHaveBeenCalled()
    expect(f.lookup).not.toHaveBeenCalled()
    expect(view.container.querySelector('[data-group]')).toBeNull()
    await act(async () => {
      f.set([assistant('assistant:1', 'first block arrived', { status: 'running', sealed: [true] })])
    })
    await until(() => view.container.querySelector('[data-group]') !== null)
    expect(row(view.container, 'assistant:1')).not.toBeNull()
  })

  it('keeps historical renderers and registrations idle across continuing live delta packets', async () => {
    const f = fixture()
    const history = Array.from({ length: 40 }, (_, index) => assistant(`assistant:${index}`, `history ${index}`, { closed: true }))
    f.set(history)
    const view = render(f.tree())
    let answer = 'live prefix '.repeat(12)
    await act(async () => {
      f.set([...history, assistant('assistant:100', answer, { status: 'running' })])
      view.rerender(f.tree())
    })
    await paint(2)
    const prefix = text(view.container, 'assistant:100')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(answer.length)
    const upsert = vi.spyOn(SessionPlayback.prototype, 'upsert')
    f.seenNodes.length = 0
    f.seenFlows.length = 0

    // Publish through the raw entry source and keyed Chat source, without a
    // parent rerender that would itself legitimately render the entire fixture.
    for (const suffix of [' first delta', ' second delta', ' third delta']) {
      answer += suffix
      await act(async () => { f.set([...history, assistant('assistant:100', answer, { status: 'running' })]) })
      await paint(1)
    }
    expect(f.seenFlows).toHaveLength(0)
    expect(f.seenNodes.length).toBeGreaterThan(0)
    expect(f.seenNodes.every(props => props.node.key === 'assistant:100')).toBe(true)
    expect(upsert.mock.calls.length).toBeGreaterThan(0)
    expect(upsert.mock.calls.every(([owner]: Parameters<SessionPlayback['upsert']>) => owner === JSON.stringify(['assistant:100', '']))).toBe(true)
    expect(text(view.container, 'assistant:100')!.length).toBeGreaterThan(prefix.length)
    expect(text(view.container, 'assistant:0')).toBe('history 0')

    // Settled rows must not even recheck snapshots on unrelated playback frames.
    const read = vi.spyOn(upsert.mock.contexts[0] as SessionPlayback, 'read')
    await paint(3)
    expect(read.mock.calls.length).toBeGreaterThan(0)
    expect(read.mock.calls.every(([id]: Parameters<SessionPlayback['read']>) => JSON.parse(id)[0] === 'assistant:100')).toBe(true)
  })

  it('passes admitting and steering inputs separately to the native flow until they settle', () => {
    const f = fixture()
    type Submission = Extract<ChatFlowSlotProps['admittingInputs'][number], { requestId: unknown }>
    const submission = (text: string, placement: Submission['placement']): Submission => ({
      requestId: text as Submission['requestId'], time: 1, placement, text, attachments: [],
    })
    const admittingInputs = [submission('first', 'queued')]
    const pendingInputs = [submission('next', 'steering')]
    const settings: SettingsSource = { getSnapshot: f.preferences.getSnapshot, subscribe: f.preferences.subscribe }
    const tree = (admitting: Submission[], pending: Submission[]) => createElement(SessionPlaybackFlow, {
      Inner: f.FlowInner, settings, managedNodeKinds: new Set(['assistant-step']),
      props: { ...f.props(), admittingInputs: admitting, pendingInputs: pending },
    })
    const view = render(tree(admittingInputs, pendingInputs))
    expect(f.seenFlows.at(-1)?.admittingInputs).toBe(admittingInputs)
    expect(f.seenFlows.at(-1)?.pendingInputs).toBe(pendingInputs)
    view.rerender(tree(pendingInputs, []))
    expect(f.seenFlows.at(-1)?.admittingInputs).toBe(pendingInputs)
    expect(f.seenFlows.at(-1)?.pendingInputs).toEqual([])
    view.rerender(tree([], []))
    expect(f.seenFlows.at(-1)).toMatchObject({ admittingInputs: [], pendingInputs: [] })
  })

  it('keeps the playback context stable through baseline-only history notifications', async () => {
    const f = fixture()
    const history = [assistant('assistant:0', 'already read', { closed: true })]
    f.set(history)
    const Inner = memo(f.FlowInner)
    const props = f.props()
    const settings: SettingsSource = { getSnapshot: f.preferences.getSnapshot, subscribe: f.preferences.subscribe }
    render(createElement(SessionPlaybackFlow, { Inner, props, settings, managedNodeKinds: new Set(['assistant-step']) }))
    await act(async () => { await Promise.resolve() })
    f.seenNodes.length = 0
    f.seenFlows.length = 0

    // Prepend retains its global baseline notification, but has no new row here.
    await act(async () => { f.set(history, undefined, 'prepend') })
    expect(f.seenFlows).toHaveLength(0)
    expect(f.seenNodes).toHaveLength(0)
  })

  it('keeps the same playback scope alive while Suspense temporarily hides the flow', async () => {
    const f = fixture()
    const settings: SettingsSource = {
      getSnapshot: () => DEFAULT_STREAM_SETTINGS,
      subscribe: () => () => {},
      takeoverEnabled: () => true,
    }
    const managedNodeKinds = new Set<string>()
    let suspended = false
    let resolveGate: () => void = () => {}
    const gate = new Promise<void>(resolve => { resolveGate = resolve })
    const captured: { scope: ReturnType<typeof useSessionPlayback> } = { scope: null }
    const FlowInner: ComponentType<ChatFlowSlotProps> = () => {
      captured.scope = useSessionPlayback()
      if (suspended) throw gate
      return createElement('output', null, 'flow resumed')
    }
    const FlowRenderer: ComponentType<ChatFlowSlotProps> = props => createElement(SessionPlaybackFlow, {
      Inner: FlowInner, props, settings, managedNodeKinds,
    })
    f.useRuntime(FlowRenderer, f.NodeInner)
    const tree = () => createElement(Suspense, { fallback: createElement('output', null, 'loading') }, f.tree())
    const view = render(tree())
    const playback = captured.scope?.playback
    expect(playback).toBeDefined()
    if (!playback) throw new Error('expected a playback scope')

    await act(async () => {
      suspended = true
      view.rerender(tree())
    })
    expect(view.getByText('loading')).toBeTruthy()
    await act(async () => { await Promise.resolve() })
    playback.upsert('lifetime-check', [{ id: 'lifetime-check', order: [1], text: 'still alive', sealed: true }], false)
    playback.setEnabled(false)
    await act(async () => { await Promise.resolve() })
    expect(playback.read('lifetime-check').text).toBe('still alive')

    await act(async () => {
      suspended = false
      resolveGate()
      await Promise.resolve()
    })
    expect(view.getByText('flow resumed')).toBeTruthy()
    expect(captured.scope?.playback).toBe(playback)

    const resumedText = 'new text after Suspense recovery '.repeat(8)
    await act(async () => {
      playback.setEnabled(true)
      playback.upsert('after-resume', [{ id: 'after-resume', order: [2], text: resumedText, sealed: true }], true)
    })
    expect(playback.read('after-resume').text).not.toBe(resumedText)
    await paint(4)
    const prefix = playback.read('after-resume').text
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(resumedText.length)
    expect(resumedText.startsWith(prefix)).toBe(true)
    await until(() => playback.read('after-resume').text === resumedText)

    view.unmount()
    await act(async () => { await Promise.resolve() })
    playback.upsert('after-unmount', [{ id: 'after-unmount', order: [3], text: 'disposed', sealed: true }], false)
    await act(async () => { await Promise.resolve() })
    expect(playback.read('after-unmount').text).toBe('')
  })

  it.each([false, true])('retains real history, groups and a live source across Suspense hiding (strict=%s)', async (strict: boolean) => {
    const f = fixture({ strict, nativeLayout: true })
    const history = [assistant('assistant:0', 'already read', { closed: true }), tool('tool:1')]
    f.group('process:1', ['tool:1'])
    const seats = [entry('assistant:0'), { kind: 'group', key: 'process:1' } as Entry]
    f.set(history, seats)
    let suspended = false
    let resolveGate: () => void = () => {}
    const gate = new Promise<void>(resolve => { resolveGate = resolve })
    const captured: { scope: ReturnType<typeof useSessionPlayback> } = { scope: null }
    const Inner: ComponentType<ChatFlowSlotProps> = props => {
      captured.scope = useSessionPlayback()
      if (suspended) throw gate
      return createElement(f.FlowInner, props)
    }
    const settings: SettingsSource = { getSnapshot: f.preferences.getSnapshot, subscribe: f.preferences.subscribe }
    const managedNodeKinds = new Set(['assistant-step', 'tool-call'])
    const Flow: ComponentType<ChatFlowSlotProps> = props => createElement(SessionPlaybackFlow, {
      Inner, props, settings, managedNodeKinds,
    })
    const Node: ComponentType<ProbeOwner> = owner => createElement(SessionPlaybackNode, { Inner: f.NodeInner, owner: owner as never })
    f.useRuntime(Flow, Node)
    const tree = () => createElement(Suspense, { fallback: createElement('output', null, 'waiting for reconnect') }, f.tree())
    const view = render(tree())
    await paint(2)
    const layoutFlow = view.container.querySelector('[data-slot="conversation.chat.flow"]')!
    expect(layoutFlow.hasAttribute('data-smooth-layout')).toBe(true)
    expect(layoutFlow.classList.contains(projectionCss.flowScope!)).toBe(true)
    expect(layoutFlow.querySelector('[data-smooth-layout-item]')).not.toBeNull()
    const scope = captured.scope
    if (scope === null) throw new Error('expected a playback scope')
    const answer = 'live response after tool '.repeat(20)
    const live = assistant('assistant:2', answer, { status: 'running', sealed: [false] })
    await act(async () => { f.set([...history, live], [...seats, entry(live.key)]); view.rerender(tree()) })
    await paint(4)
    const owners = history.concat(live).map(node => JSON.stringify([node.key, '']))
    const sources = owners.map(owner => [...scope.sourceIds(owner)])
    const liveId = sources[2]![0]!
    const prefix = scope.playback.readCurrent(liveId).text
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(answer.length)

    await act(async () => { suspended = true; view.rerender(tree()) })
    expect(view.getByText('waiting for reconnect')).toBeTruthy()
    await act(async () => { await Promise.resolve() })
    expect(layoutFlow.hasAttribute('data-smooth-layout')).toBe(false)
    expect(layoutFlow.classList.contains(projectionCss.flowScope!)).toBe(false)
    expect(layoutFlow.querySelector('[data-smooth-layout-item],[data-smooth-empty],[data-smooth-steering]')).toBeNull()
    expect(owners.map(owner => [...scope.sourceIds(owner)])).toEqual(sources)
    expect(scope.playback.readCurrent(liveId).text).toBe(prefix)

    await act(async () => { suspended = false; resolveGate(); await Promise.resolve() })
    expect(view.container.querySelector('[data-slot="conversation.chat.flow"]')).toBe(layoutFlow)
    expect(layoutFlow.hasAttribute('data-smooth-layout')).toBe(true)
    expect(layoutFlow.classList.contains(projectionCss.flowScope!)).toBe(true)
    expect(layoutFlow.querySelector('[data-smooth-layout-item]')).not.toBeNull()
    expect(captured.scope).toBe(scope)
    expect(owners.map(owner => [...scope.sourceIds(owner)])).toEqual(sources)
    expect(text(view.container, 'assistant:0')).toBe('already read')
    expect(view.container.querySelector('[data-group="process:1"]')).not.toBeNull()
    expect(scope.playback.readCurrent(liveId).text).toBe(prefix)
    await paint(3)
    expect(scope.playback.readCurrent(liveId).text.length).toBeGreaterThan(prefix.length)
    view.unmount()
    await act(async () => { await Promise.resolve() })
    expect(layoutFlow.hasAttribute('data-smooth-layout')).toBe(false)
    expect(layoutFlow.classList.contains(projectionCss.flowScope!)).toBe(false)
    expect(layoutFlow.querySelector('[data-smooth-layout-item],[data-smooth-empty],[data-smooth-steering]')).toBeNull()
    expect(scope.sourceIds(owners[0]!)).toEqual([])
  })

  it('serializes multiple assistant rows and admits each tool card and group atomically', async () => {
    const f = fixture()
    const view = render(f.tree())
    const first = 'first answer '.repeat(12)
    const second = 'second answer '.repeat(12)
    await act(async () => {
      f.group('process:1', ['tool:1'])
      f.set([assistant('assistant:1', first), tool('tool:1'), assistant('assistant:2', second), tool('tool:2')],
        [entry('assistant:1'), { kind: 'group', key: 'process:1' } as Entry, entry('assistant:2'), entry('tool:2')])
      view.rerender(f.tree())
    })
    expect(row(view.container, 'tool:1')).toBeNull()
    expect(view.container.querySelector('[data-group]')).toBeNull()
    let paced = false
    let pacedCardTitle = false
    let completedCardTitle = false
    await until(() => row(view.container, 'tool:2') !== null, () => {
      const prefix = text(view.container, 'assistant:1') ?? ''
      paced ||= prefix.length > 0 && prefix.length < first.length
      if (view.container.querySelector('[data-group]')) expect(prefix).toBe(first)
      if (row(view.container, 'tool:1')) {
        expect(prefix).toBe(first)
        expect(view.container.querySelector('[data-card-icon="tool:1"]')).not.toBeNull()
        const title = row(view.container, 'tool:1')?.querySelector('header')?.textContent ?? ''
        pacedCardTitle ||= title.length > 0 && title.length < 'complete tool:1'.length
        completedCardTitle ||= title === 'complete tool:1'
        expect(row(view.container, 'tool:1')?.querySelector('button')?.textContent).toBe('official action')
      }
      if (row(view.container, 'assistant:2')) {
        expect(row(view.container, 'tool:1')).not.toBeNull()
        expect(row(view.container, 'tool:1')?.querySelector('header')?.textContent).toBe('complete tool:1')
      }
      if (row(view.container, 'tool:2')) expect(text(view.container, 'assistant:2')).toBe(second)
    })
    expect(paced).toBe(true)
    expect(pacedCardTitle).toBe(true)
    expect(completedCardTitle).toBe(true)
    expect(f.mounts).toEqual(['assistant:1', 'tool:1', 'assistant:2', 'tool:2'])
  })

  it('streams context, command and system-prompt card text through the shared session queue', async () => {
    const f = fixture({ managedKinds: ['assistant-step', 'tool-call', 'context', 'command', 'system-prompt'] })
    const view = render(f.tree())
    const contextText = 'complete context:1'
    const commandText = 'complete command:2'
    await act(async () => {
      f.set([
        atomicCard('context:1', 'context'),
        atomicCard('command:2', 'command'),
        atomicCard('system-prompt:3', 'system-prompt'),
      ])
      view.rerender(f.tree())
    })

    let pacedContext = false
    let pacedCommand = false
    await until(() => row(view.container, 'system-prompt:3') !== null, () => {
      const context = row(view.container, 'context:1')?.querySelector('header')?.textContent ?? ''
      const command = row(view.container, 'command:2')?.querySelector('header')?.textContent ?? ''
      pacedContext ||= context.length > 0 && context.length < contextText.length
      pacedCommand ||= command.length > 0 && command.length < commandText.length
      if (row(view.container, 'command:2')) expect(context).toBe(contextText)
      if (row(view.container, 'system-prompt:3')) expect(command).toBe(commandText)
      expect(row(view.container, 'context:1')?.querySelector('button')?.textContent).toBe('official action')
    })
    expect(pacedContext).toBe(true)
    expect(pacedCommand).toBe(true)
    await until(() => row(view.container, 'system-prompt:3')?.querySelector('header')?.textContent === 'complete system-prompt:3')
  })

  it('admits the next tool card as soon as settled text drains without a fade tail', async () => {
    const f = fixture()
    const view = render(f.tree())
    const answer = 'short sealed answer'
    await act(async () => {
      f.set([assistant('assistant:1', answer, { status: 'settled', sealed: [true] }), tool('tool:1')])
      view.rerender(f.tree())
    })
    await until(() => text(view.container, 'assistant:1') === answer)
    expect(row(view.container, 'assistant:1')?.getAttribute('data-status')).toBe('settled')
    expect(row(view.container, 'tool:1')).not.toBeNull()
  })

  it('holds a drained live block through network silence until explicit block closure arrives', async () => {
    const f = fixture()
    const view = render(f.tree())
    const prefix = 'streaming prefix'
    const publish = async (value: string, sealed: boolean) => act(async () => {
      f.set([assistant('assistant:1', value, { status: 'running', sealed: [sealed] }), tool('tool:1')])
      view.rerender(f.tree())
    })
    await publish(prefix, false)
    await paint(240)
    expect(text(view.container, 'assistant:1')).toBe(prefix)
    expect(row(view.container, 'tool:1')).toBeNull()
    await publish(`${prefix} resumed after silence`, false)
    await paint(240)
    expect(text(view.container, 'assistant:1')).toBe(`${prefix} resumed after silence`)
    expect(row(view.container, 'tool:1')).toBeNull()
    await publish(`${prefix} resumed after silence`, true)
    await until(() => row(view.container, 'tool:1') !== null)
  })

  it.each(['text', 'reasoning'] as const)('keeps the %s source cursor and adopts the readable prefix when its visual group changes', async (kind: 'text' | 'reasoning') => {
    const f = fixture({ children: false, expanded: false, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const answer = kind === 'reasoning'
      ? `${'one source, one playback cursor '.repeat(20)}\n\ncontinued body`
      : 'one source, one playback cursor '.repeat(40)
    const part = kind === 'reasoning' ? 'reasoning' : 'response'
    const live = assistant('assistant:1', answer, { status: 'running', sealed: [false], blocks: [{ kind, text: answer }] })
    await act(async () => {
      f.set([live], [entry('assistant:1', part)])
      view.rerender(f.tree())
    })
    await paint(8)
    const before = text(view.container, 'assistant:1', 0, part) ?? ''
    expect(before.length).toBeGreaterThan(0)
    expect(before.length).toBeLessThan(answer.length)

    await act(async () => {
      f.set([live], [entry('assistant:1')])
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1')).toBe(before)
    await paint(4)
    const after = text(view.container, 'assistant:1') ?? ''
    expect(after.startsWith(before)).toBe(true)
    expect(after.length).toBeGreaterThan(before.length)
    const output = row(view.container, 'assistant:1')!.querySelector('[data-block="0"]')!
    expect(output.textContent).toContain(after.slice(before.length, before.length + 4))
  })

  it.each([
    ['text', 'file'], ['reasoning', 'file'], ['text', 'reference'], ['reasoning', 'reference'],
  ] as const)('reparses a real %s Markdown %s link and respects native reasoning ownership for a new suffix', async (kind: 'text' | 'reasoning', link: 'file' | 'reference') => {
    const f = fixture({ markdown: true, children: false, expanded: true, settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const answer = link === 'file' ? 'read [source](</tmp/source.ts>)'
      : '[source][ref]\n\nsecond paragraph\n\nthird paragraph\n\n[ref]: https://example.test/source'
    const selector = link === 'file' ? 'button[title="/tmp/source.ts"]' : 'a[href="https://example.test/source"]'
    const publish = async (status: 'running' | 'settled', suffix = '') => act(async () => {
      f.set([assistant('assistant:1', '', { status, sealed: suffix ? [true, false] : [status === 'settled'],
        blocks: [{ kind, text: answer }, ...(suffix ? [{ kind, text: suffix }] : [])] })])
      view.rerender(f.tree())
    })
    await publish('running')
    await paint(240)
    const first = row(view.container, 'assistant:1')!
    if (kind === 'text' || link === 'file') expect(first.querySelector(selector)).toBeNull()
    else expect(first.querySelector(selector)?.textContent).toBe('source')
    if (link === 'reference') expect(text(view.container, 'assistant:1')).toContain(kind === 'reasoning' ? 'third paragraph' : '[source][ref]')
    await publish('settled')
    expect(row(view.container, 'assistant:1')).toBe(first)
    await until(() => first.querySelector(selector)?.textContent === 'source')
    const rendered = text(view.container, 'assistant:1')!
    const suffix = 'new suffix continues streaming '.repeat(10)
    await publish('running', suffix)
    expect(text(view.container, 'assistant:1')).toContain('source')
    expect(text(view.container, 'assistant:1', 1) ?? '').toBe(kind === 'reasoning' ? suffix.trimEnd() : '')
    await paint(4)
    const newPrefix = text(view.container, 'assistant:1', 1) ?? ''
    expect(newPrefix.length).toBeGreaterThan(0)
    if (kind === 'text') expect(newPrefix.length).toBeLessThan(suffix.trimEnd().length)
    else expect(newPrefix).toBe(suffix.trimEnd())
    expect(suffix.startsWith(newPrefix)).toBe(true)
    await until(() => text(view.container, 'assistant:1', 1) === suffix.trimEnd())
    await publish('settled', suffix)
    await paint(20)
    expect(text(view.container, 'assistant:1')).toBe(rendered)
    expect(first.querySelectorAll(selector)).toHaveLength(1)
    expect(text(view.container, 'assistant:1', 1)).toBe(suffix.trimEnd())
  })

  it('does not replay paginated closed history or reset a live prefix under StrictMode', async () => {
    const f = fixture({ strict: true })
    const history = assistant('assistant:0', 'already read', { closed: true })
    f.set([history])
    const view = render(f.tree())
    await act(async () => {})
    expect(text(view.container, 'assistant:0')).toBe('already read')
    const live = assistant('assistant:1', 'live answer '.repeat(50), { status: 'running' })
    await act(async () => { f.set([history, live]); view.rerender(f.tree()) })
    await paint(8)
    const before = text(view.container, 'assistant:1') ?? ''
    const liveElement = row(view.container, 'assistant:1')
    expect(before.length).toBeGreaterThan(0)
    expect(before.length).toBeLessThan('live answer '.repeat(50).length)
    await act(async () => {
      f.set([assistant('assistant:-1', 'older page', { closed: true }), history, live], undefined, 'prepend')
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:-1')).toBe('older page')
    expect(text(view.container, 'assistant:0')).toBe('already read')
    expect(text(view.container, 'assistant:1')).toBe(before)
    expect(row(view.container, 'assistant:1')).toBe(liveElement)
    await paint(4)
    expect(text(view.container, 'assistant:1')!.startsWith(before)).toBe(true)
    expect(text(view.container, 'assistant:1')!.length).toBeGreaterThan(before.length)
  })

  it('shows the complete official output immediately on disable and does not replay it on re-enable', async () => {
    const f = fixture()
    const view = render(f.tree())
    const answer = 'pending answer '.repeat(40)
    const original = assistant('assistant:1', answer)
    await act(async () => { f.set([original, tool('tool:1')]); view.rerender(f.tree()) })
    await paint(5)
    expect(text(view.container, 'assistant:1')!.length).toBeLessThan(answer.length)
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
    expect(text(view.container, 'assistant:1')).toBe(answer)
    expect(row(view.container, 'tool:1')?.textContent).toBe('complete tool:1official action')
    const official = f.seenNodes.findLast(props => props.node.key === original.key)!
    expect(official.node).toBe(original)
    expect(official.renderSlot).toBe(f.slot)
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true }) })
    await paint(5)
    expect(text(view.container, 'assistant:1')).toBe(answer)
    expect(row(view.container, 'tool:1')).not.toBeNull()
  })

  it('keeps every native card and following assistant visible after disabling an unsealed live source and re-enabling', async () => {
    const f = fixture()
    const view = render(f.tree())
    const firstText = 'unsealed running source '.repeat(40)
    const followingText = 'following assistant already received '.repeat(30)
    const first = assistant('assistant:1', firstText, { status: 'running', sealed: [false] })
    const following = assistant('assistant:2', followingText, { sealed: [true] })
    const nodes = [first, tool('tool:1'), following, tool('tool:2')]
    await act(async () => { f.set(nodes); view.rerender(f.tree()) })
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(firstText.length)
    expect(row(view.container, 'tool:1')).toBeNull()
    expect(row(view.container, 'assistant:2')).toBeNull()
    expect(row(view.container, 'tool:2')).toBeNull()
    const expectCompleteNativeOutput = () => {
      expect(text(view.container, 'assistant:1')).toBe(firstText)
      expect(row(view.container, 'tool:1')?.textContent).toBe('complete tool:1official action')
      expect(text(view.container, 'assistant:2')).toBe(followingText)
      expect(row(view.container, 'tool:2')?.textContent).toBe('complete tool:2official action')
    }
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
    expectCompleteNativeOutput()
    expect(f.seenNodes.findLast(props => props.node.key === first.key)?.node).toBe(first)
    expect(f.seenNodes.findLast(props => props.node.key === following.key)?.node).toBe(following)
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true }) })
    expectCompleteNativeOutput()
    for (let index = 0; index < 8; index++) {
      await paint()
      expectCompleteNativeOutput()
    }
    await act(async () => { f.set(nodes); view.rerender(f.tree()) })
    expectCompleteNativeOutput()
  })

  it('replaces a running paragraph preview without waiting for the previous summary animation', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const first = `A ${'first paragraph heading '.repeat(80)}`
    const second = `B ${'second paragraph heading '.repeat(80)}`
    const publish = async (value: string) => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [false], blocks: [{ kind: 'reasoning', text: value }] })])
      view.rerender(f.tree())
    })
    await publish(first)
    await paint(3)
    expect(text(view.container, 'assistant:1') ?? '').toBe('')
    await publish(`${first}\n`)
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(first.length)
    expect(first.startsWith(prefix)).toBe(true)
    await publish(`${first}\nsecond line in the same paragraph\nthird line`)
    expect(text(view.container, 'assistant:1')).toBe(prefix)
    await publish(`${first}\nsecond line in the same paragraph\nthird line\n\n${second}`)
    expect(text(view.container, 'assistant:1')).toBe(prefix)
    await publish(`${first}\nsecond line in the same paragraph\nthird line\n\n${second}\n`)
    expect(text(view.container, 'assistant:1') ?? '').toBe('')
    await paint(3)
    const replacement = text(view.container, 'assistant:1')!
    expect(replacement.length).toBeGreaterThan(0)
    expect(replacement.length).toBeLessThan(second.length)
    expect(second.startsWith(replacement)).toBe(true)
    expect(replacement).not.toContain('A ')
  })

  it.each(['block-end', 'response', 'settlement'] as const)('immediately restores the complete original first line at reasoning %s', async (completion: 'block-end' | 'response' | 'settlement') => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const first = `Original ${'complete heading '.repeat(50)}`.trimEnd()
    const latest = `Latest ${'paragraph heading '.repeat(80)}`.trimEnd()
    const reasoning = `${first}\n\n${latest}\nbody`
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [false], blocks: [{ kind: 'reasoning', text: reasoning }] })])
      view.rerender(f.tree())
    })
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(latest.length)
    expect(latest.startsWith(prefix)).toBe(true)
    await act(async () => {
      const blocks: AssistantBlock[] = [{ kind: 'reasoning', text: reasoning }]
      if (completion === 'response') blocks.push({ kind: 'text', text: 'response continues streaming '.repeat(20) })
      f.set([assistant('assistant:1', '', { status: completion === 'settlement' ? 'settled' : 'running',
        sealed: completion === 'response' ? [true, false] : [true], blocks })])
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1')).toBe(first)
    if (completion !== 'response') expect(frames.size).toBe(0)
    await paint(3)
    expect(text(view.container, 'assistant:1')).toBe(first)
    if (completion === 'block-end') expect(row(view.container, 'assistant:1')?.getAttribute('data-status')).toBe('running')
  })

  it('shows existing and future reasoning text natively after a manual expansion', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const reasoning = `Heading\n\n${'existing reasoning body '.repeat(80)}`
    const publish = async (value: string) => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [false], blocks: [{ kind: 'reasoning', text: value }] })])
      view.rerender(f.tree())
    })
    await publish(reasoning)
    await until(() => view.queryByRole('button', { name: 'toggle assistant:1' }) !== null)
    fireEvent.click(view.getByRole('button', { name: 'toggle assistant:1' }))
    expect(text(view.container, 'assistant:1')).toBe(reasoning)
    const appended = `${reasoning}${' newly generated reasoning '.repeat(40)}`
    await publish(appended)
    expect(text(view.container, 'assistant:1')).toBe(appended)
    expect(f.slot).toHaveBeenLastCalledWith('conversation.chat.reasoning.body', expect.objectContaining({ rawText: appended, text: appended }))
  })

  it.each([true, false])('keeps an initially expanded reasoning body native with thinkAutoExpand=%s', async (thinkAutoExpand: boolean) => {
    const f = fixture({ expanded: true, settings: { thinkAutoExpand } })
    const view = render(f.tree())
    const reasoning = 'reasoning already opened by the native disclosure '.repeat(80)
    const publish = async (value: string) => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [false], blocks: [{ kind: 'reasoning', text: value }] })])
      view.rerender(f.tree())
    })
    await publish(reasoning)
    await until(() => view.queryByRole('button', { name: 'toggle assistant:1' }) !== null)
    expect(text(view.container, 'assistant:1')).toBe(reasoning)
    const appended = `${reasoning}${' later native reasoning '.repeat(40)}`
    await publish(appended)
    expect(text(view.container, 'assistant:1')).toBe(appended)
    expect(f.slot).toHaveBeenLastCalledWith('conversation.chat.reasoning.body', expect.objectContaining({ rawText: appended, text: appended }))
  })

  it('paces an automatically opened first batch and appended text without restarting its prefix', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const reasoning = 'automatically streamed initial batch '.repeat(80)
    const publish = async (value: string) => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [false], blocks: [{ kind: 'reasoning', text: value }] })])
      view.rerender(f.tree())
    })
    await publish(reasoning)
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(reasoning.length)
    const appended = `${reasoning}${' appended generation '.repeat(60)}`
    await publish(appended)
    expect(text(view.container, 'assistant:1')).toBe(prefix)
    await paint(4)
    const progressed = text(view.container, 'assistant:1')!
    expect(progressed.startsWith(prefix)).toBe(true)
    expect(progressed.length).toBeGreaterThan(prefix.length)
    expect(progressed.length).toBeLessThan(appended.length)
  })

  it('keeps the official automatic reasoning body mounted and its prefix when sealed summaries resume', async () => {
    const f = fixture({ expanded: false, officialMarkdown: true, markdown: true, nativeSeats: true,
      settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const publish = async (value: string, sealed: boolean) => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [sealed], blocks: [
        { kind: 'reasoning', text: value },
      ] })])
      view.rerender(f.tree())
    })
    const body = () => view.container.querySelector('[data-variant="think"] p')?.parentElement
    let reasoning = `**First summary**\n\n${'first body text '.repeat(12)}`
    await publish(reasoning, false)
    await paint(8)
    const root = body()!
    const firstParagraph = root.querySelector('p')
    let prefix = root.textContent!
    expect(prefix.length).toBeGreaterThan(0)
    for (const heading of ['Second summary', 'Third summary']) {
      await publish(reasoning, true)
      prefix = root.textContent!
      expect(body()).toBe(root)
      reasoning += `\n\n**${heading}**\n\n${'later body text '.repeat(12)}`
      await publish(reasoning, false)
      expect(body()).toBe(root)
      expect(root.querySelector('p')).toBe(firstParagraph)
      expect(root.textContent).toBe(prefix)
      await paint(8)
      expect(body()).toBe(root)
      expect(root.textContent!.startsWith(prefix)).toBe(true)
      expect(root.textContent!.length).toBeGreaterThan(prefix.length)
    }
  })

  it.each([false, true])('preserves an automatic three-summary body at final newline correction (complete=%s)', async (complete: boolean) => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const final = '**First**\n\nfirst paragraph\n\n**Second**\n\nsecond paragraph\n\n**Third**\n\nthird paragraph'
    const publish = async (value: string, sealed: boolean) => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [sealed], blocks: [
        { kind: 'reasoning', text: value },
      ] })])
      view.rerender(f.tree())
    })
    await publish(`${final}\n\n`, false)
    if (complete) await until(() => text(view.container, 'assistant:1') === `${final}\n\n`)
    else await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    if (!complete) expect(prefix.length).toBeLessThan(final.length)
    await publish(final, true)
    expect(text(view.container, 'assistant:1')).toBe(complete ? final : prefix)
    let previous = complete ? final : prefix
    await until(() => text(view.container, 'assistant:1') === final, () => {
      const current = text(view.container, 'assistant:1')!
      expect(current.startsWith(previous)).toBe(true)
      previous = current
    })
    await paint(8)
    expect(text(view.container, 'assistant:1')).toBe(final)
  })

  it('hands an automatic body to native text after manual close and reopen without delaying the response', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const reasoning = 'automatically opened reasoning before manual takeover '.repeat(80)
    const publish = async (value: string, response?: string) => act(async () => {
      const blocks: AssistantBlock[] = [{ kind: 'reasoning', text: value }]
      if (response !== undefined) blocks.push({ kind: 'text', text: response })
      f.set([assistant('assistant:1', '', { status: 'running', sealed: response === undefined ? [false] : [true, false], blocks })])
      view.rerender(f.tree())
    })
    await publish(reasoning)
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(reasoning.length)
    const button = view.getByRole('button', { name: 'toggle assistant:1' })
    fireEvent.click(button)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(true)
    fireEvent.click(button)
    expect(text(view.container, 'assistant:1')).toBe(reasoning)
    const appended = `${reasoning}${' native subsequent reasoning '.repeat(50)}`
    await publish(appended)
    expect(text(view.container, 'assistant:1')).toBe(appended)
    const response = 'response proceeds without the old reasoning backlog '.repeat(30)
    await publish(appended, response)
    await paint(4)
    expect(text(view.container, 'assistant:1')).toBe(appended)
    const responsePrefix = text(view.container, 'assistant:1', 1)!
    expect(responsePrefix.length).toBeGreaterThan(0)
    expect(responsePrefix.length).toBeLessThan(response.length)
  })

  it('keeps manual takeover and automatic playback independent for identical reasoning blocks', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const shared = `Shared heading\n\n${'identical reasoning body '.repeat(80)}`
    const publish = async (second: string) => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [true, false], blocks: [
        { kind: 'reasoning', text: shared }, { kind: 'reasoning', text: second },
      ] })])
      view.rerender(f.tree())
    })
    await publish(shared)
    await paint(8)
    const output = (index: number) => row(view.container, 'assistant:1')?.querySelector(`[data-block="${index}"]`)
    expect(output(0)?.hasAttribute('hidden')).toBe(false)
    expect(text(view.container, 'assistant:1', 1) ?? '').toBe('')
    const firstPrefix = text(view.container, 'assistant:1')!
    expect(firstPrefix.length).toBeGreaterThan(0)
    expect(firstPrefix.length).toBeLessThan(shared.length)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[0]!)
    expect(output(0)?.hasAttribute('hidden')).toBe(true)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[0]!)
    expect(output(0)?.hasAttribute('hidden')).toBe(false)
    expect(text(view.container, 'assistant:1')).toBe(shared)
    await paint(4)
    expect(output(1)?.hasAttribute('hidden')).toBe(false)
    const secondPrefix = text(view.container, 'assistant:1', 1)!
    expect(secondPrefix.length).toBeGreaterThan(0)
    expect(secondPrefix.length).toBeLessThan(shared.length)
    const appended = `${shared}${' only the automatic second block receives more text '.repeat(40)}`
    await publish(appended)
    expect(text(view.container, 'assistant:1')).toBe(shared)
    expect(text(view.container, 'assistant:1', 1)).toBe(secondPrefix)
    await paint(4)
    expect(text(view.container, 'assistant:1', 1)!.startsWith(secondPrefix)).toBe(true)
    expect(text(view.container, 'assistant:1', 1)!.length).toBeGreaterThan(secondPrefix.length)
    expect(text(view.container, 'assistant:1', 1)!.length).toBeLessThan(appended.length)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[1]!)
    expect(output(0)?.hasAttribute('hidden')).toBe(false)
    expect(output(1)?.hasAttribute('hidden')).toBe(true)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[1]!)
    expect(text(view.container, 'assistant:1', 1)).toBe(appended)
    expect(text(view.container, 'assistant:1')).toBe(shared)
  })

  it.each([
    ['single-line', 'Thought', 'Thought'],
    ['later paragraph', 'First\n\nSecond\nmore', 'First'],
  ])('keeps a streaming non-tail reasoning summary native for %s blocks', async (_case: string, reasoning: string, summary: string) => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const blocks: AssistantBlock[] = [
      { kind: 'reasoning', text: reasoning },
      { kind: 'text', text: 'answer follows reasoning' },
    ]
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', blocks })])
      view.rerender(f.tree())
    })

    await until(() => text(view.container, 'assistant:1', 0) === summary)
    expect(text(view.container, 'assistant:1', 0)).toBe(summary)

    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'settled', blocks })])
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1', 0)).toBe(summary)
  })

  it('keeps signature metadata out of the streamed reasoning Body Slot text', async () => {
    const f = fixture({ expanded: true, settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const signature = '<signature>private metadata</signature>\n\n'
    const reasoning = `${signature}visible reasoning`
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', blocks: [{ kind: 'reasoning', text: reasoning }] })])
      view.rerender(f.tree())
    })
    await paint(3)

    const slotCalls = f.slot.mock.calls as unknown as readonly (readonly [string, Record<string, unknown>])[]
    const latestBody = (): Record<string, unknown> | undefined => [...slotCalls].reverse()
      .find(call => call[0] === 'conversation.chat.reasoning.body')?.[1]
    expect(latestBody()).toMatchObject({ rawText: reasoning, text: 'visible reasoning' })
    expect(view.container.textContent).not.toContain('private metadata')

    await until(() => latestBody()?.text === 'visible reasoning')
    expect(latestBody()).toMatchObject({ rawText: reasoning, text: 'visible reasoning' })
    const deliveredText = slotCalls.filter(call => call[0] === 'conversation.chat.reasoning.body')
      .map(call => String(call[1].text ?? ''))
    expect(deliveredText.every(value => !value.includes('<signature>') && !value.includes('private metadata'))).toBe(true)
    expect(view.container.textContent).not.toContain('private metadata')
  })

  it('keeps the official disclosure state and skips the remaining time of folded reasoning', async () => {
    const f = fixture({ expanded: true })
    const view = render(f.tree())
    const seed = 'reasoning already received'
    const leading: AssistantBlock = { kind: 'text', text: 'introduction' }
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [true, false], blocks: [
        leading, { kind: 'reasoning', text: seed },
      ] })])
      view.rerender(f.tree())
    })
    await until(() => text(view.container, 'assistant:1', 1) === seed)
    const thinking = seed + ' incoming reasoning '.repeat(500)
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [true, true, true], blocks: [
        leading, { kind: 'reasoning', text: thinking }, { kind: 'text', text: 'final answer' },
      ] })])
      view.rerender(f.tree())
    })
    await paint(8)
    expect(text(view.container, 'assistant:1', 1)!.length).toBeGreaterThan(seed.length)
    expect(text(view.container, 'assistant:1', 1)).toBe(thinking)
    fireEvent.click(view.getByRole('button', { name: 'toggle assistant:1' }))
    await until(() => text(view.container, 'assistant:1', 2) === 'final answer')
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="1"]')?.hasAttribute('hidden')).toBe(true)
    fireEvent.click(view.getByRole('button', { name: 'toggle assistant:1' }))
    expect(text(view.container, 'assistant:1', 1)).toBe(thinking)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="1"]')?.hasAttribute('hidden')).toBe(false)
  })

  it.each(['visibility', 'native'] as const)('keeps the ordinary queue moving across %s events and bounds a long frame gap', async (channel: 'visibility' | 'native') => {
    const f = fixture({ settings: {       debugTuningEnabled: true, debugTuning: { ...DEFAULT_STREAM_SETTINGS.debugTuning,
        revealScale: 1, maxRevealCps: 600, cadenceClamp: 4, queuePressure: 0.85 } } })
    const view = render(f.tree())
    const answer = 'ordinary queue before background events '.repeat(20)
    const publish = async (value: string, sealed = false) => act(async () => {
      f.set([assistant('assistant:1', value, { status: 'running', sealed: [sealed] }), tool('tool:1')])
      view.rerender(f.tree())
    })
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    const signal = async (hidden: boolean) => act(async () => {
      if (channel === 'visibility') {
        visibility.mockReturnValue(hidden ? 'hidden' : 'visible')
        document.dispatchEvent(new Event('visibilitychange'))
      } else window.dispatchEvent(new Event(hidden ? 'dsha:background' : 'dsha:foreground'))
    })
    await publish(answer)
    await paint(5)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(answer.length)
    await signal(true)
    const backlog = `${answer}${' appended through the same live source '.repeat(12)}`
    await publish(backlog)
    expect(text(view.container, 'assistant:1')).toBe(prefix)
    await paint(12)
    const hiddenProgress = text(view.container, 'assistant:1')!
    expect(hiddenProgress.startsWith(prefix)).toBe(true)
    expect(hiddenProgress.length).toBeGreaterThan(prefix.length)
    expect(hiddenProgress.length).toBeLessThan(backlog.length)
    expect(row(view.container, 'tool:1')).toBeNull()
    await signal(false)
    expect(text(view.container, 'assistant:1')).toBe(hiddenProgress)
    timestamp += 60_000
    await paint()
    const afterGap = text(view.container, 'assistant:1')!
    expect(afterGap.startsWith(hiddenProgress)).toBe(true)
    expect(afterGap.length - hiddenProgress.length).toBeGreaterThan(0)
    expect(afterGap.length - hiddenProgress.length).toBeLessThanOrEqual(4)
    expect(afterGap.length).toBeLessThan(backlog.length)
    await until(() => text(view.container, 'assistant:1') === backlog)
    expect(row(view.container, 'tool:1')).toBeNull()
    await publish(backlog, true)
    await until(() => row(view.container, 'tool:1') !== null)
  })

  it.each([' ', '\n', 'a'])('removes only rendered-empty official Markdown blocks from layout (single character %j)', async (single: string) => {
    const style = document.createElement('style')
    // Vitest resolves CSS Modules without injecting them into jsdom. Apply the
    // inner-block rule here; whole-seat selectors are checked with DOMSelector
    // above because jsdom's built-in matcher does not support native :has rules.
    style.textContent = readFileSync('src/client/SessionPlaybackAssistant.module.css', 'utf8')
      .split('/* A null card renderer')[0]!
      .replaceAll('.projectionAnchor', `.${projectionCss.projectionAnchor}`)
    document.head.append(style)
    const f = fixture({ officialMarkdown: true, nativeSeats: true })
    const view = render(f.tree())
    try {
      const tail = 'Visible tail paragraph. '.repeat(12)
      const blocks: AssistantBlock[] = [
        { kind: 'text', text: single }, { kind: 'text', text: '\n' }, { kind: 'text', text: tail },
      ]
      await act(async () => {
        f.set([assistant('assistant:1', '', { status: 'running', sealed: [false, false, false], blocks })])
        view.rerender(f.tree())
      })
      await until(() => view.container.querySelector('[data-session-playback-anchor]') !== null)
      const anchor = view.container.querySelector<HTMLTemplateElement>('[data-session-playback-anchor]')
      expect(anchor?.classList.contains(projectionCss.projectionAnchor!)).toBe(true)
      const body = anchor?.nextElementSibling?.firstElementChild
      if (body === null || body === undefined) throw new Error('expected the official AssistantMarkdown block column')
      const wrappers = Array.from(body.children)
      expect(wrappers).toHaveLength(3)
      expect(wrappers.every(element => element.matches(':empty'))).toBe(single !== 'a')
      expect(wrappers.map(element => getComputedStyle(element).display)).toEqual([single === 'a' ? 'block' : 'none', 'none', 'none'])

      // Revealing changes the content of the same keyed Markdown components.
      // Whitespace is retained in the projected data but paints no Markdown.
      await act(async () => {
        f.set([assistant('assistant:1', '', { status: 'running', sealed: [true, true, false], blocks })])
        view.rerender(f.tree())
      })
      await until(() => {
        const last = f.seenNodes.at(-1)?.node.data.blocks[2]
        return last?.kind === 'text' && last.text === tail
          && body.textContent === `${single === 'a' ? 'a' : ''}${tail.trimEnd()}`
      })
      expect(Array.from(body.children)).toEqual(wrappers)
      expect(getComputedStyle(wrappers[0]!).display).toBe(single === 'a' ? 'block' : 'none')
      expect(getComputedStyle(wrappers[1]!).display).toBe('none')
      expect(getComputedStyle(wrappers[2]!).display).toBe('block')
      expect(wrappers[2]!.querySelector('p')).not.toBeNull()
      expect(f.seenNodes.at(-1)?.node.data.blocks.map(block => block.kind === 'text' ? block.text : '')).toEqual([single, '\n', tail])

      const withCode = `${tail}\n\n\`\`\`ts\nconst value = 1\n\`\`\``
      await act(async () => {
        f.set([assistant('assistant:1', '', { status: 'running', sealed: [true, true, true], blocks: [
          ...blocks.slice(0, 2), { kind: 'text', text: withCode },
        ] })])
        view.rerender(f.tree())
      })
      await until(() => {
        const last = f.seenNodes.at(-1)?.node.data.blocks[2]
        return last?.kind === 'text' && last.text === withCode
      })
      expect(Array.from(body.children)).toEqual(wrappers)
      const code = wrappers[2]!.querySelector('pre')
      expect(code?.textContent).toContain('const value = 1')
      expect(code === null ? undefined : getComputedStyle(code).display).not.toBe('none')

      // Disabling streaming removes only our scope, restoring native layout
      // without deleting blocks or replacing their Markdown DOM instances.
      await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
      expect(anchor?.classList.contains(projectionCss.projectionAnchor!)).toBe(false)
      expect(Array.from(body.children)).toEqual(wrappers)
      expect(wrappers.map(element => getComputedStyle(element).display)).toEqual(['block', 'block', 'block'])
      await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true }) })
      expect(anchor?.classList.contains(projectionCss.projectionAnchor!)).toBe(true)
      expect(getComputedStyle(wrappers[1]!).display).toBe('none')
    } finally {
      view.unmount()
      style.remove()
    }
  })

  it('hides only sealed ZWSP-only text blocks while retaining their sources and following answer', async () => {
    const style = document.createElement('style')
    style.textContent = readFileSync('src/client/SessionPlaybackAssistant.module.css', 'utf8')
      .split('/* A null card renderer')[0]!
      .replaceAll('.projectionAnchor', `.${projectionCss.projectionAnchor}`)
    document.head.append(style)
    const f = fixture({ officialMarkdown: true, nativeSeats: true })
    const view = render(f.tree())
    try {
      const invisible = ' \n\u200B\t'
      const answer = '已经清理并重新安装成功。\n\n保留正文内的零宽字符：前\u200B后 👩‍💻。'
      const blocks: AssistantBlock[] = [
        { kind: 'text', text: ' ' }, { kind: 'text', text: invisible }, { kind: 'text', text: answer },
      ]
      await act(async () => {
        f.set([assistant('assistant:1', '', { status: 'running', sealed: [true, false], blocks: blocks.slice(0, 2) })])
        view.rerender(f.tree())
      })
      const sourceId = JSON.stringify(['assistant:1', 'wire:1'])
      await until(() => f.playback()!.playback.read(sourceId).text === invisible)
      const anchor = view.container.querySelector('[data-session-playback-anchor]')!
      const body = anchor.nextElementSibling!.firstElementChild!
      const invisibleWrapper = body.children[1]!
      expect(invisibleWrapper.querySelector('p')?.textContent).toContain('\u200B')

      const original = assistant('assistant:1', '', { status: 'running', sealed: [true, true, true], blocks })
      await act(async () => { f.set([original]); view.rerender(f.tree()) })
      const answerId = JSON.stringify(['assistant:1', 'wire:2'])
      await until(() => f.playback()!.playback.read(answerId).text === answer
        && f.playback()!.playback.read(answerId).pending === false)
      expect(Array.from(body.children)).toHaveLength(3)
      expect(body.children[1]).toBe(invisibleWrapper)
      expect(invisibleWrapper.matches(':empty')).toBe(true)
      expect(getComputedStyle(invisibleWrapper).display).toBe('none')
      expect([...body.querySelectorAll('p')].map(paragraph => paragraph.textContent))
        .toEqual(answer.split('\n\n'))
      expect(f.playback()!.playback.read(sourceId)).toMatchObject({ text: invisible, entered: true, pending: false })
      expect(original).toHaveProperty('data.blocks', [
        { kind: 'text', text: ' ' }, { kind: 'text', text: invisible }, { kind: 'text', text: answer },
      ])
      expect(f.seenNodes.at(-1)?.node.data.blocks).toEqual([
        blocks[0], { kind: 'text', text: '' }, blocks[2],
      ])
    } finally {
      view.unmount()
      style.remove()
    }
  })

  it('cleans cold settled history display copies without playback subscriptions or replacing native Markdown', async () => {
    const style = document.createElement('style')
    style.textContent = readFileSync('src/client/SessionPlaybackAssistant.module.css', 'utf8')
      .split('/* A null card renderer')[0]!
      .replaceAll('.projectionAnchor', `.${projectionCss.projectionAnchor}`)
    document.head.append(style)
    const f = fixture({ officialMarkdown: true, nativeSeats: true, expanded: false })
    const invisible = ' \n\u200B\t'
    const reasoning = 'Historical reasoning summary\nThe full reasoning can still be opened manually.'
    const answer = '历史正文保留内嵌零宽字符：前\u200B后。'
    const blocks: AssistantBlock[] = [
      { kind: 'text', text: ' ' }, { kind: 'text', text: invisible },
      { kind: 'reasoning', text: reasoning }, { kind: 'text', text: answer },
    ]
    const original = assistant('assistant:1', '', { status: 'settled', closed: true, blocks })
    f.set([original], [entry(original.key)], 'replace')
    const register = vi.spyOn(PlaybackScope.prototype, 'register')
    const upsert = vi.spyOn(SessionPlayback.prototype, 'upsert')
    const identities = vi.spyOn(PlaybackScope.prototype, 'blocks')
    const follow = vi.spyOn(followHost, 'FollowHost')
    const view = render(f.tree())
    try {
      const anchor = view.container.querySelector('[data-session-playback-anchor]')!
      const native = anchor.nextElementSibling!
      const body = native.firstElementChild!
      const wrappers = Array.from(body.children)
      expect(anchor.classList.contains(projectionCss.projectionAnchor!)).toBe(true)
      expect(wrappers).toHaveLength(4)
      expect(wrappers.slice(0, 2).map(element => element.matches(':empty'))).toEqual([true, true])
      expect(wrappers.slice(0, 2).map(element => getComputedStyle(element).display)).toEqual(['none', 'none'])
      expect(wrappers[3]!.querySelector('p')?.textContent).toBe(answer)
      expect(f.seenNodes.at(-1)?.node.data.blocks).toEqual([
        blocks[0], { kind: 'text', text: '' }, blocks[2], blocks[3],
      ])
      expect(f.seenNodes.at(-1)?.node).not.toBe(original)
      expect(original).toHaveProperty('data.blocks', blocks)
      expect(blocks[1]).toEqual({ kind: 'text', text: invisible })

      const disclosure = wrappers[2]!.querySelector('[aria-expanded]')!
      expect(disclosure.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(disclosure)
      expect(disclosure.getAttribute('aria-expanded')).toBe('true')
      expect(wrappers[2]!.textContent).toContain(reasoning)
      const scope = f.playback()!
      const listeners = () => (scope.playback as unknown as { sourceListeners: Map<string, unknown> }).sourceListeners.size
      expect(listeners()).toBe(0)
      for (const enabled of [false, true]) {
        await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled }) })
        expect(view.container.querySelector('[data-session-playback-anchor]')).toBe(anchor)
        expect(anchor.nextElementSibling).toBe(native)
        expect(Array.from(body.children)).toEqual(wrappers)
        expect(anchor.classList.contains(projectionCss.projectionAnchor!)).toBe(enabled)
        expect(disclosure.getAttribute('aria-expanded')).toBe('true')
        expect(wrappers[2]!.textContent).toContain(reasoning)
        expect(wrappers[3]!.querySelector('p')?.textContent).toBe(answer)
        expect(getComputedStyle(wrappers[0]!).display).toBe(enabled ? 'none' : 'block')
        expect(getComputedStyle(wrappers[1]!).display).toBe(enabled ? 'none' : 'block')
        expect(wrappers[1]!.matches(':empty')).toBe(enabled)
        if (!enabled) {
          expect(wrappers[1]!.querySelector('p')?.textContent).toContain('\u200B')
          expect(f.seenNodes.at(-1)?.node).toBe(original)
        }
        expect(listeners()).toBe(0)
      }
      await paint(3)
      expect(register).not.toHaveBeenCalled()
      expect(upsert).not.toHaveBeenCalled()
      expect(identities).not.toHaveBeenCalled()
      expect(follow).not.toHaveBeenCalled()
      expect(listeners()).toBe(0)
      expect(f.mounts).toEqual([original.key])
      expect(original).toHaveProperty('data.blocks', blocks)
    } finally {
      view.unmount()
      style.remove()
    }
  })

  it('marks a cold settled whitespace and ZWSP-only history seat as layout-empty', async () => {
    const layout = layoutStyles()
    const f = fixture({ officialMarkdown: true, nativeLayout: true })
    const blocks: AssistantBlock[] = [
      { kind: 'text', text: ' \n\t' }, { kind: 'text', text: '\u200B' }, { kind: 'text', text: ' \u200B\n\u200B' },
    ]
    const original = assistant('assistant:1', '', { closed: true, blocks })
    f.set([original], [entry(original.key, 'response')], 'replace')
    const view = render(f.tree())
    const seat = view.container.querySelector('[data-seat]')!
    const outer = seat.parentElement!
    await until(() => outer.getAttribute('data-smooth-layout-item') === 'empty')
    const anchor = seat.querySelector('[data-session-playback-anchor]')!
    const native = anchor.nextElementSibling!
    const wrappers = Array.from(native.firstElementChild!.children)
    expect(wrappers).toHaveLength(3)
    expect(wrappers.every(element => element.matches(':empty'))).toBe(true)
    expect(seat.textContent).toBe('')
    expect(seat.getAttribute('data-smooth-empty')).toBe('assistant')
    expect(outer.getAttribute('data-smooth-empty')).toBe('assistant')
    expect(layout.collapses(outer)).toBe(true)
    expect(layout.spaces(outer)).toBe(false)
    expect(layout.marginTop(outer)).toBe('0')
    expect(original).toHaveProperty('data.blocks', blocks)
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
    expect(layout.collapses(outer)).toBe(false)
    expect(seat.querySelector('[data-session-playback-anchor]')).toBe(anchor)
    expect(anchor.nextElementSibling).toBe(native)
    expect(Array.from(native.firstElementChild!.children)).toEqual(wrappers)
    expect(seat.textContent).toContain('\u200B')
    expect(view.container.querySelector('[data-smooth-layout], [data-smooth-layout-item], [data-smooth-empty]')).toBeNull()
    await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true }) })
    await until(() => outer.getAttribute('data-smooth-layout-item') === 'empty')
    expect(seat.textContent).toBe('')
    expect(layout.collapses(outer)).toBe(true)
    expect(Array.from(native.firstElementChild!.children)).toEqual(wrappers)
  })

  it.each([
    { label: 'no blocks', blocks: [] },
    { label: 'tool heads only', blocks: [{ kind: 'tool-call', callId: 'call:1', name: 'tool', argsRaw: '{}' }] },
  ])('preserves a null native cold settled history seat with $label', async ({ blocks }: { blocks: AssistantBlock[] }) => {
    const layout = layoutStyles()
    const f = fixture({ officialMarkdown: true, nativeLayout: true })
    const original = assistant('assistant:1', '', { closed: true, blocks })
    f.set([original], [entry(original.key, 'response')], 'replace')
    const view = render(f.tree())
    const seat = view.container.querySelector('[data-seat]')!
    const outer = seat.parentElement!
    await act(async () => {})
    expect(outer.getAttribute('data-smooth-layout-item')).toBe('empty')
    expect(seat.matches(':empty')).toBe(true)
    // Chat no longer forces height:0 on an empty assistant slot. The browser
    // suite measures its actual height; here verify the exact box and margin.
    expect(outer.childNodes).toHaveLength(1)
    expect(layout.marginTop(outer)).toBe('0')
    expect(layout.spaces(outer)).toBe(false)
    expect(original).toHaveProperty('data.blocks', blocks)
  })

  it('cleans an attached live owner after it becomes static while preserving unsealed and embedded ZWSP', async () => {
    const style = document.createElement('style')
    style.textContent = readFileSync('src/client/SessionPlaybackAssistant.module.css', 'utf8')
      .split('/* A null card renderer')[0]!
      .replaceAll('.projectionAnchor', `.${projectionCss.projectionAnchor}`)
    document.head.append(style)
    const f = fixture({ officialMarkdown: true, nativeSeats: true })
    const view = render(f.tree())
    try {
      const sealed = ' \u200B\n'
      const unsealed = '\u200B '
      const answer = '正文中前\u200B后的字符仍然保留。'
      const blocks: AssistantBlock[] = [
        { kind: 'text', text: sealed }, { kind: 'text', text: unsealed }, { kind: 'text', text: answer },
      ]
      const original = assistant('assistant:1', '', { status: 'running', sealed: [true, false, true], blocks })
      await act(async () => { f.set([original]); view.rerender(f.tree()) })
      const scope = f.playback()!
      const unsealedId = JSON.stringify([original.key, 'wire:1'])
      expect(scope.baseline.isLiveStep(1, 1)).toBe(true)
      await until(() => scope.playback.read(unsealedId).text === unsealed)
      const anchor = view.container.querySelector('[data-session-playback-anchor]')!
      const native = anchor.nextElementSibling!
      const body = native.firstElementChild!
      const wrappers = Array.from(body.children)
      expect(wrappers[0]!.matches(':empty')).toBe(true)
      expect(wrappers[1]!.querySelector('p')?.textContent).toContain('\u200B')

      await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: false }) })
      // Disabling freezes the event baseline, so re-enabling leaves this same
      // attached SessionPlaybackAssistant on its liveIds.length === 0 branch.
      expect(scope.active).toBe(false)
      expect(scope.baseline.isLiveStep(1, 1)).toBe(false)
      expect(f.seenNodes.at(-1)?.node).toBe(original)
      expect(anchor.classList.contains(projectionCss.projectionAnchor!)).toBe(false)
      expect(wrappers[0]!.querySelector('p')?.textContent).toContain('\u200B')
      const identities = vi.spyOn(scope, 'blocks')
      await act(async () => { f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true }) })
      expect(scope.active).toBe(true)
      expect(scope.baseline.isLiveStep(1, 1)).toBe(false)
      expect(scope.baseline.isAnimatedBlock({ turn: 1, step: 1, attemptId: `${original.key}:attempt:1`, blockIndex: 0, blockSeq: 100 })).toBe(false)
      // The cold-history wrapper never asks for identities. This confirms the
      // already-attached owner renders its static branch after re-enabling.
      expect(identities).toHaveBeenCalledWith(original)
      expect(view.container.querySelector('[data-session-playback-anchor]')).toBe(anchor)
      expect(anchor.nextElementSibling).toBe(native)
      expect(Array.from(body.children)).toEqual(wrappers)
      expect(anchor.classList.contains(projectionCss.projectionAnchor!)).toBe(true)
      expect(wrappers[0]!.matches(':empty')).toBe(true)
      expect(getComputedStyle(wrappers[0]!).display).toBe('none')
      expect(wrappers[1]!.querySelector('p')?.textContent).toContain('\u200B')
      expect(getComputedStyle(wrappers[1]!).display).toBe('block')
      expect(wrappers[2]!.querySelector('p')?.textContent).toBe(answer)
      expect(f.seenNodes.at(-1)?.node.data.blocks).toEqual([{ kind: 'text', text: '' }, blocks[1], blocks[2]])
      expect(original).toHaveProperty('data.blocks', blocks)
      expect(blocks[0]).toEqual({ kind: 'text', text: sealed })
      expect(f.mounts).toEqual([original.key])
    } finally {
      view.unmount()
      style.remove()
    }
  })

  it.each(['7px', 'normal', '10%'])('captures queued empty Assistant block placeholders and layout without capturing reply text (gap %s)', async (parentGap: string) => {
    const f = fixture({ markdown: true })
    const port = document.createElement('div')
    port.setAttribute('data-conversation-scroll', '')
    const flow = document.createElement('div')
    flow.setAttribute('data-chat-flow', '')
    port.append(flow)
    document.body.append(port)
    const view = render(f.tree(), { container: flow })
    try {
      const privateReply = 'probe-secret-never-export-this-text'
      const firstBlock = `visible head ${privateReply}`
      await act(async () => {
        f.set([assistant('assistant:1', firstBlock, { status: 'running', sealed: [true] })])
        view.rerender(f.tree())
      })
      await until(() => text(view.container, 'assistant:1') === firstBlock)
      const renderedRow = row(view.container, 'assistant:1')
      if (renderedRow === null) throw new Error('expected the admitted Assistant row')
      renderedRow.style.marginTop = '12px'
      renderedRow.style.marginBottom = '5px'
      renderedRow.parentElement!.style.rowGap = parentGap
      vi.spyOn(renderedRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 140, 320, 0))
      vi.spyOn(flow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 320, 200))
      await act(async () => { debugRuntime.startDiagnostics() })
      expect(debugRuntime.diagnosticsActive()).toBe(true)
      // The capture-start render emits the first projection sample; leave the
      // per-event diagnostic throttle window before publishing queued blocks.
      timestamp += 110
      const blocks: AssistantBlock[] = [
        { kind: 'text', text: firstBlock },
        { kind: 'text', text: 'queued second block '.repeat(8) },
        { kind: 'text', text: 'queued third block '.repeat(8) },
      ]
      await act(async () => {
        f.set([assistant('assistant:1', '', { status: 'running', sealed: [false, false, false], blocks })])
        view.rerender(f.tree())
      })
      await paint(1)
      expect(text(view.container, 'assistant:1', 1)).toBe('')
      expect(text(view.container, 'assistant:1', 2)).toBe('')

      const capture = debugRuntime.stopDiagnostics()
      if (capture === null) throw new Error('expected an active layout diagnostic capture')
      const samples = capture.samples
      expect(samples).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: 'assistant-block', turn: 1, step: 1, blockIndex: 1,
          blockKind: 'text', blockPhase: 'queued', placeholderCount: 2,
        }),
        expect.objectContaining({
          kind: 'assistant-layout', turn: 1, step: 1, mode: 'projection',
          pendingNodes: 2, records: 3, rowTopInFlowPx: 40,
          rowMarginTopPx: 12, rowMarginBottomPx: 5,
        }),
      ]))
      const layout = samples.find(sample => sample.kind === 'assistant-layout' && sample.pendingNodes === 2)
      if (parentGap === '7px') expect(layout).toHaveProperty('parentRowGapPx', 7)
      else expect(layout).not.toHaveProperty('parentRowGapPx')
      expect(JSON.stringify(capture)).not.toContain(privateReply)
    } finally {
      if (debugRuntime.diagnosticsActive()) debugRuntime.stopDiagnostics()
      view.unmount()
      port.remove()
    }
  })

  it.each(['visibility', 'native'] as const)('keeps a completed tool idle while post-tool text resumes after %s events', async (channel: 'visibility' | 'native') => {
    const f = fixture({ settings: { debugTuningEnabled: true,
      debugTuning: { ...DEFAULT_STREAM_SETTINGS.debugTuning, revealScale: 1, maxRevealCps: 600, cadenceClamp: 4 } } })
    const view = render(f.tree())
    const card = tool('tool:1')
    const answer = 'post-tool text before returning to the foreground '.repeat(20)
    const publish = async (value: string) => act(async () => {
      f.set([card, assistant('assistant:2', value, { status: 'running' })])
      view.rerender(f.tree())
    })
    await publish(answer)
    await until(() => (text(view.container, 'assistant:2')?.length ?? 0) > 0)
    const prefix = text(view.container, 'assistant:2')!
    const nativeCard = row(view.container, 'tool:1')!
    expect(nativeCard.querySelector('header')?.textContent).toBe('complete tool:1')
    expect(nativeCard.querySelector('button')?.textContent).toBe('official action')
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    const signal = async (hidden: boolean) => act(async () => {
      if (channel === 'visibility') {
        visibility.mockReturnValue(hidden ? 'hidden' : 'visible')
        document.dispatchEvent(new Event('visibilitychange'))
      } else window.dispatchEvent(new Event(hidden ? 'dsha:background' : 'dsha:foreground'))
    })
    await signal(true)
    const backlog = `${answer}${' text received during the frame gap '.repeat(40)}`
    await publish(backlog)
    expect(text(view.container, 'assistant:2')).toBe(prefix)
    await signal(false)
    const takeRecords = vi.spyOn(MutationObserver.prototype, 'takeRecords')
    timestamp += 60_000
    await paint()
    const resumed = text(view.container, 'assistant:2')!
    expect(resumed.startsWith(prefix)).toBe(true)
    expect(resumed.length - prefix.length).toBeGreaterThan(0)
    expect(resumed.length - prefix.length).toBeLessThanOrEqual(4)
    expect(takeRecords).not.toHaveBeenCalled()
    expect(row(view.container, 'tool:1')).toBe(nativeCard)
    await until(() => text(view.container, 'assistant:2') === backlog)
    expect(nativeCard.querySelector('header')?.textContent).toBe('complete tool:1')
    expect(takeRecords).not.toHaveBeenCalled()
  })

  it('interleaves two text blocks from the same assistant with the tool protocol event between them', async () => {
    const f = fixture()
    const view = render(f.tree())
    const first = 'first protocol block '.repeat(16)
    const second = 'second protocol block '.repeat(16)
    await act(async () => {
      f.set([assistant('assistant:1', '', { sealed: [true, true], seqs: [100, 300], blocks: [
        { kind: 'text', text: first }, { kind: 'text', text: second },
      ] }), tool('tool:1')])
      view.rerender(f.tree())
    })
    let firstPaced = false
    let secondPaced = false
    await until(() => text(view.container, 'assistant:1', 1) === second, () => {
      const a = text(view.container, 'assistant:1') ?? ''
      const b = text(view.container, 'assistant:1', 1) ?? ''
      firstPaced ||= a.length > 0 && a.length < first.length
      secondPaced ||= b.length > 0 && b.length < second.length
      if (a !== first) {
        expect(row(view.container, 'tool:1')).toBeNull()
        expect(b).toBe('')
      }
      if (row(view.container, 'tool:1')) expect(a).toBe(first)
      if (b !== '') expect(row(view.container, 'tool:1')).not.toBeNull()
    })
    expect(firstPaced).toBe(true)
    expect(secondPaced).toBe(true)
    expect(f.mounts).toEqual(['assistant:1', 'tool:1'])
  })

  it('uses protocol order when reasoning group members and response seats have different visual order', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const reasoning = `${'earliest protocol reasoning '.repeat(20)}\n\n`
    const summary = reasoning.slice(0, reasoning.indexOf('\n'))
    const response = 'last protocol response '.repeat(16)
    await act(async () => {
      f.group('process:1', ['tool:1', { key: 'assistant:1', groupPart: 'reasoning' }])
      f.set([assistant('assistant:1', '', { status: 'running', seqs: [100, 300], sealed: [true, true], blocks: [
        { kind: 'reasoning', text: reasoning }, { kind: 'text', text: response },
      ] }), tool('tool:1')], [entry('assistant:1', 'response'), { kind: 'group', key: 'process:1' } as Entry])
      view.rerender(f.tree())
    })
    await until(() => text(view.container, 'assistant:1', 1, 'response') === response, () => {
      const visible = text(view.container, 'assistant:1', 0, 'reasoning') ?? ''
      if (visible !== summary) {
        expect(text(view.container, 'assistant:1', 1, 'response') ?? '').toBe('')
      }
      if (row(view.container, 'tool:1')) expect(visible).toBe(summary)
      if ((text(view.container, 'assistant:1', 1, 'response') ?? '') !== '') {
        expect(row(view.container, 'tool:1')).not.toBeNull()
      }
    })
    expect(text(view.container, 'assistant:1', 0, 'reasoning')).toBe(summary)
    expect(view.container.querySelector('[data-group="process:1"]')).not.toBeNull()
    // The response seat precedes the group in React's tree and may mount in
    // the same commit as the tool. The per-frame assertions above enforce
    // protocol admission without mistaking React's traversal for wire order.
    expect(f.mounts.filter(key => key === 'assistant:1')).toHaveLength(2)
    expect(f.mounts.filter(key => key === 'tool:1')).toHaveLength(1)
  })

  it('shows completed summaries immediately and keeps manual ownership of two reasoning blocks independent', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const first = `${'first independent reasoning '.repeat(16)}\n\nfirst body continuation`
    const second = `${'second independent reasoning '.repeat(80)}\n\nsecond body continuation`
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [true, true, true], blocks: [
        { kind: 'reasoning', text: first }, { kind: 'reasoning', text: second }, { kind: 'text', text: 'final answer' },
      ] })])
      view.rerender(f.tree())
    })
    await paint(8)
    expect(text(view.container, 'assistant:1')).toBe(first.split('\n')[0])
    expect(text(view.container, 'assistant:1', 1)).toBe(second.split('\n')[0])
    await until(() => view.getAllByRole('button', { name: 'toggle assistant:1' }).length === 2)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[1]!)
    expect(text(view.container, 'assistant:1', 1)).toBe(second)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(true)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="1"]')?.hasAttribute('hidden')).toBe(false)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[0]!)
    expect(text(view.container, 'assistant:1')).toBe(first)
    expect(text(view.container, 'assistant:1', 1)).toBe(second)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(false)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="1"]')?.hasAttribute('hidden')).toBe(false)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[1]!)
    await until(() => text(view.container, 'assistant:1', 2) === 'final answer')
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(false)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="1"]')?.hasAttribute('hidden')).toBe(true)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[1]!)
    expect(text(view.container, 'assistant:1', 1)).toBe(second)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(false)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="1"]')?.hasAttribute('hidden')).toBe(false)
  })

  it.each(['foreground', 'paused background'] as const)('admits an automatic reasoning header, group and body together after %s microtasks', async (channel: 'foreground' | 'paused background') => {
    const follow = vi.spyOn(followHost, 'FollowHost')
    const f = fixture({ expanded: false, nativeSeats: true, groupSelectors: true, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const key = 'assistant:1'
    const id = JSON.stringify([key, 'wire:0'])
    const reasoning = 'first visible reasoning batch '.repeat(40)
    if (channel === 'paused background') await act(async () => {
      window.dispatchEvent(new Event('dsha:background'))
    })
    const frameTime = timestamp
    await act(async () => {
      f.group('process:1', [{ key, groupPart: 'reasoning' }])
      f.set([assistant(key, '', { status: 'running', blocks: [{ kind: 'reasoning', text: reasoning }] })],
        [{ kind: 'group', key: 'process:1' } as Entry])
      view.rerender(f.tree())
    })
    // The real ledger and its hidden summary publish while RAF is paused.
    await act(async () => {})
    const scope = f.playback()!
    expect(timestamp).toBe(frameTime)
    expect(scope.reasoningAutoPlayback(id)).toBe(true)
    expect(scope.playback.read(`${id}:summary`).entered).toBe(true)
    const assertPresentation = () => {
      const prefix = visibleReasoningText(scope.playback.read(id).text)
      const group = view.container.querySelector('[data-group="process:1"]')
      const header = view.queryByRole('button', { name: `toggle ${key}` })
      if (prefix.trim() === '') {
        expect(group).toBeNull()
        expect(row(view.container, key, 'reasoning')).toBeNull()
        expect(header).toBeNull()
        expect(follow).not.toHaveBeenCalled()
        expect(f.slot).not.toHaveBeenCalled()
      } else {
        expect(group).not.toBeNull()
        expect(group?.querySelector('[data-group-toggle]')?.getAttribute('aria-expanded')).toBe('true')
        expect(group?.contains(row(view.container, key, 'reasoning'))).toBe(true)
        expect(header?.textContent).toBe('官方:message.think')
        const body = row(view.container, key, 'reasoning')?.querySelector('[data-block="0"]')
        expect(body?.hasAttribute('hidden')).toBe(false)
        expect(body?.textContent).toBe(prefix)
        expect(follow.mock.lastCall?.[0]).toMatchObject({ externalHost: true, active: true })
        expect(f.slot).toHaveBeenLastCalledWith('conversation.chat.reasoning.body', expect.objectContaining({ rawText: reasoning, text: prefix }))
      }
    }
    assertPresentation()
    if (channel === 'paused background') {
      timestamp += 60_000
      await act(async () => { window.dispatchEvent(new Event('dsha:foreground')) })
      assertPresentation()
    }
    await until(() => visibleReasoningText(scope.playback.read(id).text).trim() !== '', assertPresentation)
    assertPresentation()
    expect(text(view.container, key, 0, 'reasoning')!.length).toBeLessThan(reasoning.length)
  })

  it.each([false, true])('queues a completed reasoning final snapshot before displaying or auto-expanding it with thinkAutoExpand=%s', async (thinkAutoExpand: boolean) => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand,
      ...(thinkAutoExpand ? { debugTuningEnabled: true,
        debugTuning: { ...DEFAULT_STREAM_SETTINGS.debugTuning, cadenceClamp: 1 } } : {}),
    }, reasoningDelta: value => value.slice(0, 1) })
    const view = render(f.tree())
    const before = 'earlier queued ordinary text '.repeat(16)
    const reasoning = `Completed thought heading\n\n${'reasoning delivered in the final snapshot '.repeat(16)}`
    const response = 'response follows the thought'
    await act(async () => {
      window.dispatchEvent(new Event('dsha:background'))
      f.set([assistant('assistant:1', '', { status: 'settled', sealed: [true, true, true], blocks: [
        { kind: 'text', text: before }, { kind: 'reasoning', text: reasoning }, { kind: 'text', text: response },
      ] })])
      view.rerender(f.tree())
    })
    const scope = f.playback()!
    const beforeId = JSON.stringify(['assistant:1', 'wire:0'])
    const reasoningId = JSON.stringify(['assistant:1', 'wire:1'])
    const noPrematureThought = () => {
      if (!scope.playback.read(beforeId).pending) return
      expect(scope.playback.read(reasoningId).entered).toBe(false)
      expect(text(view.container, 'assistant:1', 1) ?? '').toBe('')
      expect(text(view.container, 'assistant:1', 2) ?? '').toBe('')
      expect(view.queryByRole('button', { name: 'toggle assistant:1' })).toBeNull()
      expect(f.slot).not.toHaveBeenCalled()
    }
    noPrematureThought()
    await act(async () => { window.dispatchEvent(new Event('dsha:foreground')) })
    noPrematureThought()
    await until(() => scope.playback.read(reasoningId).entered, noPrematureThought)
    expect(text(view.container, 'assistant:1', 0)).toBe(before)
    if (thinkAutoExpand) {
      expect(scope.reasoningAutoPlayback(reasoningId)).toBe(true)
      expect(scope.playback.read(reasoningId).pending).toBe(true)
      // The preceding block spends the one-character frame budget. Body entry
      // alone must not mount its native header or open its disclosure.
      expect(scope.playback.read(reasoningId)).toMatchObject({ entered: true, text: '' })
      expect(view.queryByRole('button', { name: 'toggle assistant:1' })).toBeNull()
      expect(row(view.container, 'assistant:1')?.querySelector('[data-block="1"]')?.textContent ?? '').toBe('')
      expect(f.slot).not.toHaveBeenCalled()
      await until(() => scope.playback.read(reasoningId).text !== '')
      const prefix = text(view.container, 'assistant:1', 1)!
      expect(prefix.length).toBeGreaterThan(0)
      expect(prefix.length).toBeLessThan(reasoning.length)
      expect(view.queryByRole('button', { name: 'toggle assistant:1' })).not.toBeNull()
      expect(row(view.container, 'assistant:1')?.querySelector('[data-block="1"]')?.hasAttribute('hidden')).toBe(false)
      expect(f.slot).toHaveBeenLastCalledWith('conversation.chat.reasoning.body', expect.objectContaining({ rawText: reasoning, text: prefix }))
    }
    await until(() => text(view.container, 'assistant:1', 2) === response, () => {
      if (scope.playback.read(reasoningId).pending) expect(text(view.container, 'assistant:1', 2) ?? '').toBe('')
    })
    expect(scope.playback.read(reasoningId).pending).toBe(false)
    expect(text(view.container, 'assistant:1', 1)).toBe(thinkAutoExpand ? reasoning : 'Completed thought heading')
  })

  it.each([false, true])('revokes completed reasoning admission when an earlier source reopens with thinkAutoExpand=%s', async (thinkAutoExpand: boolean) => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand } })
    const view = render(f.tree())
    const reasoning = 'completed reasoning summary'
    const response = 'later ordinary response'
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'settled', sealed: [true, true], blocks: [
        { kind: 'reasoning', text: reasoning }, { kind: 'text', text: response },
      ] })])
      view.rerender(f.tree())
    })
    await until(() => text(view.container, 'assistant:1', 1) === response)
    const scope = f.playback()!
    const id = JSON.stringify(['assistant:1', 'wire:0'])
    await act(async () => {
      scope.playback.upsert('earlier-source', [{ id: 'earlier-source-text', order: [50],
        text: 'earlier backlog '.repeat(30), sealed: true }], true)
    })
    const assertWaiting = () => {
      if (!scope.playback.read('earlier-source-text').pending) return
      expect(scope.playback.read(id).entered).toBe(false)
      expect(text(view.container, 'assistant:1', 0) ?? '').toBe('')
      expect(text(view.container, 'assistant:1', 1) ?? '').toBe('')
    }
    assertWaiting()
    await until(() => text(view.container, 'assistant:1', 1) === response, assertWaiting)
    expect(text(view.container, 'assistant:1', 0)).toBe(reasoning)
  })

  it('auto-expands a settled reasoning batch while its playback is still pending', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const reasoning = 'settled but not yet presented reasoning '.repeat(80)
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'settled', sealed: [true], blocks: [
        { kind: 'reasoning', text: reasoning },
      ] })])
      view.rerender(f.tree())
    })
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(reasoning.length)
    expect(row(view.container, 'assistant:1')?.querySelector('[data-block="0"]')?.hasAttribute('hidden')).toBe(false)
    expect(f.slot).toHaveBeenLastCalledWith('conversation.chat.reasoning.body', expect.objectContaining({
      rawText: reasoning, text: prefix, running: true,
    }))
    await paint(4)
    expect(text(view.container, 'assistant:1')!.startsWith(prefix)).toBe(true)
    expect(text(view.container, 'assistant:1')!.length).toBeGreaterThan(prefix.length)
    expect(text(view.container, 'assistant:1')!.length).toBeLessThan(reasoning.length)
  })

  it('keeps automatically opened reasoning and its progress unchanged by background signals', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const reasoning = 'automatically opened running reasoning '.repeat(80)
    const publish = async (value: string) => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', blocks: [{ kind: 'reasoning', text: value }] })])
      view.rerender(f.tree())
    })
    const output = () => row(view.container, 'assistant:1')?.querySelector('[data-block="0"]')
    await publish(reasoning)
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(output()?.hasAttribute('hidden')).toBe(false)
    await act(async () => { window.dispatchEvent(new Event('dsha:background')) })
    const latest = `${reasoning}${' subsequent source chunks keep normal playback '.repeat(20)}`
    await publish(latest)
    expect(text(view.container, 'assistant:1')).toBe(prefix)
    await paint(8)
    const progressed = text(view.container, 'assistant:1')!
    expect(progressed.startsWith(prefix)).toBe(true)
    expect(progressed.length).toBeGreaterThan(prefix.length)
    await act(async () => { window.dispatchEvent(new Event('dsha:foreground')) })
    expect(output()?.hasAttribute('hidden')).toBe(false)
    expect(text(view.container, 'assistant:1')).toBe(progressed)
    for (let index = 0; index < 12; index++) {
      await paint()
      expect(output()?.hasAttribute('hidden')).toBe(false)
      expect(text(view.container, 'assistant:1')!.startsWith(progressed)).toBe(true)
    }
    expect(text(view.container, 'assistant:1')!.length).toBeGreaterThan(progressed.length)
    expect(text(view.container, 'assistant:1')!.length).toBeLessThan(latest.length)
  })

  it('preserves reveal progress when a sparse wire block moves to a different dense renderer index', async () => {
    const f = fixture()
    const view = render(f.tree())
    const answer = 'stable sparse wire text '.repeat(60)
    await act(async () => {
      f.set([assistant('assistant:1', answer, { status: 'running', wireIndices: [4], seqs: [104] }), tool('tool:1')])
      view.rerender(f.tree())
    })
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(answer.length)
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', wireIndices: [0, 4], seqs: [100, 104], sealed: [true, false], blocks: [
        { kind: 'text', text: '' }, { kind: 'text', text: answer },
      ] }), tool('tool:1')])
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1', 1)).toBe(prefix)
    expect(text(view.container, 'assistant:1')).toBe('')
    expect(row(view.container, 'tool:1')).toBeNull()
    await paint(4)
    expect(text(view.container, 'assistant:1', 1)!.startsWith(prefix)).toBe(true)
    expect(text(view.container, 'assistant:1', 1)!.length).toBeGreaterThan(prefix.length)
    expect(text(view.container, 'assistant:1', 1)!.length).toBeLessThan(answer.length)
  })

  it('shows an initially mounted running prefix and existing tools immediately, then paces only appended text', async () => {
    const f = fixture({ settings: {  } })
    const history = assistant('assistant:0', 'existing closed history', { closed: true })
    const answer = 'initial running prefix '.repeat(24)
    const initial = assistant('assistant:1', answer, { status: 'running' })
    f.set([history, initial, tool('tool:1')])
    const view = render(f.tree())
    // The shared source ledger publishes in a microtask, before any animation frame.
    await act(async () => {})
    expect(text(view.container, 'assistant:0')).toBe('existing closed history')
    expect(text(view.container, 'assistant:1')).toBe(answer)
    expect(row(view.container, 'tool:1')).not.toBeNull()
    await paint(5)
    expect(text(view.container, 'assistant:1')).toBe(answer)
    const latest = `${answer}${'new live suffix '.repeat(30)}`
    await act(async () => {
      f.set([history, assistant('assistant:1', latest, { status: 'running' }), tool('tool:1'), tool('tool:2')])
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1')).toBe(answer)
    expect(row(view.container, 'tool:1')).not.toBeNull()
    expect(row(view.container, 'tool:2')).toBeNull()
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.startsWith(answer)).toBe(true)
    expect(prefix.length).toBeGreaterThan(answer.length)
    expect(prefix.length).toBeLessThan(latest.length)
    await until(() => text(view.container, 'assistant:1') === latest)
    expect(row(view.container, 'tool:2')).toBeNull()
    await act(async () => {
      f.set([history, assistant('assistant:1', latest, { status: 'running', sealed: [true] }), tool('tool:1'), tool('tool:2')])
      view.rerender(f.tree())
    })
    await until(() => row(view.container, 'tool:2') !== null)
  })

  it('adopts a first cold history replacement that arrives after an empty mount, including running text and tools', async () => {
    const f = fixture({ cold: true, settings: {  } })
    const view = render(f.tree())
    expect(view.container.querySelector('[data-node]')).toBeNull()
    const existing = 'running history received after entry '.repeat(24)
    await act(async () => {
      f.set([assistant('assistant:1', existing, { status: 'running' }), tool('tool:1')], undefined, 'replace')
      f.open()
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1')).toBe(existing)
    expect(row(view.container, 'tool:1')).not.toBeNull()
    await paint(8)
    expect(text(view.container, 'assistant:1')).toBe(existing)
    const latest = `${existing}${' live after cold load '.repeat(20)}`
    await act(async () => {
      f.set([assistant('assistant:1', latest, { status: 'running' }), tool('tool:1')])
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1')).toBe(existing)
    await paint(8)
    expect(text(view.container, 'assistant:1')!.startsWith(existing)).toBe(true)
    expect(text(view.container, 'assistant:1')!.length).toBeGreaterThan(existing.length)
    expect(text(view.container, 'assistant:1')!.length).toBeLessThan(latest.length)
  })

  it('keeps a live suffix animated when the first cold baseline and append share one React commit', async () => {
    const f = fixture({ cold: true, settings: {  } })
    const view = render(f.tree())
    const baseline = 'baseline prefix before the same React commit '
    const latest = `${baseline}${'live suffix received before rendering '.repeat(30)}`
    await act(async () => {
      f.set([assistant('assistant:1', baseline, { status: 'running' }), tool('tool:1')], undefined, 'replace')
      f.open()
      f.set([assistant('assistant:1', latest, { status: 'running' }), tool('tool:1'), tool('tool:2')])
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1')).toBe(baseline)
    expect(row(view.container, 'tool:1')).not.toBeNull()
    expect(row(view.container, 'tool:2')).toBeNull()
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.startsWith(baseline)).toBe(true)
    expect(prefix.length).toBeGreaterThan(baseline.length)
    expect(prefix.length).toBeLessThan(latest.length)
  })

  it('captures a fresh baseline when leaving A for B and returning to A', async () => {
    const f = fixture({ settings: {  } })
    const view = render(f.tree())
    const answer = 'session A queued before departure '.repeat(40)
    await act(async () => { f.set([assistant('assistant:1', answer, { status: 'running' })]); view.rerender(f.tree()) })
    await paint(8)
    expect(text(view.container, 'assistant:1')!.length).toBeLessThan(answer.length)
    await act(async () => {
      f.switchSession('session-B')
      f.set([assistant('assistant:2', 'session B existing output', { status: 'running' }), tool('tool:2')], undefined, 'replace')
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:2')).toBe('session B existing output')
    expect(row(view.container, 'tool:2')).not.toBeNull()
    await act(async () => { f.switchSession('single-clock-session'); view.rerender(f.tree()) })
    expect(text(view.container, 'assistant:1')).toBe(answer)
    const latest = `${answer}${' resumed A live suffix '.repeat(20)}`
    await act(async () => { f.set([assistant('assistant:1', latest, { status: 'running' })]); view.rerender(f.tree()) })
    expect(text(view.container, 'assistant:1')).toBe(answer)
    await paint(8)
    expect(text(view.container, 'assistant:1')!.length).toBeGreaterThan(answer.length)
    expect(text(view.container, 'assistant:1')!.length).toBeLessThan(latest.length)
  })

  it.each([false, true])('shows an entry-time reply in full when first mounted at settlement without another chunk (append first: %s)', async (appendFirst: boolean) => {
    const f = fixture()
    const answer = 'already visible before entering this conversation '.repeat(16)
    const official = retiringAssistant(answer)
    const live = official.node()
    // The running row may be folded or outside the currently mounted seats.
    // It has no renderer identity cache to hide an incomplete baseline handoff.
    f.set([live], [], 'replace')
    const view = render(f.tree())
    expect(row(view.container, live.key)).toBeNull()
    const durable = official.settle()
    if (appendFirst) {
      await act(async () => { f.retire('retiring-attempt', durable, [durable], 'append'); view.rerender(f.tree()) })
      expect(text(view.container, live.key)).toBe(answer)
    }
    await act(async () => { f.retire('retiring-attempt', durable); view.rerender(f.tree()) })
    expect(text(view.container, live.key)).toBe(answer)
    await paint(8)
    expect(text(view.container, live.key)).toBe(answer)
  })

  it.each([
    { progress: 'complete', appendFirst: false }, { progress: 'prefix', appendFirst: false },
    { progress: 'complete', appendFirst: true }, { progress: 'prefix', appendFirst: true },
  ] as const)('preserves $progress playback through actual official retirement (append first: $appendFirst)', async ({ progress, appendFirst }: { progress: 'complete' | 'prefix'; appendFirst: boolean }) => {
    const f = fixture({ settings: {  } })
    const view = render(f.tree())
    const answer = 'real official settlement should retain playback '.repeat(16)
    const official = retiringAssistant(answer)
    const live = official.node()
    const order = live.location.kind === 'step' ? live.location.step.data.get(STREAM_ORDER_DATA_KEY) : undefined
    expect(order?.blockIndices).toEqual([8])
    expect(order?.attemptId).toBe('retiring-attempt')
    await act(async () => { f.set([live, tool('tool:1')]); view.rerender(f.tree()) })
    if (progress === 'complete') await until(() => text(view.container, live.key) === answer)
    else await paint(8)
    const before = text(view.container, live.key)!
    expect(before.length).toBeGreaterThan(0)
    if (progress === 'prefix') {
      expect(before.length).toBeLessThan(answer.length)
      expect(row(view.container, 'tool:1')).toBeNull()
    } else expect(row(view.container, 'tool:1')).not.toBeNull()
    await act(async () => {
      const durable = official.settle()
      expect(durable.key).toBe(live.key)
      expect(durable.kind).toBe('assistant-step')
      expect((durable as AssistantOwner['node']).data.status).toBe('settled')
      // Match MutableSessionEventSource: settlement includes attemptId + entry,
      // or a prior durable append is followed by retirement with attemptId only.
      if (appendFirst) f.retire('retiring-attempt', durable, [durable, tool('tool:1')], 'append')
      f.retire('retiring-attempt', durable, [durable, tool('tool:1')], appendFirst ? 'retire-only' : 'settle-assistant')
      view.rerender(f.tree())
    })
    expect(text(view.container, live.key)).toBe(before)
    let previous = before.length
    for (let index = 0; index < 8; index++) {
      await paint()
      const current = text(view.container, live.key)!
      expect(current.startsWith(before)).toBe(true)
      expect(current.length).toBeGreaterThanOrEqual(previous)
      if (progress === 'complete') expect(current).toBe(answer)
      else {
        expect(current.length).toBeLessThan(answer.length)
        expect(row(view.container, 'tool:1')).toBeNull()
      }
      previous = current.length
    }
    if (progress === 'prefix') expect(previous).toBeGreaterThan(before.length)
    await until(() => text(view.container, live.key) === answer)
    expect(row(view.container, 'tool:1')).not.toBeNull()
  })

  it('paces an actual official attempt retired before React ever publishes its live node', async () => {
    const f = fixture({ settings: {  } })
    const view = render(f.tree())
    const answer = 'official coalesced retirement '.repeat(30)
    const official = retiringAssistant(answer)
    let key = ''
    await act(async () => {
      const live = official.node()
      key = live.key
      f.set([live])
      const durable = official.settle()
      f.retire('retiring-attempt', durable)
      view.rerender(f.tree())
    })
    expect(text(view.container, key) ?? '').toBe('')
    await paint(8)
    expect(text(view.container, key)!.length).toBeGreaterThan(0)
    expect(text(view.container, key)!.length).toBeLessThan(answer.length)
    await until(() => text(view.container, key) === answer)
  })

  it.each([false, true])('preserves a live suffix retired before its first React publication (existing prefix: %s)', async (existing: boolean) => {
    const f = fixture({ settings: {  } })
    const answer = 'coalesced official retirement '.repeat(30)
    const initial = existing ? 'already visible prefix ' : ''
    const live = assistant('assistant:1', initial, { status: 'running', wireIndices: [8], seqs: [100], attempt: 'coalesced' })
    if (existing) f.set([live])
    const view = render(f.tree())
    await act(async () => {})
    if (existing) expect(text(view.container, live.key)).toBe(initial)
    const final = `${initial}${answer}`
    await act(async () => {
      const running = assistant(live.key, final, { status: 'running', wireIndices: [8], seqs: [100], attempt: 'coalesced' }) as AssistantOwner['node']
      f.set([running])
      const durable = { ...running, data: { ...running.data, status: 'settled' }, location: {
        ...running.location, step: { ...(running.location as any).step, data: new Map([[STREAM_ORDER_DATA_KEY, {
          blockSeqs: new Map(), sealedBlocks: new Set(), blockIndices: [undefined], attemptId: undefined,
          revision: { reason: 'settlement', seq: 200 }, settled: true, settledSeq: 200,
        }]]) },
      } } as SourceNode
      f.retire('coalesced', durable)
      view.rerender(f.tree())
    })
    expect(text(view.container, live.key) ?? '').toBe(initial)
    await paint(8)
    const displayed = text(view.container, live.key)!
    expect(displayed.startsWith(initial)).toBe(true)
    expect(displayed.length).toBeGreaterThan(initial.length)
    expect(displayed.length).toBeLessThan(final.length)
    await until(() => text(view.container, live.key) === final)
  })

  it('restarts a same-prefix retry instead of carrying progress across attempt identities', async () => {
    const f = fixture()
    const view = render(f.tree())
    const answer = 'shared retry prefix '.repeat(50)
    await act(async () => {
      f.set([assistant('assistant:1', answer, { status: 'running', attempt: 'attempt:1' }), tool('tool:1')])
      view.rerender(f.tree())
    })
    await paint(10)
    const before = text(view.container, 'assistant:1')!
    expect(before.length).toBeGreaterThan(4)
    expect(before.length).toBeLessThan(answer.length)
    await act(async () => {
      f.set([assistant('assistant:1', `${answer} retry suffix`, { status: 'running', attempt: 'attempt:2' }), tool('tool:1')])
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1') ?? '').toBe('')
    await paint(2)
    const after = text(view.container, 'assistant:1')!
    expect(after.length).toBeGreaterThan(0)
    expect(after.length).toBeLessThan(before.length)
    expect(before.startsWith(after)).toBe(true)
    expect(row(view.container, 'tool:1')).toBeNull()
  })

  it('does not fast-forward a live prefix when interrupted history is republished or paginated', async () => {
    const f = fixture({ settings: { thinkAutoExpand: false } })
    const old = assistant('assistant:0', 'cancelled old history', { closed: true, status: 'interrupted', terminalReason: 'aborted' })
    f.set([old])
    const view = render(f.tree())
    const answer = 'ongoing live answer '.repeat(60)
    const live = assistant('assistant:1', answer, { status: 'running' })
    await act(async () => { f.set([old, live, tool('tool:1')]); view.rerender(f.tree()) })
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    expect(prefix.length).toBeLessThan(answer.length)
    await act(async () => {
      f.set([assistant('assistant:-1', '', { closed: true, status: 'interrupted', terminalReason: 'interrupted', blocks: [
        { kind: 'reasoning', text: 'older interrupted reasoning' },
      ] }), assistant('assistant:0', 'cancelled old history updated', { closed: true, status: 'interrupted', terminalReason: 'error' }),
      live, tool('tool:1')], undefined, 'prepend')
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:-1')).toBe('older interrupted reasoning')
    expect(text(view.container, 'assistant:0')).toBe('cancelled old history updated')
    expect(text(view.container, 'assistant:1')).toBe(prefix)
    expect(row(view.container, 'tool:1')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'toggle assistant:-1' }))
    expect(text(view.container, 'assistant:1')).toBe(prefix)
    await paint(4)
    expect(text(view.container, 'assistant:1')!.startsWith(prefix)).toBe(true)
    expect(text(view.container, 'assistant:1')!.length).toBeGreaterThan(prefix.length)
    expect(text(view.container, 'assistant:1')!.length).toBeLessThan(answer.length)
    expect(row(view.container, 'tool:1')).toBeNull()
  })

  it('preserves the Inner renderer, children, locale, capabilities and untruncated reasoning rawText', async () => {
    const f = fixture({ expanded: true })
    const view = render(f.tree())
    const leading: AssistantBlock = { kind: 'text', text: 'leading text' }
    const seed = 'original reasoning'
    await act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [true, false], blocks: [
        leading, { kind: 'reasoning', text: seed },
      ] })])
      view.rerender(f.tree())
    })
    await until(() => text(view.container, 'assistant:1', 1) === seed)
    const reasoning = seed + ' original reasoning '.repeat(50)
    const node = assistant('assistant:1', '', { status: 'running', sealed: [true, false], blocks: [
      leading, { kind: 'reasoning', text: reasoning },
    ] })
    await act(async () => { f.set([node]); view.rerender(f.tree()) })
    await paint(5)
    const displayed = text(view.container, 'assistant:1', 1)!
    expect(displayed.length).toBeGreaterThan(seed.length)
    expect(displayed).toBe(reasoning)
    const last = f.seenNodes.at(-1)!
    expect(last.t).toBe(f.t)
    expect(last.openFile).toBe(f.extras.openFile)
    expect(last.forkAt).toBe(f.extras.forkAt)
    expect(last.loadImage).toBe(f.extras.loadImage)
    expect(f.seenFlows.at(-1)?.renderSlot).toBe(f.slot)
    expect(view.getByTestId('official-child').textContent).toBe('official child')
    expect(view.getByRole('button', { name: 'toggle assistant:1' }).textContent).toBe('官方:message.think')
    expect(f.slot).toHaveBeenLastCalledWith('conversation.chat.reasoning.body', expect.objectContaining({
      rawText: reasoning, text: displayed, running: true,
    }))
    expect((node as AssistantOwner['node']).data.blocks[1]).toEqual({ kind: 'reasoning', text: reasoning })
  })

  it.each(['loading', 'pending'] as const)('keeps native output complete while settings are %s and adopts it without replay when ready', async (phase: 'loading' | 'pending') => {
    const f = fixture({ ready: false, settings: { enabled: phase === 'loading' } })
    const history = assistant('assistant:0', 'already loaded closed history', { closed: true })
    const answer = 'native text received before settings are ready '.repeat(12)
    f.set([history, assistant('assistant:1', answer, { status: 'running' }), tool('tool:1')])
    const view = render(f.tree())
    expect(text(view.container, 'assistant:0')).toBe('already loaded closed history')
    expect(text(view.container, 'assistant:1')).toBe(answer)
    expect(row(view.container, 'tool:1')).not.toBeNull()
    await paint(8)
    expect(text(view.container, 'assistant:1')).toBe(answer)

    const settled = assistant('assistant:1', `${answer} settled during settings initialization`)
    const previousTail = assistant('assistant:2', 'another complete native row')
    const loaded = [history, settled, tool('tool:1'), previousTail]
    await act(async () => {
      f.set(loaded)
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1')).toBe(`${answer} settled during settings initialization`)
    expect(text(view.container, 'assistant:2')).toBe('another complete native row')
    const snapshotBeforeReady = f.preferences.getSnapshot()
    await act(async () => { f.ready.set(true) })
    // Ready is independently observable even when the preferences snapshot is unchanged.
    expect(f.preferences.getSnapshot()).toBe(snapshotBeforeReady)
    if (phase === 'pending') await act(async () => {
      f.preferences.set({ ...f.preferences.getSnapshot(), enabled: true })
    })
    const complete = `${answer} settled during settings initialization`
    for (let index = 0; index < 8; index++) {
      expect(text(view.container, 'assistant:0')).toBe('already loaded closed history')
      expect(text(view.container, 'assistant:1')).toBe(complete)
      expect(text(view.container, 'assistant:2')).toBe('another complete native row')
      expect(row(view.container, 'tool:1')).not.toBeNull()
      await paint()
    }

    const fresh = 'new text after settings become ready '.repeat(16)
    await act(async () => {
      f.set([...loaded, assistant('assistant:3', fresh, { status: 'running' })])
      view.rerender(f.tree())
    })
    await paint(8)
    expect(text(view.container, 'assistant:3')!.length).toBeGreaterThan(0)
    expect(text(view.container, 'assistant:3')!.length).toBeLessThan(fresh.length)
    expect(text(view.container, 'assistant:1')).toBe(complete)
  })

  it.each(['drained', 'setting-disabled'] as const)('keeps automatically opened reasoning expanded when playback is %s', async (condition: 'drained' | 'setting-disabled') => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const reasoning = 'reasoning that was opened only for playback '.repeat(16)
    await act(async () => {
      f.set([assistant('assistant:1', '', { sealed: [true], blocks: [{ kind: 'reasoning', text: reasoning }] })])
      view.rerender(f.tree())
    })
    const output = () => row(view.container, 'assistant:1')?.querySelector('[data-block="0"]')
    await paint(8)
    expect(output()?.hasAttribute('hidden')).toBe(false)
    expect(text(view.container, 'assistant:1')!.length).toBeGreaterThan(0)
    expect(text(view.container, 'assistant:1')!.length).toBeLessThan(reasoning.length)
    if (condition === 'drained') {
      await until(() => row(view.container, 'assistant:1')?.getAttribute('data-status') === 'settled')
    } else {
      await act(async () => {
        f.preferences.set({ ...f.preferences.getSnapshot(), thinkAutoExpand: false })
      })
    }
    expect(output()?.hasAttribute('hidden')).toBe(false)
    await paint(8)
    expect(output()?.hasAttribute('hidden')).toBe(false)
    expect(text(view.container, 'assistant:1')).toBe(reasoning)
  })

  it('preserves a manual reasoning expansion after playback drains and automatic expansion is disabled', async () => {
    const f = fixture({ expanded: false, settings: { thinkAutoExpand: true } })
    const view = render(f.tree())
    const reasoning = 'manually retained reasoning disclosure '.repeat(16)
    const publish = async (value: string) => act(async () => {
      f.set([assistant('assistant:1', '', { sealed: [true], blocks: [{ kind: 'reasoning', text: value }] })])
      view.rerender(f.tree())
    })
    const output = () => row(view.container, 'assistant:1')?.querySelector('[data-block="0"]')
    await publish(reasoning)
    await paint(8)
    expect(output()?.hasAttribute('hidden')).toBe(false)
    fireEvent.click(view.getByRole('button', { name: 'toggle assistant:1' }))
    expect(output()?.hasAttribute('hidden')).toBe(true)
    fireEvent.click(view.getByRole('button', { name: 'toggle assistant:1' }))
    expect(output()?.hasAttribute('hidden')).toBe(false)
    await until(() => text(view.container, 'assistant:1') === reasoning)
    await paint(8)
    expect(output()?.hasAttribute('hidden')).toBe(false)
    await act(async () => {
      f.preferences.set({ ...f.preferences.getSnapshot(), thinkAutoExpand: false })
    })
    expect(output()?.hasAttribute('hidden')).toBe(false)
    const appended = `${reasoning} later append after the user kept this disclosure open`
    await publish(appended)
    await until(() => text(view.container, 'assistant:1') === appended, () => {
      expect(output()?.hasAttribute('hidden')).toBe(false)
    })
  })

  it('keeps identical reasoning blocks independently folded when the closed block receives more text', async () => {
    const f = fixture({ settings: { thinkAutoExpand: false } })
    const view = render(f.tree())
    const shared = 'identical reasoning text in independently owned disclosures '.repeat(6)
    const publish = async (second: string, response = '') => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [true, true, true], blocks: [
        { kind: 'reasoning', text: shared }, { kind: 'reasoning', text: second }, { kind: 'text', text: response },
      ] })])
      view.rerender(f.tree())
    })
    const output = (index: number) => row(view.container, 'assistant:1')?.querySelector(`[data-block="${index}"]`)
    await publish(shared)
    await until(() => text(view.container, 'assistant:1', 1) === shared)
    expect(output(0)?.hasAttribute('hidden')).toBe(false)
    expect(output(1)?.hasAttribute('hidden')).toBe(false)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[1]!)
    expect(output(0)?.hasAttribute('hidden')).toBe(false)
    expect(output(1)?.hasAttribute('hidden')).toBe(true)
    // This non-tail row follows native first-line summary semantics. Its hidden
    // body continuation consumes no queue budget while the response progresses.
    const appended = `${shared}\n\n${'hidden continuation must not borrow the other block disclosure '.repeat(40)}`
    const answer = 'visible response after the folded block '.repeat(12)
    await publish(appended, answer)
    await until(() => (text(view.container, 'assistant:1', 2) ?? '').length > 0, () => {
      expect(output(0)?.hasAttribute('hidden')).toBe(false)
      expect(output(1)?.hasAttribute('hidden')).toBe(true)
    })
    expect(text(view.container, 'assistant:1', 1)).toBe(shared)
    const slotCalls = f.slot.mock.calls as unknown as readonly (readonly [string, Record<string, unknown>])[]
    expect(slotCalls.some(call => call[0] === 'conversation.chat.reasoning.body' && call[1].rawText === appended)).toBe(false)
    expect(text(view.container, 'assistant:1', 2)!.length).toBeLessThan(answer.length)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[0]!)
    expect(output(0)?.hasAttribute('hidden')).toBe(true)
    expect(output(1)?.hasAttribute('hidden')).toBe(true)
    fireEvent.click(view.getAllByRole('button', { name: 'toggle assistant:1' })[1]!)
    expect(output(0)?.hasAttribute('hidden')).toBe(true)
    expect(output(1)?.hasAttribute('hidden')).toBe(false)
  })

  it.each([true, false])('keeps protocol barriers and paces post-tool text when keepStreamOnToolCall=%s', async (keepStreamOnToolCall: boolean) => {
    const f = fixture({ settings: { keepStreamOnToolCall } })
    const view = render(f.tree())
    const before = 'text before the tool protocol boundary '.repeat(20)
    const after = 'text after the tool protocol boundary '.repeat(20)
    const publish = async (sealed: boolean) => act(async () => {
      f.set([assistant('assistant:1', '', { status: 'running', sealed: [sealed, true], seqs: [100, 200], blocks: [
        { kind: 'text', text: before }, { kind: 'text', text: after },
      ] }), tool('tool:1')])
      view.rerender(f.tree())
    })
    await publish(false)
    await paint(8)
    const prefix = text(view.container, 'assistant:1')!
    expect(prefix.length).toBeGreaterThan(0)
    if (keepStreamOnToolCall) expect(prefix.length).toBeLessThan(before.length)
    else expect(prefix).toBe(before)
    expect(row(view.container, 'tool:1')).toBeNull()
    expect(text(view.container, 'assistant:1', 1) ?? '').toBe('')
    await until(() => text(view.container, 'assistant:1') === before)
    await paint(20)
    expect(row(view.container, 'tool:1')).toBeNull()
    expect(text(view.container, 'assistant:1', 1) ?? '').toBe('')

    await publish(true)
    expect(text(view.container, 'assistant:1')).toBe(before)
    await until(() => (text(view.container, 'assistant:1', 1) ?? '').length > 0)
    expect(row(view.container, 'tool:1')).not.toBeNull()
    const suffixPrefix = text(view.container, 'assistant:1', 1)!
    expect(suffixPrefix.length).toBeLessThan(after.length)
    await paint(4)
    expect(text(view.container, 'assistant:1', 1)!.startsWith(suffixPrefix)).toBe(true)
    expect(text(view.container, 'assistant:1', 1)!.length).toBeGreaterThan(suffixPrefix.length)
    expect(text(view.container, 'assistant:1', 1)!.length).toBeLessThan(after.length)
  })

  it('does not adopt queued pre-tool text through an earlier unsealed head when tool-call smoothing is disabled', async () => {
    const f = fixture({ settings: { keepStreamOnToolCall: false } })
    const view = render(f.tree())
    const queued = 'queued text that can become immediate only at the head '.repeat(16)
    const head = (sealed: boolean) => assistant('assistant:0', 'open earlier head', {
      anchorSeq: 50, seqs: [50], status: 'running', sealed: [sealed],
    })
    const later = assistant('assistant:1', queued, { seqs: [100], sealed: [true] })
    await act(async () => {
      f.set([head(false), later, tool('tool:1')])
      view.rerender(f.tree())
    })
    await until(() => text(view.container, 'assistant:0') === 'open earlier head')
    await paint(20)
    expect(row(view.container, 'assistant:1')).toBeNull()
    expect(row(view.container, 'tool:1')).toBeNull()
    await act(async () => {
      f.set([head(true), later, tool('tool:1')])
      view.rerender(f.tree())
    })
    expect(text(view.container, 'assistant:1')).toBe(queued)
    await until(() => row(view.container, 'tool:1') !== null)
  })

  it('keeps atomic entrance gated until acknowledgement without reviving a retired entrance', async () => {
    type HostProps = Parameters<typeof followHost.FollowHost>[0]
    const gates = new Map<string, HostProps>()
    const NativeFollowHost = followHost.FollowHost
    // This tests the real playback-to-FollowHost acknowledgement contract. The
    // geometric follower is replaced only so its completion signal is controlled.
    vi.spyOn(followHost, 'FollowHost').mockImplementation((props: HostProps) => {
      if (props.externalHost) return createElement(NativeFollowHost, props)
      const child = props.children as ReactElement<{ node?: SourceNode }>
      const key = child.props.node?.key
      if (key !== undefined && props.onEntranceSettled !== undefined) gates.set(key, props)
      return createElement('div', { ref: props.hostRef }, props.children)
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 300, bottom: 120, width: 300, height: 120,
      toJSON: () => ({}),
    })
    const port = document.createElement('div')
    port.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(port, 'clientHeight', { configurable: true, value: 500 })
    document.body.appendChild(port)
    const f = fixture({ settings: { controlScroll: true } })
    const view = render(f.tree(), { container: port })
    try {
      const answer = 'text after both native cards finish entering '.repeat(20)
      await act(async () => {
        f.set([tool('tool:1'), tool('tool:2'), assistant('assistant:3', answer)])
        view.rerender(f.tree())
      })
      expect(row(view.container, 'tool:1')).not.toBeNull()
      expect(gates.get('tool:1')?.entrance).toBe(true)
      expect(row(view.container, 'tool:2')).toBeNull()
      expect(row(view.container, 'assistant:3')).toBeNull()
      await paint(30)
      expect(row(view.container, 'tool:2')).toBeNull()
      expect(row(view.container, 'assistant:3')).toBeNull()
      const firstFinished = gates.get('tool:1')!.onEntranceSettled!
      await act(async () => { window.dispatchEvent(new Event('dsha:background')) })
      await paint(12)
      expect(gates.get('tool:1')?.entrance).toBe(true)
      expect(row(view.container, 'tool:2')).toBeNull()
      await act(async () => { window.dispatchEvent(new Event('dsha:foreground')) })
      expect(gates.get('tool:1')?.entrance).toBe(true)
      expect(row(view.container, 'assistant:3')).toBeNull()
      await act(async () => { firstFinished() })
      // The native card title follows its entrance in the same queue.
      await until(() => row(view.container, 'tool:2') !== null)
      expect(gates.get('tool:2')?.entrance).toBe(true)
      expect(row(view.container, 'assistant:3')).toBeNull()
      await act(async () => { firstFinished() })
      await paint(12)
      expect(row(view.container, 'assistant:3')).toBeNull()
      await act(async () => { gates.get('tool:2')!.onEntranceSettled!() })
      await until(() => (text(view.container, 'assistant:3') ?? '').length > 0)
      await paint(4)
      expect(text(view.container, 'assistant:3')!.length).toBeGreaterThan(0)
      expect(text(view.container, 'assistant:3')!.length).toBeLessThan(answer.length)
      expect(gates.get('tool:1')?.entrance).toBe(false)
      expect(gates.get('tool:2')?.entrance).toBe(false)
    } finally {
      view.unmount()
      port.remove()
    }
  })

  it('wraps actual runtime slot entries in place, handles late registration and restores officials on disposal', async () => {
    const f = fixture({ officialTurnTail: true })
    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    ctx.slots.register({ name: 'root', children: {
      'conversation.chat.flow': { kind: 'single', scope: 'session' },
      'conversation.chat.node': { kind: 'keyed', scope: 'session' },
    } } as never, () => null)
    ctx.slots.register({ name: 'conversation.chat.flow', priority: 20, children: {
      'official.flow.child': { kind: 'list', scope: 'session' },
    } } as never, f.FlowInner as never)
    ctx.slots.register({ name: 'conversation.chat.node', key: 'assistant-step', priority: 20,
      children: { 'official.assistant.child': { kind: 'list', scope: 'session' } } } as never, f.NodeInner as never)
    ctx.slots.register({ name: 'conversation.chat.node', key: 'turn-tail', priority: 20,
      children: { 'conversation.chat.turnTail': { kind: 'list', scope: 'session' } } } as never, f.NodeInner as never)
    const flow = ctx.slots.entries('conversation.chat.flow')[0]!
    const node = ctx.slots.entries('conversation.chat.node')[0]!
    const tail = ctx.slots.entries('conversation.chat.node').find(item => item.options.key === 'turn-tail')!
    const flowOptions = flow.options
    const nodeOptions = node.options
    const tailOptions = tail.options
    ctx.provide('sessions', f.sessions as never)
    const plugin = ctx.plugin({ inject: [...inject], apply })
    try {
      await plugin.await()
      expect(flow.component).not.toBe(f.FlowInner)
      expect(node.component).not.toBe(f.NodeInner)
      expect(tail.component).not.toBe(f.NodeInner)
      expect(flow.options).toBe(flowOptions)
      expect(node.options).toBe(nodeOptions)
      expect(tail.options).toBe(tailOptions)
      expect(flow.children).toBeDefined()
      expect(node.children).toBeDefined()
      expect(tail.children).toBeDefined()
      const RuntimeNode: ComponentType<ProbeOwner> = props => createElement(
        ((props.node.kind as string) === 'turn-tail' ? tail.component : node.component) as ComponentType<ProbeOwner>, props)
      f.useRuntime(flow.component as ComponentType<ChatFlowSlotProps>, RuntimeNode)
      const view = render(f.tree())
      await act(async () => {
        f.set([assistant('assistant:1', 'official runtime answer'), turnTail(1, 200)])
        view.rerender(f.tree())
      })
      expect(view.container.querySelector('[data-turn-tail]')).toBeNull()
      await until(() => text(view.container, 'assistant:1') === 'official runtime answer')
      await until(() => view.container.querySelector('[data-turn-tail] header')?.textContent === f.tailContent.getSnapshot().label)
      fireEvent.click(view.container.querySelector('[data-tail-toggle]')!)
      const open = view.container.querySelector('[data-tail-open]')!
      fireEvent.click(open)
      expect(f.extras.openFile).toHaveBeenCalledWith('src/edited.ts')
      const Late = () => createElement('aside', null, 'late official tool')
      ctx.slots.register({ name: 'conversation.chat.node', key: 'tool-call' } as never, Late as never)
      await act(async () => { await Promise.resolve() })
      const late = ctx.slots.entries('conversation.chat.node').find(item => item.options.key === 'tool-call')!
      expect(late.component).not.toBe(Late)
      await act(async () => { plugin.dispose() })
      expect(flow.component).toBe(f.FlowInner)
      expect(node.component).toBe(f.NodeInner)
      expect(tail.component).toBe(f.NodeInner)
      expect(late.component).toBe(Late)
      expect(text(view.container, 'assistant:1')).toBe('official runtime answer')
    } finally {
      plugin.dispose()
    }
  })
})
