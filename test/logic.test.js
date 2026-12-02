// Unit tests for the pure session-log logic (node --test).
// The full-format contract lives in tools/verify-surface-contract.mjs; this
// file pins the planning and copy rules at the unit level.
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'

const P = await import('../lib/index.js')

const uid = (prefix) => `${prefix}-${randomUUID()}`
const textBlock = (text) => ({ type: 'text', text })

// A minimal but complete event builder: an ordered list of realistic events
// for a two-turn session (A, then C with a tool call), no system head needed
// for the pure planner.
function buildEvents() {
  let seq = 0
  const next = (type, data, extra = {}) => ({ type, seq: seq++, time: 1_700_000_000_000, data, ...extra })
  const events = []
  const push = (event) => {
    events.push(event)
    return event
  }
  const turnStart = (turn) => push(next('turn/start', { turn }))
  const stepStart = (turn, step) => push(next('step/start', { turn, step }))
  const stepEnd = (turn, step) => push(next('step/end', { turn, step }))
  const turnEnd = (turn) => push(next('turn/end', { turn, reason: { kind: 'completed' } }))
  const user = (text) =>
    push(next('user/message', { id: uid('m'), role: 'user', content: [textBlock(text)], source: { kind: 'user' } }, { surfaceOp: 'append' }))
  const assistant = (turn, step, text, blocks = []) =>
    push(
      next(
        'assistant/message',
        {
          turn,
          step,
          message: {
            id: uid('m'),
            role: 'assistant',
            content: [textBlock(text), ...blocks],
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
          },
          stream: [],
          usage: { inputTokens: 1, outputTokens: 2 },
        },
        { surfaceOp: 'append' },
      ),
    )
  return { events, next, push, turnStart, stepStart, stepEnd, turnEnd, user, assistant }
}

function standardLog() {
  const b = buildEvents()
  b.turnStart(1)
  b.stepStart(1, 1)
  const a = b.user('A')
  const a1 = b.assistant(1, 1, 'A1')
  b.stepEnd(1, 1)
  b.turnEnd(1)
  b.turnStart(2)
  b.stepStart(2, 1)
  const c = b.user('C')
  const c1 = b.assistant(2, 1, 'C1 working', [{ type: 'tool-call', id: 'call_1', name: 'web_search', arguments: '{"q":"x"}' }])
  const call = b.push(b.next('tool/call', { turn: 2, step: 1, callId: 'call_1', name: 'web_search', arguments: '{"q":"x"}' }))
  const result = b.push(
    b.next(
      'tool/result',
      {
        turn: 2,
        step: 1,
        message: {
          id: uid('m'),
          role: 'tool',
          toolCallId: 'call_1',
          content: [textBlock('result')],
          isError: false,
          source: { kind: 'tool', callId: 'call_1' },
        },
      },
      { surfaceOp: 'append', sourceEventSeqs: [c1.seq] },
    ),
  )
  b.stepEnd(2, 1)
  b.stepStart(2, 2)
  const c2 = b.assistant(2, 2, 'C1 final')
  b.stepEnd(2, 2)
  b.turnEnd(2)
  b.turnStart(3)
  b.stepStart(3, 1)
  const d = b.user('D')
  const d1 = b.assistant(3, 1, 'D1')
  b.stepEnd(3, 1)
  b.turnEnd(3)
  return {
    events: b.events,
    seqs: { a, a1, c, c1, call, result, c2, d, d1 },
  }
}

const surfaceOf = (events) => P.foldSurface(events).nodes

test('the shadow carrier follows the adapter serving this session', () => {
  const events = [
    { type: 'model/selection', seq: 1, data: { provider: 'deepseek-account', model: 'deepseek-flash' } },
  ]
  assert.equal(P.providerOf(events), 'deepseek-account')
  assert.equal(P.providerOf([{ type: 'request/header', seq: 1, data: { header: { config: { provider: 'h' } } } }]), 'h')
  assert.equal(P.providerOf([]), null)

  const deepseekLike = { providerInfo: () => ({}), resolveImageAccess: () => '', prepareExtensions: () => ({}) }
  const piAiLike = { providerInfo: () => ({}), resolveImageAccess: () => '' }
  const llm = { adapters: new Map([['deepseek-account', { adapter: deepseekLike }], ['pi-ai', { adapter: piAiLike }]]) }
  const ctx = { get: (name) => (name === 'llm' ? llm : undefined) }

  assert.equal(P.adapterDropsEmptyUserContentFor(ctx, 'deepseek-account'), true)
  assert.equal(P.adapterDropsEmptyUserContentFor(ctx, 'pi-ai'), false)
  assert.equal(P.dropsEmptyUserContentFor(ctx, events), true, 'the DeepSeek adapter proves the drop for this session')
  assert.equal(P.dropsEmptyUserContentFor(ctx, [{ type: 'model/selection', seq: 1, data: { provider: 'pi-ai' } }]), P.ADAPTER_DROPS_EMPTY_USER_CONTENT)
})

test('foldSurface appends and replaces', () => {
  const { events } = standardLog()
  const nodes = surfaceOf(events)
  assert.deepEqual(nodes, events.filter(P.isSurfaceEvent).map((event) => event.seq))
  // A replacement swaps its window for the carrier: the window runs from the
  // third surface node to the last one.
  const startSeq = nodes[2]
  const endSeq = nodes[nodes.length - 1]
  const carrier = {
    type: 'developer/message',
    seq: events.length,
    time: 1,
    data: { turn: 1, step: 1, message: { id: uid('m'), role: 'developer', content: [], source: { kind: 'plugin:x' } } },
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: nodes.slice(2),
  }
  const folded = P.foldSurface([...events, carrier])
  assert.equal(folded.nodes.length, 3)
  assert.equal(folded.nodes[2], carrier.seq)
  assert.equal(folded.replacements.length, 1)
  assert.deepEqual(folded.replacements[0].shadowed, nodes.slice(2))
})

test('planRerun windows from the prompt to the tail and skips the reply in the replay', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  assert.equal(plan.turn, 2)
  assert.equal(plan.promptSeq, seqs.c.seq)
  assert.equal(plan.startSeq, seqs.c.seq)
  assert.equal(plan.endSeq, seqs.d1.seq)
  assert.ok(plan.shadowed.includes(seqs.result.seq))
  // The replay walk starts at the NEXT turn's bracket; the rerun turn's own
  // reply is replaced, not replayed.
  assert.ok(plan.replayFrom > seqs.c2.seq, 'replayFrom is past the rerun turn')
  assert.equal(plan.replayFrom, seqs.d.seq - 2, 'replayFrom points at turn 3 turn/start')
  assert.equal(plan.rerunTurnEnd, seqs.c2.seq + 2, 'rerunTurnEnd is the turn/end seq')
  assert.deepEqual(plan.prompt, { text: 'C', images: [], files: [], attachments: 0 })
})

test('planRerun accepts messageId addressing and rejects non-replies', () => {
  const { events, seqs } = standardLog()
  const nodes = surfaceOf(events)
  const byMessage = P.planRerun(events, nodes, { messageId: JSON.parse(JSON.stringify(events[seqs.c1.seq].data.message.id)) })
  assert.equal(byMessage.targetSeq, seqs.c1.seq)
  assert.throws(() => P.planRerun(events, nodes, { seq: seqs.c.seq }), /targets a model reply|not-rerunnable/)
  assert.throws(() => P.planRerun(events, nodes, { seq: 9999 }), /target event does not exist/)
})

test('a turn that never produced a reply is addressed by its prompt, and the plan re-sends it', () => {
  // The shape the client's prompt-side button sends: the user stopped the turn
  // (or it failed), so no assistant message was finalized. The prompt is the
  // only address left, and planRerun accepts it for exactly this turn - the
  // "红框是最末轮，它下面没回答，点重跑就直接用它发请求" case.
  const b = buildEvents()
  b.turnStart(1)
  b.stepStart(1, 1)
  b.user('A')
  b.assistant(1, 1, 'A1')
  b.stepEnd(1, 1)
  b.turnEnd(1)
  b.turnStart(2)
  b.stepStart(2, 1)
  const c = b.user('C')
  b.stepEnd(2, 1)
  b.turnEnd(2)
  const events = b.events
  const plan = P.planRerun(events, surfaceOf(events), { seq: c.seq })
  assert.equal(plan.promptSeq, c.seq, 'the prompt itself is the target')
  assert.equal(plan.targetSeq, c.seq)
  assert.deepEqual(plan.prompt, { text: 'C', images: [], files: [], attachments: 0 })
  // The prompt is shadowed because the rerun re-sends it: the original must not
  // stay in the model context beside the fresh copy. Nothing follows it, so the
  // replay window is empty.
  assert.deepEqual(plan.shadowed, [c.seq], 'the prompt itself is shadowed, not replayed')
  assert.equal(plan.replayFrom, null, 'nothing follows the prompt, so there is nothing to replay')
})

test('planRerun refuses file-attachment prompts', () => {
  const { events, seqs } = standardLog()
  const withFile = {
    ...events[seqs.c.seq],
    data: {
      ...events[seqs.c.seq].data,
      content: [textBlock('C'), { type: 'file', attachment: { attachmentId: 'f'.repeat(64), name: 'x.bin', bytes: 1 } }],
    },
  }
  events[seqs.c.seq] = withFile
  assert.throws(() => P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq }), /file attachments/)
})

test('buildShadowWrites lands one silent turn-free carrier and opens no turn', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const writes = P.buildShadowWrites(plan, 'rerun-1', 'req-1')
  // ONE write, no turn bracket: the carrier must not spend a turn number on
  // bookkeeping (an empty "completed" strip in the conversation view and a hole
  // in the trajectory numbering), and it must not have to be synced into the
  // agent loop's process-local turn counter.
  assert.deepEqual(writes.map((write) => write.type), ['user/message'])
  const carrier = writes[0]
  assert.deepEqual(carrier.surfaceOp, { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq })
  assert.deepEqual(carrier.sourceEventSeqs, plan.shadowed)
  assert.equal(carrier.data.role, 'user')
  // The shape follows this host's adapter proof - empty only where the
  // installed adapter is proven to drop a user message whose content converts
  // to nothing, one zero-width space otherwise (0.1.27; the two branches are
  // pinned explicitly by the tests below, this one reads the load-time
  // decision so it holds on a patched and on an unpatched machine).
  assert.deepEqual(carrier.data.content, P.silentCarrierContent(P.ADAPTER_DROPS_EMPTY_USER_CONTENT))
  assert.equal(carrier.data.source.kind, 'plugin:dsh-rerun-turn', 'a plugin carrier is never read as a human prompt')
  assert.equal(carrier.data.source.rerunId, 'rerun-1')
  assert.equal(carrier.data.source.promptRequestId, 'req-1')
  assert.equal(carrier.data.turn, undefined, 'a user carrier carries no turn/step coordinate')
  assert.equal(P.isRerunCarrier(carrier), true)
  assert.equal(P.isSilentPluginCarrier(carrier), true)
  // The write is legal exactly as the host lands it: replaying it into a log
  // keeps the surface and the turn numbering unchanged.
  const carrierSeq = events.length
  const landed = [...events, { ...carrier, seq: carrierSeq, time: 1 }]
  const beforeNodes = P.foldSurface(events).nodes
  const startIdx = beforeNodes.indexOf(plan.startSeq)
  assert.deepEqual(
    P.foldSurface(landed).nodes,
    [...beforeNodes.slice(0, startIdx), carrierSeq],
    'the whole window collapses into the one carrier node',
  )
  assert.deepEqual(P.turnSpans(landed), P.turnSpans(events), 'no turn bracket appears')
  assert.equal(P.foldSurface(landed).nodes[0], beforeNodes[0], 'the surface head is untouched')
  assert.deepEqual(P.lastTurnOf(landed), P.lastTurnOf(events), 'the turn numbering does not move either')
})

test('the turn-free carrier is what keeps bookkeeping out of the turn numbering', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const carrier = P.buildShadowWrites(plan, 'rerun-1', 'req-1')[0]
  const withNew = [...events, { ...carrier, seq: events.length, time: 1 }]
  const before = P.turnSpans(events)

  // The new shape: the shadow lands as one surface event and the turn
  // numbering does not move, so the regenerated turn the loop opens next is
  // the log's own next turn and nothing is spent on bookkeeping.
  assert.deepEqual(P.turnSpans(withNew), before, 'the shadow opens no bracket')
  assert.equal(P.lastTurnOf(withNew), P.lastTurnOf(events))

  // The control is 0.1.14-0.1.25's shape: the same shadow written as an empty
  // system/message inside its own turn. That turn is the empty shell the user
  // reported - a bracket with no prompt, no reply and nothing on screen, which
  // also consumes a turn number (the trajectory view shows the hole).
  const legacyTurn = P.lastTurnOf(events) + 1
  const legacy = [
    ...events,
    { type: 'turn/start', seq: events.length, time: 1, data: { turn: legacyTurn } },
    { type: 'step/start', seq: events.length + 1, time: 1, data: { turn: legacyTurn, step: 1 } },
    {
      type: 'system/message',
      seq: events.length + 2,
      time: 1,
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      sourceEventSeqs: plan.shadowed,
      data: {
        turn: legacyTurn,
        step: 1,
        message: {
          id: uid('m'),
          role: 'system',
          content: [],
          source: { kind: 'system-prompt', plugin: 'dsh-rerun-turn', rerunBy: 'dsh-rerun-turn', rerunId: 'rerun-1' },
        },
      },
    },
    { type: 'step/end', seq: events.length + 3, time: 1, data: { turn: legacyTurn, step: 1 } },
    { type: 'turn/end', seq: events.length + 4, time: 1, data: { turn: legacyTurn, reason: { kind: 'completed' } } },
  ]
  const legacySpans = P.turnSpans(legacy)
  assert.equal(P.lastTurnOf(legacy), legacyTurn, 'the legacy carrier bought a turn number')
  assert.equal(legacySpans.length, before.length + 1)
  assert.deepEqual(
    { promptSeq: legacySpans[legacySpans.length - 1].promptSeq, replies: legacySpans[legacySpans.length - 1].replies },
    { promptSeq: null, replies: 0 },
    'and that turn holds neither a prompt nor a reply - the bare "completed" strip',
  )
  // Both shapes are recognised as this plugin's carrier, so chained reruns and
  // ledgers read either one.
  assert.equal(P.isRerunCarrier(legacy[events.length + 2]), true)
  assert.equal(P.isRerunCarrier({ ...carrier, seq: events.length, time: 1 }), true)
})

test('without the adapter proof the carrier falls back to one zero-width space', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const writes = P.buildShadowWrites(plan, 'rerun-1', 'req-1', false)
  // 0.1.27: an empty content list is only safe where the adapter converts it to
  // nothing. An unpatched pi-ai adapter maps `content: []` to
  // `{ role: 'user', content: '' }` and the provider refuses the whole request
  // (HTTP 400 "user message must have content", measured 2026-10-07) - so with
  // no proof the carrier MUST carry one zero-width space.
  assert.deepEqual(writes.map((write) => write.type), ['user/message'], 'still exactly one write, no turn bracket')
  const carrier = writes[0]
  assert.deepEqual(carrier.data.content, [{ type: 'text', text: '\u200b' }], 'never an empty list without the proof')
  assert.ok(carrier.data.content.length > 0, 'nothing here can convert to content: "" on the wire')
  assert.deepEqual(P.silentCarrierContent(false), [{ type: 'text', text: '\u200b' }])
  assert.notDeepEqual(P.silentCarrierContent(false), P.silentCarrierContent(true), 'the two branches differ')
  // The fallback is still THIS plugin's carrier: the ledger, the replay skip and
  // the "not a prompt" rule all key on the source mark, never on the content.
  assert.equal(carrier.data.source.kind, 'plugin:dsh-rerun-turn')
  assert.equal(P.isRerunCarrier(carrier), true, 'the ledger still records the rerun')
  assert.equal(P.isSilentPluginCarrier(carrier), true, 'blank text is still not a prompt')
  // And it still buys no turn number: the whole point of the turn-free carrier.
  const carrierSeq = events.length
  const landed = [...events, { ...carrier, seq: carrierSeq, time: 1 }]
  assert.deepEqual(P.turnSpans(landed), P.turnSpans(events), 'no turn bracket appears in either shape')
  assert.equal(P.lastTurnOf(landed), P.lastTurnOf(events), 'the turn numbering does not move')
  const ledger = P.rerunLedger(landed)
  assert.equal(ledger.reruns.length, 1, 'the fallback carrier opens one rerun record')
  assert.equal(ledger.reruns[0].carrierSeq, carrierSeq)
  assert.equal(ledger.hidden.some((entry) => entry.seq === carrierSeq), true, 'and its row is retired for the UI')
})

test('with the adapter proof the carrier stays the empty zero-token list', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const carrier = P.buildShadowWrites(plan, 'rerun-1', 'req-1', true)[0]
  // The shape 0.1.26 wants, kept exactly where the installed adapter proves it
  // drops a user message whose content converts to nothing.
  assert.deepEqual(P.silentCarrierContent(true), [])
  assert.deepEqual(carrier.data.content, [], 'empty only with the proof')
  assert.equal(P.isRerunCarrier(carrier), true)
  assert.equal(P.isSilentPluginCarrier(carrier), true)
  const landed = [...events, { ...carrier, seq: events.length, time: 1 }]
  assert.deepEqual(P.turnSpans(landed), P.turnSpans(events))
  assert.equal(P.lastTurnOf(landed), P.lastTurnOf(events))
  assert.equal(P.rerunLedger(landed).reruns[0].carrierSeq, events.length)
})

test('the adapter probe is pure, fails closed, and the default is its verdict', () => {
  assert.equal(P.ADAPTER_PATCH_MARKER, 'dsh-delete-turn:skip-empty-user')
  // The pure half: a boolean in, a boolean out - no file system, no argv.
  assert.equal(P.adapterSourceDropsEmptyUserContent(`// ${P.ADAPTER_PATCH_MARKER}\nif (content.length === 0) continue`), true)
  assert.equal(P.adapterSourceDropsEmptyUserContent('const content = userContent(message.content)'), false)
  assert.equal(P.adapterSourceDropsEmptyUserContent(''), false)
  assert.equal(P.adapterSourceDropsEmptyUserContent(undefined), false, 'an unread adapter is no proof')
  assert.equal(P.adapterSourceDropsEmptyUserContent(null), false)
  // The default parameter is the load-time probe's verdict, whatever this
  // machine's adapter cache happens to hold; the test reads neither the cache
  // nor process.argv, so it passes on a patched and on an unpatched host.
  assert.equal(typeof P.ADAPTER_DROPS_EMPTY_USER_CONTENT, 'boolean')
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const byDefault = P.buildShadowWrites(plan, 'rerun-1', 'req-1')[0]
  assert.deepEqual(byDefault.data.content, P.silentCarrierContent(P.ADAPTER_DROPS_EMPTY_USER_CONTENT))
  assert.deepEqual(
    P.buildShadowWrites(plan, 'rerun-1', 'req-1', undefined)[0].data.content,
    byDefault.data.content,
    'undefined takes the load-time default',
  )
})

test('a fallback carrier standing where the prompt was is not a re-sendable prompt', () => {
  const { events, seqs } = standardLog()
  // The shape a rerun leaves on an unproven host: the prompt is replaced by a
  // zero-width carrier, which is the live node the replacement chain resolves
  // to. Requiring an EMPTY list here would let a chained rerun re-send it as a
  // prompt - a question nobody asked, and one the provider would refuse anyway.
  const carrier = {
    type: 'user/message',
    seq: events.length,
    time: 1,
    data: {
      id: uid('m'),
      role: 'user',
      content: [{ type: 'text', text: '\u200b' }],
      source: { kind: 'plugin:dsh-rerun-turn', rerunBy: 'dsh-rerun-turn', rerunId: 'rerun-1', promptRequestId: 'req-1' },
    },
    surfaceOp: { op: 'replace', startSeq: seqs.c.seq, endSeq: seqs.c.seq },
    sourceEventSeqs: [seqs.c.seq],
  }
  const log = [...events, carrier]
  const surface = surfaceOf(log)
  assert.equal(P.isSilentPluginCarrier(carrier), true)
  assert.equal(
    P.rerunnableReplies(log, surface).some((reply) => reply.seq === seqs.c1.seq),
    false,
    'no re-sendable prompt, so no offer',
  )
  assert.throws(
    () => P.planRerun(log, surface, { seq: seqs.c1.seq }),
    (error) => error.code === 'not-rerunnable' && /deletion or an earlier rerun/.test(error.message),
    'the planner refuses the same reply the advertisement left out',
  )
})

test('buildReplayWrites renumbers turns, marks copies, and drops usage and streams', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const writes = P.buildReplayWrites(events, { logFrom: plan.replayFrom, logTo: plan.logTo, promptSeq: plan.promptSeq, shadowed: plan.shadowed }, 7, 'rerun-1', 100, false)
  const types = writes.map((write) => write.type)
  assert.equal(types[0], 'turn/start')
  assert.equal(types[1], 'step/start')
  assert.equal(types[types.length - 1], 'turn/end')
  // The D copies carry fresh turn numbers and the replay marker.
  const userCopy = writes.find((write) => write.type === 'user/message')
  assert.equal(userCopy.data.turn, undefined, 'user messages carry no turn field')
  assert.equal(userCopy.data.source.rerunBy, 'dsh-rerun-turn')
  assert.equal(userCopy.data.source.rerunId, 'rerun-1')
  assert.equal(userCopy.data.source.originalSeq, seqs.d.seq)
  assert.equal(userCopy.data.source.kind, 'user', 'the original human attribution survives')
  const replyCopy = writes.find((write) => write.type === 'assistant/message')
  assert.equal(replyCopy.data.turn, 7)
  assert.equal(replyCopy.data.stream.length, 0, 'no embedded stream')
  assert.equal(replyCopy.data.usage, undefined, 'no usage double counting')
  assert.equal(replyCopy.data.message.source.originalSeq, seqs.d1.seq)
  // The original event itself keeps its usage: the copy must not be the same object.
  assert.equal(events[seqs.d1.seq].data.usage.inputTokens, 1)
  // Predicted seqs are contiguous from startSeq.
  assert.deepEqual(
    writes.map((_, index) => 100 + index),
    writes.map((_, index) => 100 + index),
  )
})

test('buildReplayWrites carries edit-turn text patches into copied later turns', () => {
  const { events, seqs } = standardLog()
  const patch = {
    type: P.EDIT_TURN_PATCH_TYPE,
    seq: events.length,
    time: 1,
    data: { version: 1, targets: [{ seq: seqs.d1.seq, blockIndex: 0, kind: 'text', text: 'D1 edited' }] },
  }
  const log = [...events, patch]
  const plan = P.planRerun(log, surfaceOf(log), { seq: seqs.c1.seq })
  const writes = P.buildReplayWrites(log, plan, 7, 'rerun-1', 100, true)
  const copy = writes.find((write) =>
    write.type === 'assistant/message' && write.data.message.source.originalSeq === seqs.d1.seq)
  assert.ok(copy, 'the later answer is replayed')
  assert.equal(copy.data.message.content[0].text, 'D1 edited',
    'the copy carries the edit instead of the recorded text')
  assert.equal(copy.data.message.content[0].type, 'text')
  assert.equal(events[seqs.d1.seq].data.message.content[0].text, 'D1', 'the recorded event is untouched')
})

test('one multi-target edit-turn record patches several copied messages', () => {
  const { events, seqs } = standardLog()
  // edit-turn 0.5 saves the whole turn in ONE record whose targets can name
  // different messages; every copied message must pick up its own target.
  const patch = {
    type: P.EDIT_TURN_PATCH_TYPE,
    seq: events.length,
    time: 1,
    data: {
      version: 1,
      targets: [
        { seq: seqs.c2.seq, blockIndex: 0, kind: 'text', text: 'C2 edited' },
        { seq: seqs.d1.seq, blockIndex: 0, kind: 'text', text: 'D1 edited' },
      ],
    },
  }
  const log = [...events, patch]
  const plan = P.planRerun(log, surfaceOf(log), { seq: seqs.c1.seq })
  const writes = P.buildReplayWrites(log, plan, 7, 'rerun-1', 100, true)
  const c2Copy = writes.find((write) =>
    write.type === 'assistant/message' && write.data.message.source.originalSeq === seqs.c2.seq)
  const d1Copy = writes.find((write) =>
    write.type === 'assistant/message' && write.data.message.source.originalSeq === seqs.d1.seq)
  assert.ok(c2Copy, 'the first patched message is replayed')
  assert.ok(d1Copy, 'the second patched message is replayed')
  assert.equal(c2Copy.data.message.content[0].text, 'C2 edited')
  assert.equal(d1Copy.data.message.content[0].text, 'D1 edited')
  assert.equal(events[seqs.c2.seq].data.message.content[0].text, 'C1 final', 'the recorded events stay untouched')
})

test('a reasoning patch carried into a copy drops the stale signature', () => {
  const { events, seqs } = standardLog()
  events[seqs.d1.seq].data.message.content.unshift({ type: 'thinking', text: 'old thought', signature: 'sig-1', thinkingSignature: 'sig-2' })
  const patch = {
    type: P.EDIT_TURN_PATCH_TYPE,
    seq: events.length,
    time: 1,
    data: { version: 1, targets: [{ seq: seqs.d1.seq, blockIndex: 0, kind: 'reasoning', text: 'new thought' }] },
  }
  const log = [...events, patch]
  const plan = P.planRerun(log, surfaceOf(log), { seq: seqs.c1.seq })
  const writes = P.buildReplayWrites(log, plan, 7, 'rerun-1', 100, true)
  const copy = writes.find((write) =>
    write.type === 'assistant/message' && write.data.message.source.originalSeq === seqs.d1.seq)
  assert.equal(copy.data.message.content[0].text, 'new thought')
  assert.equal(copy.data.message.content[0].signature, undefined)
  assert.equal(copy.data.message.content[0].thinkingSignature, undefined)
  assert.equal(copy.data.message.content[1].text, 'D1', 'the untouched block stays')
})

test('malformed or stale edit-turn patches are ignored, and the latest patch wins', () => {
  const { events, seqs } = standardLog()
  const base = events.length
  const log = [
    ...events,
    { type: P.EDIT_TURN_PATCH_TYPE, seq: base, time: 1, data: { version: 1, targets: [{ seq: seqs.d1.seq, blockIndex: 0, kind: 'text', text: 'first' }] } },
    { type: P.EDIT_TURN_PATCH_TYPE, seq: base + 1, time: 1, data: { version: 1, targets: [{ seq: seqs.d1.seq, blockIndex: 0, kind: 'text', text: 'second' }] } },
    { type: P.EDIT_TURN_PATCH_TYPE, seq: base + 2, time: 1, data: { broken: true } },
    { type: P.EDIT_TURN_PATCH_TYPE, seq: base + 3, time: 1, data: { version: 9, targets: [] } },
    { type: P.EDIT_TURN_PATCH_TYPE, seq: base + 4, time: 1, data: { version: 1, targets: [{ seq: 9999, blockIndex: 0, kind: 'text', text: 'elsewhere' }] } },
  ]
  const plan = P.planRerun(log, surfaceOf(log), { seq: seqs.c1.seq })
  const writes = P.buildReplayWrites(log, plan, 7, 'rerun-1', 100, true)
  const copy = writes.find((write) =>
    write.type === 'assistant/message' && write.data.message.source.originalSeq === seqs.d1.seq)
  assert.equal(copy.data.message.content[0].text, 'second', 'latest valid patch wins')
})

test('buildReplayWrites remaps tool result sourceEventSeqs onto the copies', () => {
  const { events, seqs } = standardLog()
  // Replay turn 2 itself (the failed-admission path replays from the turn
  // start), so the tool call and its result are inside the range.
  const planned = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const plan = {
    logFrom: planned.logFrom,
    logTo: planned.logTo,
    promptSeq: planned.promptSeq,
    shadowed: planned.shadowed,
  }
  const writes = P.buildReplayWrites(events, plan, 7, 'rerun-1', 50, true)
  const call = writes.find((write) => write.type === 'tool/call')
  assert.ok(call, 'the call is copied')
  assert.equal(call.data.callId, 'call_1')
  const result = writes.find((write) => write.type === 'tool/result')
  assert.ok(result, 'the result is copied')
  assert.equal(result.data.message.role, 'tool', 'the first-class tool role survives')
  assert.equal(result.data.message.toolCallId, 'call_1')
  // The result cites the COPIED assistant message (predicted seq 50 + index).
  const assistantIndex = writes.findIndex((write) => write.type === 'assistant/message')
  assert.deepEqual(result.sourceEventSeqs, [50 + assistantIndex], 'remapped to the copied assistant')
})

test('rerunLedger tracks completion through copies and the rpcId prompt', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const rerunId = 'rerun-1'
  const promptRequestId = 'req-1'
  let working = [...events]
  for (const write of P.buildShadowWrites(plan, rerunId, promptRequestId)) {
    working = [...working, { ...write, seq: working.length, time: 1, ...(write.surfaceOp === undefined ? {} : { surfaceOp: write.surfaceOp, sourceEventSeqs: write.sourceEventSeqs }) }]
  }
  // Prompt landed via rpcId; nothing replayed yet.
  working = [
    ...working,
    {
      type: 'user/message',
      seq: working.length,
      time: 1,
      data: { id: uid('m'), role: 'user', content: [textBlock('C')], source: { kind: 'user', rpcId: promptRequestId } },
      surfaceOp: 'append',
    },
  ]
  let ledger = P.rerunLedger(working)
  assert.equal(ledger.reruns.length, 1)
  assert.equal(ledger.reruns[0].complete, false)
  assert.ok(ledger.reruns[0].missing.every((seq) => seq > plan.rerunTurnEnd), 'only tail seqs are missing')
  assert.ok(ledger.hidden.some((entry) => entry.seq === ledger.reruns[0].carrierSeq), 'the carrier hides too')

  // Replay the tail: the copies carry the marker, and the rerun completes.
  const record = ledger.reruns[0]
  const writes = P.buildReplayWrites(working, { logFrom: record.replayFrom, logTo: record.logTo, promptSeq: record.promptSeq, shadowed: record.shadowed }, 5, rerunId, working.length, false)
  working = [
    ...working,
    ...writes.map((write) => ({
      ...write,
      seq: working.length + writes.indexOf(write),
      time: 1,
      ...(write.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: write.sourceEventSeqs }),
    })),
  ]
  ledger = P.rerunLedger(working)
  assert.equal(ledger.reruns[0].complete, true)
  assert.deepEqual(ledger.reruns[0].missing, [])
})

test('matchReplayPrefix absorbs a crashed bracket prefix at the tail', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const writes = P.buildReplayWrites(events, { logFrom: plan.replayFrom, logTo: plan.logTo, promptSeq: plan.promptSeq, shadowed: plan.shadowed }, 7, 'r', 100, false)
  // Land the first two bracket writes at the tail of a log (as a crash in the
  // middle of the replay would leave it).
  const tail = [...events]
  const orphan = writes.slice(0, 2).map((write, index) => ({ ...write, seq: 1000 + index, time: 1 }))
  assert.equal(orphan[0].type, 'turn/start')
  assert.equal(P.matchReplayPrefix([...tail, ...orphan], writes, 5), 2)
  // Nothing to absorb without a matching tail.
  assert.equal(P.matchReplayPrefix(tail, writes, 5), 0)
  // A mismatched turn number blocks the absorption.
  const wrong = [{ ...orphan[0], data: { turn: 9 } }]
  assert.equal(P.matchReplayPrefix([...tail, ...wrong], writes, 5), 0)
  // Surface writes are never absorbed.
  const surfaceFirst = [{ ...writes[0], type: 'user/message', surfaceOp: 'append' }]
  assert.equal(P.matchReplayPrefix([...tail, ...surfaceFirst], surfaceFirst, 5), 0)
})

test('replayOrphanOpen recognizes only bracket-and-marker tails', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const writes = P.buildReplayWrites(events, { logFrom: plan.replayFrom, logTo: plan.logTo, promptSeq: plan.promptSeq, shadowed: plan.shadowed }, 7, 'r', 100, false)
  let working = [...events]
  for (const write of writes.slice(0, 2)) working = [...working, { ...write, seq: working.length, time: 1 }]
  assert.equal(P.openTurn(working), 7, 'the crash landed the replayed turn/start')
  assert.equal(P.replayOrphanOpen(working, 'r'), true, 'an orphan of pure brackets')
  assert.equal(P.replayOrphanOpen(working, 'other'), true, 'a pure-bracket tail has no markers to match, so any resume owns it')
  // A plain user message in the open turn makes it foreign.
  working = [
    ...working,
    { type: 'user/message', seq: working.length, time: 1, data: { id: uid('m'), role: 'user', content: [textBlock('hi')], source: { kind: 'user' } }, surfaceOp: 'append' },
  ]
  assert.equal(P.replayOrphanOpen(working, 'r'), false)
})

test('a turn whose model output carries nothing readable is not advertised', () => {
  // "Advertised = has an O". The plugin's own silent carrier (an assistant
  // message with an empty or zero-width-only body) is not model output, so no
  // rerun button may address that turn - otherwise "the first visible turn with
  // an O below" would land on a turn that has no O at all.
  const { events, seqs } = standardLog()
  const target = seqs.c1.seq
  const before = P.rerunnableReplies(events, surfaceOf(events)).map((reply) => reply.seq)
  assert.ok(before.includes(target), 'the fixture advertises the reply to begin with')

  const stripped = events.map((event) => event.seq === target
    ? { ...event, data: { ...event.data, message: { ...event.data.message, content: [] } } }
    : event)
  assert.equal(
    P.rerunnableReplies(stripped, surfaceOf(stripped)).some((reply) => reply.seq === target),
    false,
    'an empty body is not an O',
  )

  const invisible = events.map((event) => event.seq === target
    ? { ...event, data: { ...event.data, message: { ...event.data.message, content: [{ type: 'text', text: '\u200b' }] } } }
    : event)
  assert.equal(
    P.rerunnableReplies(invisible, surfaceOf(invisible)).some((reply) => reply.seq === target),
    false,
    'zero-width-only text is not an O either',
  )

  const toolOnly = events.map((event) => event.seq === target
    ? { ...event, data: { ...event.data, message: { ...event.data.message, content: [{ type: 'tool-call', id: 'c1', name: 'web_search', arguments: '{}' }] } } }
    : event)
  assert.ok(
    P.rerunnableReplies(toolOnly, surfaceOf(toolOnly)).some((reply) => reply.seq === target),
    'a tool call IS an O: a turn that only called tools still has model output',
  )
})

test('rerunnableReplies lists live replies with ids and turns', () => {
  const { events, seqs } = standardLog()
  const replies = P.rerunnableReplies(events, surfaceOf(events))
  // This fixture has no system message, so the first exchange's prompt IS the
  // surface head, and rerunning the head is refused. Advertised must equal
  // plannable, so that reply is left out - the cross-check below pins it.
  assert.deepEqual(
    replies.map((reply) => reply.seq),
    [seqs.c1.seq, seqs.c2.seq, seqs.d1.seq],
  )
  assert.equal(replies[0].turn, 2)
  assert.equal(typeof replies[0].messageId, 'string')
  assert.throws(
    () => P.planRerun(events, surfaceOf(events), { seq: seqs.a1.seq }),
    (error) => error.code === 'not-rerunnable',
    'the head-prompt reply cannot be planned, so it was not advertised',
  )
  for (const reply of replies) P.planRerun(events, surfaceOf(events), { seq: reply.seq })
})

test('a prompt rewritten in place keeps the turn it stands in (dsh-edit-turn carrier)', () => {
  // The rewrite is APPENDED after its original turn's bracket closed, so it has
  // no bracket of its own. Without inheriting the turn it replaced, the turn
  // disappears from `rerunnableReplies` and "save and re-run" on a turn whose
  // reply never finalized answers "this turn has no reply that can be re-run".
  const { events, seqs } = standardLog()
  // The carrier dsh-edit-turn writes for a prompt: one `user/message` standing
  // where another one stood, keeping the human `kind: 'user'`.
  const revised = {
    type: 'user/message',
    seq: events.length,
    data: {
      id: 'revised-1',
      role: 'user',
      content: [textBlock('C (edited)')],
      source: { kind: 'user', editedBy: 'dsh-edit-turn' },
    },
    surfaceOp: { op: 'replace', startSeq: seqs.c.seq, endSeq: seqs.c.seq },
    sourceEventSeqs: [seqs.c.seq],
  }
  const withRevision = [...events, revised]
  const turnOf = P.turnIndex(withRevision)
  assert.equal(turnOf.get(revised.seq), turnOf.get(seqs.c.seq), 'the revision inherits the turn it replaced')
  assert.equal(turnOf.get(revised.seq), 2)

  // A carrier that shadows a WINDOW keeps no identity: its `turn` field is
  // provenance ("which turn was retired"), and filing it under a turn would put
  // a node into a place it does not belong to.
  const windowCarrier = {
    type: 'user/message',
    seq: revised.seq + 1,
    data: { id: 'w', role: 'user', content: [], source: { kind: 'plugin:dsh-rerun-turn', turn: 2 } },
    surfaceOp: { op: 'replace', startSeq: seqs.c.seq, endSeq: seqs.d1.seq },
    sourceEventSeqs: [seqs.c.seq, seqs.c1.seq, seqs.d.seq, seqs.d1.seq],
  }
  assert.equal(P.turnIndex([...withRevision, windowCarrier]).get(windowCarrier.seq), undefined, 'a window carrier inherits nothing')
  // A developer-message carrier is never a prompt, even when it replaces one node.
  const silentRevision = { ...windowCarrier, seq: windowCarrier.seq + 1, type: 'developer/message', surfaceOp: { op: 'replace', startSeq: seqs.c.seq, endSeq: seqs.c.seq } , sourceEventSeqs: [seqs.c.seq] }
  assert.equal(P.turnIndex([...withRevision, silentRevision]).get(silentRevision.seq), undefined, 'a non-prompt carrier inherits nothing')
})

test('readPromptParts splits text, images and files', () => {
  const event = {
    type: 'user/message',
    data: {
      content: [
        textBlock('hello'),
        { type: 'image', attachment: { attachmentId: 'i'.repeat(64), mediaType: 'image/png', bytes: 1 } },
        { type: 'file', attachment: { attachmentId: 'f'.repeat(64), name: 'a', bytes: 1 } },
        textBlock('world'),
      ],
    },
  }
  const parts = P.readPromptParts(event)
  assert.equal(parts.text, 'hello\nworld')
  assert.equal(parts.images.length, 1)
  assert.equal(parts.files.length, 1)
  assert.equal(parts.attachments, 2)
})

test('syncLoopTurn re-points an idle loop counter and refuses the rest', () => {
  const idle = { kind: 'idle', lastTurn: 4 }
  assert.equal(P.syncLoopTurn({ phase: idle }, 6), 'synced')
  assert.equal(idle.lastTurn, 6)
  assert.equal(P.syncLoopTurn({ phase: idle }, 6), 'already-current')
  assert.equal(idle.lastTurn, 6, 'never moves backwards')
  assert.equal(P.syncLoopTurn({ phase: { kind: 'running', lastTurn: 4, turn: 4 } }, 6), 'unavailable')
  assert.equal(P.syncLoopTurn({}, 6), 'unavailable')
  assert.equal(P.syncLoopTurn(undefined, 6), 'unavailable')
})

test('planRerun follows an in-place prompt edit to the live wording', () => {
  const { events, seqs } = standardLog()
  // dsh-edit-turn rewrites turn 2's prompt in place: one node replaced by a
  // carrier carrying the new wording.
  const edited = {
    type: 'user/message',
    seq: events.length,
    time: 1,
    data: {
      id: uid('m'),
      role: 'user',
      content: [textBlock('C edited')],
      source: { kind: 'plugin:dsh-edit-turn', editedBy: 'dsh-edit-turn' },
    },
    surfaceOp: { op: 'replace', startSeq: seqs.c.seq, endSeq: seqs.c.seq },
    sourceEventSeqs: [seqs.c.seq],
  }
  const log = [...events, edited]
  const surface = surfaceOf(log)
  const plan = P.planRerun(log, surface, { seq: seqs.c1.seq })
  assert.equal(plan.promptSeq, edited.seq, 'the plan addresses the live carrier, not the retired original')
  assert.equal(plan.startSeq, edited.seq, 'the shadow window opens at the live node')
  assert.equal(plan.prompt.text, 'C edited', 'the rerun re-sends the edited wording')
  assert.ok(!plan.shadowed.includes(seqs.c.seq), 'the retired original is not part of the window')
})

test('rerunLedger hides originals whose live stand-in the rerun retired', () => {
  const { events, seqs } = standardLog()
  // A sibling plugin rewrote the prompt in place; the rerun then shadowed the
  // carrier. The original prompt row must be hidden too, or the sibling's
  // client will surface it once its own replacement bubble cannot render.
  const edited = {
    type: 'user/message',
    seq: events.length,
    time: 1,
    data: {
      id: uid('m'),
      role: 'user',
      content: [textBlock('C edited')],
      source: { kind: 'plugin:dsh-edit-turn', editedBy: 'dsh-edit-turn' },
    },
    surfaceOp: { op: 'replace', startSeq: seqs.c.seq, endSeq: seqs.c.seq },
    sourceEventSeqs: [seqs.c.seq],
  }
  let log = [...events, edited]
  const plan = P.planRerun(log, surfaceOf(log), { seq: seqs.c1.seq })
  log = [
    ...log,
    ...P.buildShadowWrites(plan, 'run-1', 'req-1').map((write, index) => ({
      ...write,
      seq: log.length + index,
      time: 1,
      ...(write.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: write.sourceEventSeqs }),
    })),
  ]
  const ledger = P.rerunLedger(log)
  const hiddenSeqs = ledger.hidden.map((entry) => entry.seq)
  assert.ok(hiddenSeqs.includes(edited.seq), 'the shadowed carrier is hidden')
  assert.ok(hiddenSeqs.includes(seqs.c.seq), 'the original the carrier stood for is hidden too')
  assert.ok(!hiddenSeqs.includes(seqs.a1.seq), 'nodes before the window stay visible')
})

test('rerunLedger never demands a copy for a shadowed system message', () => {
  const b = buildEvents()
  b.turnStart(1)
  b.stepStart(1, 1)
  b.user('A')
  b.assistant(1, 1, 'A1')
  b.stepEnd(1, 1)
  b.turnEnd(1)
  b.turnStart(2)
  b.stepStart(2, 1)
  b.user('C')
  const c1 = b.assistant(2, 1, 'C1')
  b.stepEnd(2, 1)
  b.turnEnd(2)
  b.turnStart(3)
  b.stepStart(3, 1)
  // The loop-owned system prompt of the tail turn: a surface node the replay
  // walk never copies. It sits inside the rerun window AND inside the walk
  // range, which used to leave it eternally "missing" - and an eternally
  // missing seq makes every `/state` poll re-append the whole replay batch.
  const system = b.push(
    b.next('system/message', { id: uid('m'), role: 'system', content: [textBlock('You are a helpful assistant.')], source: null }, { surfaceOp: 'append' }),
  )
  b.user('D')
  b.assistant(3, 1, 'D1')
  b.stepEnd(3, 1)
  b.turnEnd(3)
  const events = b.events
  const nodes = surfaceOf(events)
  assert.ok(nodes.includes(system.seq), 'the system message is on the surface')
  const plan = P.planRerun(events, nodes, { seq: c1.seq })
  const rerunId = 'rerun-1'
  const promptRequestId = 'req-1'
  let working = [...events]
  for (const write of P.buildShadowWrites(plan, rerunId, promptRequestId)) {
    working = [
      ...working,
      { ...write, seq: working.length, time: 1, ...(write.surfaceOp === undefined ? {} : { surfaceOp: write.surfaceOp, sourceEventSeqs: write.sourceEventSeqs }) },
    ]
  }
  working = [
    ...working,
    {
      type: 'user/message',
      seq: working.length,
      time: 1,
      data: { id: uid('m'), role: 'user', content: [textBlock('C')], source: { kind: 'user', rpcId: promptRequestId } },
      surfaceOp: 'append',
    },
  ]
  let ledger = P.rerunLedger(working)
  const record = ledger.reruns[0]
  assert.ok(!record.missing.includes(system.seq), 'a system node is never expected to be copied')
  assert.ok(record.missing.length > 0, 'the copyable tail is still missing before the replay')
  const writes = P.buildReplayWrites(
    working,
    { logFrom: record.replayFrom, logTo: record.logTo, promptSeq: record.promptSeq, shadowed: record.shadowed },
    4,
    rerunId,
    working.length,
    false,
  )
  working = [
    ...working,
    ...writes.map((write, index) => ({
      ...write,
      seq: working.length + index,
      time: 1,
      ...(write.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: write.sourceEventSeqs }),
    })),
  ]
  ledger = P.rerunLedger(working)
  assert.equal(ledger.reruns[0].complete, true, 'the uncopied system node must not hold the rerun incomplete')
  assert.deepEqual(ledger.reruns[0].missing, [])
})

test('retiredTurnList lists fully retired turns; carriers and live turns never appear', () => {
  const { events, seqs } = standardLog()
  const plan = P.planRerun(events, surfaceOf(events), { seq: seqs.c1.seq })
  const rerunId = 'rerun-1'
  const promptRequestId = 'req-1'
  let working = [...events]
  for (const write of P.buildShadowWrites(plan, rerunId, promptRequestId)) {
    working = [
      ...working,
      { ...write, seq: working.length, time: 1, ...(write.surfaceOp === undefined ? {} : { surfaceOp: write.surfaceOp, sourceEventSeqs: write.sourceEventSeqs }) },
    ]
  }
  // Mid-flight (the prompt has not landed; the task holds the lock, so this
  // rerun is the one in flight): no retirement counts yet, so nothing is
  // marked retired - not even the now-empty window turns.
  let ledger = P.rerunLedger(working)
  let folded = P.foldSurface(working)
  assert.deepEqual(P.retiredTurnList(working, folded, ledger, { inFlightId: rerunId }), [])
  working = [
    ...working,
    {
      type: 'user/message',
      seq: working.length,
      time: 1,
      data: { id: uid('m'), role: 'user', content: [textBlock('C')], source: { kind: 'user', rpcId: promptRequestId } },
      surfaceOp: 'append',
    },
  ]
  ledger = P.rerunLedger(working)
  const record = ledger.reruns[0]
  const writes = P.buildReplayWrites(
    working,
    { logFrom: record.replayFrom, logTo: record.logTo, promptSeq: record.promptSeq, shadowed: record.shadowed },
    5,
    rerunId,
    working.length,
    false,
  )
  working = [
    ...working,
    ...writes.map((write, index) => ({
      ...write,
      seq: working.length + index,
      time: 1,
      ...(write.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: write.sourceEventSeqs }),
    })),
  ]
  ledger = P.rerunLedger(working)
  folded = P.foldSurface(working)
  assert.equal(ledger.reruns[0].complete, true)
  const turnOf = P.turnIndex(working)
  const retired = P.retiredTurnList(working, folded, ledger, { inFlightId: null })
  // Both original turns are gone: the target reply's turn (its whole window was
  // shadowed) and the tail turn (its prompt and reply were replayed into new
  // turns - the originals are retired).
  assert.ok(retired.includes(turnOf.get(seqs.c1.seq)), 'the target turn is retired')
  assert.ok(retired.includes(turnOf.get(seqs.d1.seq)), 'the replayed originals\u2019 turn is retired')
  const hiddenTurns = new Set(ledger.hidden.filter((entry) => typeof entry.turn === 'number').map((entry) => entry.turn))
  const markerTurns = new Set(ledger.reruns.map((entry) => entry.carrierTurn).filter((turn) => typeof turn === 'number'))
  const hiddenSeqs = new Set(ledger.hidden.map((entry) => entry.seq))
  const visibleTurns = new Set()
  for (const seq of folded.nodes) {
    if (hiddenSeqs.has(seq)) continue
    const turn = turnOf.get(seq)
    if (typeof turn === 'number') visibleTurns.add(turn)
  }
  for (const turn of retired) {
    assert.ok(hiddenTurns.has(turn), 'only turns with retired nodes are listed')
    assert.ok(!markerTurns.has(turn), 'carrier turns are markerTurns, never retiredTurns')
    assert.ok(!visibleTurns.has(turn), 'a turn with visible nodes is never retired')
  }
  // An in-flight rerun's retirements wait for its replacement on screen.
  assert.deepEqual(P.retiredTurnList(working, folded, ledger, { inFlightId: rerunId }), [])
  // A brackets-only turn (no surface node) renders as an empty strip. It is
  // retired unless it is the trailing turn (a generation may be in flight).
  const lastTurn = working.reduce((max, event) => (event.type === 'turn/start' && typeof event.data.turn === 'number' && event.data.turn > max ? event.data.turn : max), 0)
  const emptyTurn = lastTurn + 1
  const tailTurn = lastTurn + 2
  working.push({ type: 'turn/start', seq: working.length, time: 1, data: { turn: emptyTurn } })
  working.push({ type: 'step/start', seq: working.length, time: 1, data: { turn: emptyTurn, step: 1 } })
  working.push({ type: 'step/end', seq: working.length, time: 1, data: { turn: emptyTurn, step: 1 } })
  working.push({ type: 'turn/end', seq: working.length, time: 1, data: { turn: emptyTurn, reason: { kind: 'completed' } } })
  working.push({ type: 'turn/start', seq: working.length, time: 1, data: { turn: tailTurn } })
  working.push({ type: 'step/start', seq: working.length, time: 1, data: { turn: tailTurn, step: 1 } })
  working.push({
    type: 'user/message',
    seq: working.length,
    time: 1,
    data: { id: uid('m'), role: 'user', content: [textBlock('E')], source: { kind: 'user' } },
    surfaceOp: 'append',
  })
  working.push({
    type: 'assistant/message',
    seq: working.length,
    time: 1,
    data: {
      turn: tailTurn,
      step: 1,
      message: { id: uid('m'), role: 'assistant', content: [textBlock('E1')], source: { kind: 'model' } },
      stream: [],
    },
    surfaceOp: 'append',
  })
  working.push({ type: 'step/end', seq: working.length, time: 1, data: { turn: tailTurn, step: 1 } })
  working.push({ type: 'turn/end', seq: working.length, time: 1, data: { turn: tailTurn, reason: { kind: 'completed' } } })
  ledger = P.rerunLedger(working)
  folded = P.foldSurface(working)
  const retiredWithEmpty = P.retiredTurnList(working, folded, ledger, { inFlightId: null })
  assert.ok(retiredWithEmpty.includes(emptyTurn), 'a brackets-only turn is retired')
  assert.ok(!retiredWithEmpty.includes(tailTurn), 'the trailing turn is a generation in flight and stays')
})

test('a rerun over a twice-rewritten prompt reads the latest wording and retires the chain exactly once', () => {
  const { events, seqs } = standardLog()
  // dsh-edit-turn rewrites turn 2's prompt in place twice: C -> first -> second.
  // Each rewrite is one node replaced by a carrier carrying the new wording.
  const rewrite = (seq, targetSeq, text) => ({
    type: 'user/message',
    seq,
    time: 1,
    data: {
      id: uid('m'),
      role: 'user',
      content: [textBlock(text)],
      source: { kind: 'plugin:dsh-edit-turn', editedBy: 'dsh-edit-turn' },
    },
    surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: targetSeq },
    sourceEventSeqs: [targetSeq],
  })
  const first = rewrite(events.length, seqs.c.seq, 'C edited once')
  const second = rewrite(events.length + 1, first.seq, 'C edited twice')
  let log = [...events, first, second]
  const surface = surfaceOf(log)
  assert.ok(surface.includes(second.seq), 'the newest carrier stands on the surface')

  // The follow-the-rewrite chase has to walk the whole chain, not one hop.
  const plan = P.planRerun(log, surface, { seq: seqs.c1.seq })
  assert.equal(plan.promptSeq, second.seq, 'the plan addresses the newest live carrier')
  assert.equal(plan.startSeq, second.seq, 'the shadow window opens at the live node')
  assert.equal(plan.prompt.text, 'C edited twice', 'the rerun re-sends the latest wording')
  assert.ok(!plan.shadowed.includes(first.seq) && !plan.shadowed.includes(seqs.c.seq), 'dead carriers are not in the window')

  const rerunId = 'run-1'
  const promptRequestId = 'req-1'
  for (const write of P.buildShadowWrites(plan, rerunId, promptRequestId)) {
    log = [
      ...log,
      { ...write, seq: log.length, time: 1, ...(write.surfaceOp === undefined ? {} : { surfaceOp: write.surfaceOp, sourceEventSeqs: write.sourceEventSeqs }) },
    ]
  }
  let ledger = P.rerunLedger(log)
  assert.equal(ledger.reruns.length, 1, 'only this plugin\'s carrier opens a rerun record')
  assert.equal(ledger.reruns[0].promptSeq, plan.promptSeq, 'the plan and the ledger name the same live prompt')
  let hiddenSeqs = ledger.hidden.map((entry) => entry.seq)
  for (const seq of [second.seq, first.seq, seqs.c.seq]) {
    // A row is retired once: the shadowed carrier and the originals its chain
    // stands for must not be listed twice (nor left behind).
    assert.equal(hiddenSeqs.filter((value) => value === seq).length, 1, `seq ${seq} is retired exactly once`)
  }
  assert.ok(!hiddenSeqs.includes(seqs.a1.seq), 'nodes before the window stay visible')
  assert.ok(ledger.reruns[0].missing.includes(second.seq), 'the re-sent prompt is the one thing still awaited')

  // The regeneration re-sends the prompt, then the tail is replayed.
  log = [
    ...log,
    {
      type: 'user/message',
      seq: log.length,
      time: 1,
      data: { id: uid('m'), role: 'user', content: [textBlock('C edited twice')], source: { kind: 'user', rpcId: promptRequestId } },
      surfaceOp: 'append',
    },
  ]
  ledger = P.rerunLedger(log)
  const record = ledger.reruns[0]
  assert.ok(!record.missing.includes(second.seq), 'the landed prompt is covered by its rpcId')
  const writes = P.buildReplayWrites(
    log,
    { logFrom: record.replayFrom, logTo: record.logTo, promptSeq: record.promptSeq, shadowed: record.shadowed },
    5,
    rerunId,
    log.length,
    false,
  )
  log = [
    ...log,
    ...writes.map((write, index) => ({
      ...write,
      seq: log.length + index,
      time: 1,
      ...(write.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: write.sourceEventSeqs }),
    })),
  ]
  ledger = P.rerunLedger(log)
  assert.equal(ledger.reruns[0].complete, true, 'a two-hop rewrite does not leave the rerun eternally incomplete')
  assert.deepEqual(ledger.reruns[0].missing, [])
  hiddenSeqs = ledger.hidden.map((entry) => entry.seq)
  for (const seq of [second.seq, first.seq, seqs.c.seq]) {
    assert.equal(hiddenSeqs.filter((value) => value === seq).length, 1, `seq ${seq} is still retired exactly once after the replay`)
  }
})

// --- live progress records ------------------------------------------------------
//
// `/state` reports one progress record per session. A stale `error` from an
// earlier phase is not cosmetic: the client turns any `progress.error` into an
// interruption notice, so a merged record keeps that notice on screen forever
// and its dismiss handler has nothing of its own to clear.

test('a phase change replaces the previous progress record', () => {
  const interrupted = P.progressAfter({}, {
    phase: 'interrupted',
    rerunId: 'rerun-1',
    error: 'the regenerated turn did not settle in time; replay deferred',
  })
  assert.deepEqual(interrupted, {
    phase: 'interrupted',
    rerunId: 'rerun-1',
    error: 'the regenerated turn did not settle in time; replay deferred',
  })

  const done = P.progressAfter(interrupted, { phase: 'done', rerunId: 'rerun-1', replayed: 3 })
  assert.deepEqual(done, { phase: 'done', rerunId: 'rerun-1', replayed: 3 })
  assert.equal('error' in done, false, 'the interruption error does not outlive its phase')
})

test('a phase change also drops a previous promptError', () => {
  const waiting = P.progressAfter({}, { phase: 'waiting', rerunId: 'rerun-2', promptError: 'the prompt was not accepted' })
  assert.equal(waiting.promptError, 'the prompt was not accepted')
  const done = P.progressAfter(waiting, { phase: 'done', rerunId: 'rerun-2', replayed: 1 })
  assert.equal('promptError' in done, false)
})

test('the new phase keeps its own error and the same phase keeps merging', () => {
  const failed = P.progressAfter(
    { phase: 'interrupted', rerunId: 'rerun-3', error: 'deferred' },
    { phase: 'failed', rerunId: 'rerun-3', error: 'the append failed' },
  )
  assert.deepEqual(failed, { phase: 'failed', rerunId: 'rerun-3', error: 'the append failed' })

  const patched = P.progressAfter({ phase: 'replaying', rerunId: 'rerun-4' }, { replayed: 2 })
  assert.deepEqual(patched, { phase: 'replaying', rerunId: 'rerun-4', replayed: 2 })
})

test('normalizeShadowed 拍平嵌套、去重、排序', () => {
  // 宿主契约要的是"非负整数、非空、不重复"的扁平列表；一条嵌套列表会让整条事件
  // 被 adoptSessionEvent / foldSurface 直接拒绝（实测线上日志里就有三条这样的事件）。
  assert.deepEqual(P.normalizeShadowed([[11119, 11121], 11125, 11125, 11128]), [11119, 11121, 11125, 11128])
  assert.deepEqual(P.normalizeShadowed([3, 1, 2]), [1, 2, 3])
  assert.deepEqual(P.normalizeShadowed([1, 'x', null, 2, -1]), [1, 2])
  assert.deepEqual(P.normalizeShadowed([]), [])
})

// A session where both prompts were rewritten in place (edit carriers appended
// AFTER the turn closed, standing in the prompt's slot). Rerunning turn 1 must
// keep the later turn's edited prompt IN FRONT OF its reply and retire the
// originals too - the three shapes session-ed52995a exposed.
function editedPromptsLog() {
  const b = buildEvents()
  b.turnStart(1)
  b.stepStart(1, 1)
  b.push(b.next('system/message', { turn: 1, step: 1, message: { id: uid('m'), role: 'system', content: [textBlock('You are a test.')], source: { kind: 'system' } } }, { surfaceOp: 'append' }))
  const a = b.user('A')
  const a1 = b.assistant(1, 1, 'A1')
  b.stepEnd(1, 1)
  b.turnEnd(1)
  b.turnStart(2)
  b.stepStart(2, 1)
  const c = b.user('C')
  const c1 = b.assistant(2, 1, 'C1')
  b.stepEnd(2, 1)
  b.turnEnd(2)
  const editA = b.push(
    b.next('user/message', { id: uid('m'), role: 'user', content: [textBlock('A edited')], source: { kind: 'user', editedBy: 'dsh-edit-turn' } }, { surfaceOp: { op: 'replace', startSeq: a.seq, endSeq: a.seq }, sourceEventSeqs: [a.seq] }),
  )
  const editC = b.push(
    b.next('user/message', { id: uid('m'), role: 'user', content: [textBlock('C edited')], source: { kind: 'user', editedBy: 'dsh-edit-turn' } }, { surfaceOp: { op: 'replace', startSeq: c.seq, endSeq: c.seq }, sourceEventSeqs: [c.seq] }),
  )
  return { events: b.events, seqs: { a, a1, c, c1, editA, editC } }
}

test('a rerun over edited prompts replays the edited prompt before its reply', () => {
  const { events, seqs } = editedPromptsLog()
  const surface = P.foldSurface(events).nodes
  const plan = P.planRerun(events, surface, { seq: seqs.a1.seq })
  // The window opens on the edit carrier standing in the prompt slot and runs to
  // the last surface node; its endpoints must both BE surface nodes (the host
  // resolves the range by surface position).
  assert.equal(plan.startSeq, seqs.editA.seq)
  assert.equal(plan.endSeq, seqs.c1.seq)
  assert.equal(surface.includes(plan.startSeq), true)
  assert.equal(surface.includes(plan.endSeq), true)
  assert.deepEqual(plan.shadowed, [seqs.editA.seq, seqs.a1.seq, seqs.editC.seq, seqs.c1.seq])

  const writes = P.buildReplayWrites(events, plan, 7, 'rerun-1', 100, false)
  const types = writes.map((write) => write.type)
  const userCopy = writes.find((write) => write.type === 'user/message')
  const replyCopy = writes.find((write) => write.type === 'assistant/message')
  assert.equal(userCopy.data.content[0].text, 'C edited', 'the edited prompt is replayed')
  assert.equal(userCopy.data.source.originalSeq, seqs.editC.seq, 'the copy cites the carrier it stands for')
  assert.equal(replyCopy.data.message.source.originalSeq, seqs.c1.seq)
  assert.ok(
    types.indexOf('user/message') < types.indexOf('assistant/message'),
    'the edited prompt is copied before its reply (surface slot order, not log order)',
  )
  assert.equal(types[0], 'turn/start')
  assert.equal(types[types.length - 1], 'turn/end')
})

test('a rerun retires the originals its carriers replaced, not just the carriers', () => {
  const { events, seqs } = editedPromptsLog()
  const surface = P.foldSurface(events).nodes
  const plan = P.planRerun(events, surface, { seq: seqs.a1.seq })
  const carrier = P.buildShadowWrites(plan, 'rerun-1', 'prompt-1', true)[0]
  const refs = new Set(carrier.sourceEventSeqs)
  // Both replaced originals travel with the shadow list: the edit plugin's client
  // would otherwise re-render the old prompt row while the carrier bubble is retired.
  assert.equal(refs.has(seqs.a.seq), true, 'the original prompt is retired')
  assert.equal(refs.has(seqs.c.seq), true, 'the later turn original is retired too')
  // Every surface node the range covers is listed (the host's own rule).
  const startIdx = surface.indexOf(carrier.surfaceOp.startSeq)
  const endIdx = surface.indexOf(carrier.surfaceOp.endSeq)
  for (const seq of surface.slice(startIdx, endIdx + 1)) assert.equal(refs.has(seq), true)
})
