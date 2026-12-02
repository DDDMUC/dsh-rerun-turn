// dsh-rerun-turn - host half.
//
// Loopback-only JSON routes:
//
//   GET  /dsh-rerun-turn/state?sessionId=<id>
//   POST /dsh-rerun-turn/apply   { sessionId, seq|messageId }
//   POST /dsh-rerun-turn/replay  { sessionId, rerunId? }
//   GET  /dsh-rerun-turn/debug
//
// WHAT A RERUN IS
//
// The model context is re-derived from the session surface on every call, so
// re-running turn C is a *splice*: the surface loses the old reply and keeps
// every later turn, and the next call reads A B C1 D E F G. DSH's official
// surface-replace contract cannot express that directly - an assistant message
// may never carry `sourceEventSeqs`, so a reply can never be the replacement
// carrier (checked against the real validator, not assumed). A rerun is
// therefore three official operations, in order:
//
//   1. SHADOW  - one replace event whose window runs from the turn's prompt to
//      the last surface node. The window always ends at the tail, so a reply
//      and the tool calls/results it produced always leave together. The
//      carrier is a `user/message` that opens no turn at all: the format reads
//      `user/message` without any open turn or step (the only surface type it
//      does), and it carries no readable text, so the model never reads it
//      either. Its exact content shape is decided ONCE at load from the
//      installed adapter (`dropsEmptyUserContent`): an empty list where the
//      adapter is proven to drop a user message whose content converts to
//      nothing, otherwise one zero-width space - an unpatched adapter turns
//      `content: []` into `{ role: 'user', content: '' }`, which the provider
//      refuses with HTTP 400 and which aborts the whole turn (0.1.27, see
//      {@link ADAPTER_DROPS_EMPTY_USER_CONTENT}). A carrier that opened its own
//      turn would spend a turn number on bookkeeping - an empty "completed"
//      strip in the conversation view and a hole in the trajectory numbering -
//      and the agent loop's process-local turn counter would have to be
//      re-pointed at it (the 0.1.0/0.1.1 incident, see README).
//
//   2. REGENERATE - the official prompt path (`sessionController.prompt`),
//      re-sending the turn's own prompt text/images. The model sees the
//      surviving prefix plus the re-sent prompt and answers fresh, with the
//      session's real tools.
//
//   3. REPLAY - every shadowed event after the prompt is appended back,
//      verbatim except for: fresh turn numbers (the log requires them
//      contiguous), fresh message ids, remapped `sourceEventSeqs` on tool
//      results, dropped usage numbers and embedded streams, and a source
//      marker (`rerunBy`/`rerunId`/`originalSeq`) that lets this plugin - or
//      a sibling - tell a replayed event from its retired original. The
//      replayed turns go into the log as ordinary turns, so cold reads,
//      exports and other instances see exactly what the model sees.
//
// The append-only log is never rewritten. Uninstalling the plugin keeps every
// landed rerun: the operations are official events.
//
// RECOVERY
//
// Generation can take minutes; a crash mid-rerun is a real state. The carrier
// names the operation (`rerunId`), the fold records exactly which surface
// nodes it shadowed, and every replayed event cites its `originalSeq` - so
// "which copies are missing" is always computable from the log alone, and the
// missing suffix can be replayed later without the model. `/state` reports
// incomplete reruns and, by default, resumes them automatically when the
// session is live, idle and its inbox is empty.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

const nodeRequire = createRequire(import.meta.url)
const schemaPackage = (() => {
  try {
    return nodeRequire('@deepseek-ai/schemastery')
  } catch {
    return null
  }
})()
const z = schemaPackage === null ? null : (schemaPackage.default ?? schemaPackage)

/** Plugin id shared by the host and browser halves. */
export const PLUGIN_ID = 'dsh-rerun-turn'

/** Cordis plugin name. */
export const name = PLUGIN_ID

/** Keep in sync with package.json and lib/client.js. */
export const PLUGIN_VERSION = '0.3.0'

const ROUTE_PREFIX = '/dsh-rerun-turn'
// A session id is an OPAQUE string to DSH: the host's own schema is
// `z.string().min(1)`, and a named session created in the GUI (`bili-whale`,
// stored as ~/.dsh/storages/<profile>/sessions/bili-whale.json) is exactly as
// real as a UUID one. A UUID-only test rejected those with a 400, so the panel
// answered "status failed to load" for a session that plainly exists. The
// character class still refuses everything that could leave a path or a URL:
// `/`, `\`, `..` (the first character must be alphanumeric, so a leading dot
// is already out), whitespace and control characters.
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const PROMPT_DEADLINE_MS = 30_000
const FLUSH_DEADLINE_MS = 5_000
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000
const REPLAY_DEFER_MS = 2_000
const REPLAY_DEFER_MAX = 30
// The auto-resume no-progress gate: a replay that leaves the same missing set
// behind is not retried within this window (see the /state handler).
const RESUME_STALL_MS = 10_000

/**
 * Surface types the replay walk reproduces as fresh copies. Anything else a
 * rerun shadows is retired without replacement - notably `system/message`,
 * loop-owned machinery the next request rebuilds, and this plugin's own
 * bookkeeping carriers ({@link isRerunCarrier}) - and must never hold the
 * ledger incomplete: an eternally missing seq would make every `/state` poll
 * append the replay batch again, growing the log without bound.
 */
const REPLAYED_SURFACE_TYPES = new Set(['user/message', 'assistant/message', 'tool/result'])

// A ring of the last few requests, answering "did the browser half even ask,
// and what did it get?" without needing its console.
const REQUEST_LOG_LIMIT = 40
const requestLog = []

/** Record one request for the diagnostic route. */
export function noteRequest(entry) {
  requestLog.push({ at: Date.now(), ...entry })
  if (requestLog.length > REQUEST_LOG_LIMIT) requestLog.shift()
}

/** The recorded requests, oldest first. */
export function recentRequests() {
  return requestLog.slice()
}

export const Config =
  z === null
    ? undefined
    : z.object({
        /**
         * Whether the client asks for a second confirmation before rerunning.
         * Off by default: the button is an explicit action, and its tooltip
         * states what it does.
         */
        confirm: z.boolean().default(false),
        /**
         * Whether `/state` resumes an interrupted rerun's replay on its own
         * (session live, idle, inbox empty). On by default: a rerun that died
         * mid-flight would otherwise leave the later turns out of the model
         * context until someone pressed "complete replay".
         */
        autoResume: z.boolean().default(true),
        /**
         * How long the rerun waits for the regenerated turn to settle before
         * giving up on in-process replay (the replay then waits for a resume).
         */
        idleTimeoutMs: z.number().default(DEFAULT_IDLE_TIMEOUT_MS),
        /**
         * Whether the loopback dev routes are mounted: `POST /dev/scratch`
         * creates a throwaway session and drives a few short turns, and
         * `GET /dev/derived` reports the live derived context. They exist for
         * end-to-end verification and spend real model calls, so they stay off
         * unless a deployment explicitly turns them on.
         */
        devTools: z.boolean().default(false),
      })

// ---------------------------------------------------------------------------
// pure session-log logic (no DSH SDK imports; unit-testable under node --test)
// ---------------------------------------------------------------------------

/** The five event types that may carry `surfaceOp` (official surface contract). */
const SURFACE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * Whether one event participates in the model-visible surface.
 * @param event - raw session event.
 * @returns true for a message-producing event type.
 */
export function isSurfaceEvent(event) {
  const type = event && event.type
  return typeof type === 'string' && SURFACE_TYPES.has(type)
}

/**
 * Replay the surface operations of a complete log.
 *
 * Mirrors the official fold: `append` pushes the event onto the tail; a
 * `replace` swaps the inclusive window between its two surface nodes for the
 * replacing event. Replacements whose anchors are no longer present are
 * skipped defensively - a corrupt log must not throw inside an HTTP handler.
 *
 * @param events - complete contiguous raw event log in seq order.
 * @returns current surface seqs in model order plus every landed replacement.
 */
export function foldSurface(events) {
  const nodes = []
  const replacements = []
  for (const event of events) {
    const op = event.surfaceOp
    if (op === undefined) continue
    if (op === 'append') {
      nodes.push(event.seq)
      continue
    }
    if (op === null || typeof op !== 'object' || op.op !== 'replace') continue
    const startIdx = nodes.indexOf(op.startSeq)
    const endIdx = nodes.indexOf(op.endSeq)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) continue
    const shadowed = nodes.slice(startIdx, endIdx + 1)
    nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
    replacements.push({ seq: event.seq, startSeq: op.startSeq, endSeq: op.endSeq, shadowed })
  }
  return { nodes, replacements }
}

/**
 * Map every event seq to the turn that encloses it.
 *
 * Turn brackets are the durable source for user messages (their payload has no
 * turn field); assistant and tool events carry their own turn and override the
 * bracket reading.
 *
 * @param events - complete contiguous raw event log.
 * @returns seq -> turn number (undefined outside any turn).
 */
export function turnIndex(events) {
  const turnOf = new Map()
  let current
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = event.data && event.data.turn
      turnOf.set(event.seq, current)
      continue
    }
    if (event.type === 'turn/end') {
      turnOf.set(event.seq, current)
      current = undefined
      continue
    }
    const data = event.data
    const explicit =
      (event.type === 'assistant/message' || event.type === 'tool/result' || event.type === 'tool/call') &&
      data &&
      typeof data.turn === 'number'
        ? data.turn
        : undefined
    let turn = explicit !== undefined ? explicit : current
    // A prompt rewritten in place is APPENDED after its original turn's bracket
    // has closed, so `current` is already undefined and the revision would be
    // left without a turn - the turn it still stands in then disappears from
    // `rerunnableReplies` (the "a turn with only a prompt" branch skips it), and
    // "save and re-run" answers "this turn has no reply that can be re-run".
    //
    // The revision itself says which event it replaced: `sourceEventSeqs` names
    // the shadowed node, and dsh-edit-turn's prompt carrier is exactly one
    // `user/message` standing where another `user/message` stood. Only that
    // exact shape inherits the turn. A carrier that shadows a WINDOW (our own
    // rerun carrier, dsh-delete-turn's, a compaction) names several events or a
    // non-prompt node, and its `turn` is provenance ("which turn was retired"),
    // not identity - inheriting there would file it under a turn it does not
    // belong to.
    if (turn === undefined) {
      const sources = event.sourceEventSeqs
      // The producer lives in the MESSAGE (`data.source`), not on the event.
      const edited = data !== null && typeof data === 'object' ? data.source : undefined
      const isPromptRevision =
        event.type === 'user/message' &&
        Array.isArray(sources) &&
        sources.length === 1 &&
        edited !== null &&
        typeof edited === 'object' &&
        edited.kind === 'user' &&
        typeof edited.editedBy === 'string' &&
        edited.editedBy !== ''
      if (isPromptRevision) {
        const inherited = turnOf.get(sources[0])
        if (typeof inherited === 'number') turn = inherited
      }
    }
    turnOf.set(event.seq, turn)
  }
  return turnOf
}

/**
 * Index an event list by the seq each event carries.
 *
 * A caller hands in a LIST, not a dense vector. The session log leads with a
 * header record that the platform's scanner strips before handing events over,
 * and a resumed log can inherit its head from another file, so the first event's
 * \`seq\` is not necessarily 0 — which makes \`events[seq]\` the wrong event (or
 * undefined) even though the list is perfectly valid. Every read that means "the
 * event with this seq" goes through this map instead.
 *
 * @param events - raw event list in seq order.
 * @returns seq -> event, for every event carrying a numeric seq.
 */
export function eventIndex(events) {
  const bySeq = new Map()
  for (const event of events) if (event !== null && typeof event === 'object' && typeof event.seq === 'number') bySeq.set(event.seq, event)
  return bySeq
}

/**
 * The turn bracket that OWNS one reply.
 *
 * A turn NUMBER can appear in more than one bracket. Rerunning replays the tail,
 * and a replay opens bookkeeping brackets that reuse a number while carrying no
 * user message at all, so the first bracket holding a number is not necessarily
 * the one a reply belongs to. Picking it blindly reported "the turn has no
 * prompt to re-send" for replies that were plainly on screen and genuinely
 * rerunnable — the failing case was a session with four reruns in it, where the
 * user's ↻ on turn 49/51 answered "this reply cannot be rerun".
 *
 * The owning bracket is the one whose range contains the reply; a bracket that
 * carries a prompt is the fallback, then the first with the number.
 *
 * @param brackets - \`turnSpans(events)\`, computed once by the caller.
 * @param turn - the turn number the reply reports.
 * @param targetSeq - the reply's seq.
 * @returns the owning bracket, or undefined when the number is unknown.
 */
function bracketOwning(brackets, turn, targetSeq) {
  const owning = brackets.find(
    (entry) => entry.turn === turn && entry.startSeq <= targetSeq && (entry.endSeq === null || entry.endSeq >= targetSeq),
  )
  return (
    owning ??
    brackets.find((entry) => entry.turn === turn && typeof entry.promptSeq === 'number') ??
    brackets.find((entry) => entry.turn === turn)
  )
}

/**
 * The replacement chains of a log: shadowed seq -> the seq that stands in for it.
 *
 * A sibling plugin editing a prompt in place (dsh-edit-turn replaces one node
 * with the new wording) shadows the original and lands a carrier in its place;
 * compaction does the same. Following the chain is a documented cross-plugin
 * contract, and both the planner and the rerunnable list need it, so it is built
 * in one place.
 *
 * @param events - raw event log.
 * @returns a map from a shadowed seq to its live stand-in.
 */
function replacementChains(events) {
  const revisions = new Map()
  for (const replacement of foldSurface(events).replacements) {
    for (const seq of replacement.shadowed) revisions.set(seq, replacement.seq)
  }
  return revisions
}

/**
 * Follow a seq to the node the surface shows in its place.
 *
 * @param startSeq - the logged seq to follow.
 * @param nodeIndex - seq -> surface position for the current surface.
 * @param revisions - replacement chains from {@link replacementChains}.
 * @returns the live seq, or undefined when the chain dies off the surface.
 */
function followToSurface(startSeq, nodeIndex, revisions) {
  let live = startSeq
  const seen = new Set()
  while (!nodeIndex.has(live)) {
    const next = revisions.get(live)
    if (next === undefined || seen.has(live)) return undefined
    seen.add(live)
    live = next
  }
  return live
}

/**
 * Resolve the prompt a rerun of one reply would re-send, or the reason it
 * cannot. This is THE single definition of "rerunnable": `rerunnableReplies`
 * (which advertises the ↻ button) and `planRerun` (which executes it) both go
 * through it, so a button is never offered for a reply the planner would refuse.
 *
 * A prompt replaced in place still counts when the chain lands on a live
 * `user/message` (the dsh-edit-turn contract, whose carrier keeps the human
 * `kind: 'user'` and adds `editedBy`). A chain that lands on anything else
 * does not: dsh-delete-turn retires a deleted prompt to its own carrier, and a
 * plugin carrier - `source.kind` starting with `plugin:`, whether the sibling's
 * or our own silent replacement - is not a prompt a rerun can re-send. Re-sending
 * one would re-ask a question that is no longer there (the carrier has no text,
 * so the prompt admission fails). The advertisement used to accept any live
 * node, so such a reply was offered and then answered "this reply cannot be
 * rerun" - the exact complaint this function exists to prevent.
 *
 * @param bySeq - `eventIndex(events)`, so no read is ever `events[seq]`.
 * @param nodeIndex - seq -> surface position.
 * @param brackets - `turnSpans(events)`.
 * @param revisions - `replacementChains(events)`.
 * @param head - the surface's first seq (the system prompt head); never rerunnable.
 * @param turn - the turn number the reply reports.
 * @param targetSeq - the reply's seq.
 * @returns `{ reason: null, promptSeq, span }` when rerunnable; otherwise
 *   `{ reason: 'no-prompt' | 'retired' | 'not-user' | 'carrier' | 'head' }`.
 */
function resolveRerunPrompt(bySeq, nodeIndex, brackets, revisions, head, turn, targetSeq) {
  const span = bracketOwning(brackets, turn, targetSeq)
  if (!span || typeof span.promptSeq !== 'number') return { reason: 'no-prompt' }
  const promptSeq = followToSurface(span.promptSeq, nodeIndex, revisions)
  if (promptSeq === undefined) return { reason: 'retired' }
  const promptEvent = bySeq.get(promptSeq)
  if (!promptEvent || promptEvent.type !== 'user/message') return { reason: 'not-user' }
  // A silent plugin carrier standing where the prompt used to be is not a
  // prompt: it marks a deletion or an earlier rerun's shadow, and re-sending it
  // would re-ask a question that no longer exists (its empty content would fail
  // prompt admission anyway).
  if (isSilentPluginCarrier(promptEvent)) return { reason: 'carrier' }
  if (promptSeq === head) return { reason: 'head' }
  return { reason: null, promptSeq, span }
}

/**
 * One turn bracket: its number, log range, first prompt and reply count.
 * @param events - complete contiguous raw event log.
 * @returns one entry per `turn/start`, in log order.
 */
export function turnSpans(events) {
  const spans = []
  let open = null
  for (const event of events) {
    if (event.type === 'turn/start') {
      open = {
        turn: event.data && event.data.turn,
        startSeq: event.seq,
        endSeq: null,
        promptSeq: null,
        replies: 0,
      }
      spans.push(open)
      continue
    }
    if (open === null) continue
    if (event.type === 'turn/end') {
      open.endSeq = event.seq
      open = null
      continue
    }
    if (event.type === 'user/message' && open.promptSeq === null) open.promptSeq = event.seq
    if (event.type === 'assistant/message') open.replies += 1
  }
  return spans
}

/** The turn still awaiting its `turn/end`, or null when every turn closed. */
export function openTurn(events) {
  let open = null
  for (const event of events) {
    if (event.type === 'turn/start') open = event.data && event.data.turn
    else if (event.type === 'turn/end' && (open === null || event.data.turn === open)) open = null
  }
  return open
}

/**
 * Whether the trailing open turn is a crash-orphan of this plugin's replay.
 *
 * A replay dies mid-batch only between two appends, and the bracket events it
 * writes carry no marker - so the orphan shows up as an open turn holding
 * nothing but turn/step brackets, `tool/call` copies, and this rerun's own
 * marked copies. Any real turn in flight carries a plain user or assistant
 * message and fails the test, as does a regenerated turn that never closed.
 *
 * @param events - complete contiguous raw event log.
 * @param rerunId - the rerun whose replay may have died.
 * @returns true when the open turn belongs to this plugin's interrupted write.
 */
export function replayOrphanOpen(events, rerunId) {
  let openSeq = -1
  for (const event of events) {
    if (event.type === 'turn/start') openSeq = event.seq
    else if (event.type === 'turn/end') openSeq = -1
  }
  if (openSeq === -1) return false
  // Walk the seq the scan means, not the array slot: a missing seq ends the walk
  // (a gap is not a licence to read whatever happens to sit at that index).
  const bySeq = eventIndex(events)
  for (let seq = openSeq; ; seq += 1) {
    const event = bySeq.get(seq)
    if (event === undefined) break
    if (event.type === 'turn/start' || event.type === 'step/start' || event.type === 'step/end' || event.type === 'turn/end' || event.type === 'tool/call') continue
    const marker = replayMarkerOf(event)
    if (marker !== null && marker.rerunId === rerunId) continue
    return false
  }
  return true
}

/** Whether an operation is in flight that will still write the surface. */
export function isBusy(events) {
  if (openTurn(events) !== null) return true
  let compaction = false
  for (const event of events) {
    if (event.type === 'compaction/start') compaction = true
    else if (event.type === 'compaction/end') compaction = false
  }
  return compaction
}

/**
 * Durable message identity of one surface event.
 * @param event - raw session event.
 * @returns the message id, or undefined for an event without one.
 */
export function messageIdOf(event) {
  const data = event.data
  if (!data || typeof data !== 'object') return undefined
  if (event.type === 'user/message') return typeof data.id === 'string' ? data.id : undefined
  if (event.type === 'assistant/message' || event.type === 'tool/result' || event.type === 'system/message') {
    const message = data.message
    return message && typeof message.id === 'string' ? message.id : undefined
  }
  return undefined
}

/** Highest turn number recorded in the log, or 0 for an empty log. */
export function lastTurnOf(events) {
  let last = 0
  for (const event of events) {
    const turn = event.data && event.data.turn
    if (typeof turn === 'number' && turn > last) last = turn
  }
  return last
}

/**
 * Prompt-facing parts of a user message: plain text plus the durable
 * attachment references a rerun would have to re-admit.
 * @param event - raw `user/message` event.
 * @returns `{ text, images, files, attachments }`.
 */
export function readPromptParts(event) {
  const data = (event && event.data) || {}
  const blocks = Array.isArray(data.content) ? data.content : []
  const text = []
  const images = []
  const files = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') text.push(block.text)
    else if (block.type === 'image' && block.attachment) images.push(block.attachment)
    else if (block.type === 'file' && block.attachment) files.push(block.attachment)
  }
  return { text: text.join('\n'), images, files, attachments: images.length + files.length }
}

/** Whether the message source records a replay by this plugin. */
export function replayMarkerOf(event) {
  const data = event && event.data
  if (!data || typeof data !== 'object') return null
  const message = data.message && typeof data.message === 'object' ? data.message : data
  const source = message && message.source
  if (!source || typeof source !== 'object' || source.rerunBy !== PLUGIN_ID) return null
  return {
    rerunId: typeof source.rerunId === 'string' ? source.rerunId : null,
    originalSeq: typeof source.originalSeq === 'number' ? source.originalSeq : null,
  }
}

/**
 * Whether one event is a replacement carrier this plugin landed for a rerun.
 *
 * Current shape (0.1.27+): a turn-free `user/message` with NO READABLE TEXT,
 * marked by `source.kind === 'plugin:dsh-rerun-turn'` - the same silent
 * replacement the sibling plugins write. Since 0.1.27 its content is an empty
 * list only where the installed adapter is proven to drop it, and one
 * zero-width space otherwise; the mark is the source, never the content, so
 * both shapes stay recognised. 0.1.26 used the empty list everywhere.
 * 0.1.14-0.1.25 used an empty `system/message` inside a synthetic bookkeeping
 * turn (source `system-prompt` plus our `plugin` marker), which cost a turn
 * number per rerun; 0.1.0-0.1.13 used a developer/user carrier. All four shapes
 * stay recognised so ledgers over historical logs remain correct - a legacy
 * carrier turn still hides its own rows on screen.
 */
export function isRerunCarrier(event) {
  if (!event) return false
  const type = event.type
  if (type !== 'developer/message' && type !== 'user/message' && type !== 'system/message') return false
  const data = event.data || {}
  const message = data.message && typeof data.message === 'object' ? data.message : data
  const source = message && message.source
  if (!source || typeof source.rerunId !== 'string') return false
  if (source.rerunBy !== PLUGIN_ID) return false
  if (source.kind === `plugin:${PLUGIN_ID}`) return true
  return source.kind === 'system-prompt' && source.plugin === PLUGIN_ID
}

/**
 * Characters a silent carrier may be built from: ordinary whitespace, the
 * zero-width space the fallback carrier carries, and the neighbouring
 * invisible formatting characters (zero-width joiners, word joiner, BOM).
 * Nothing here is information a model could quote back.
 */
const INVISIBLE_TEXT_RE = /^[\s\u200b-\u200f\u2060\ufeff]*$/

/**
 * Whether content blocks carry anything a model could read.
 *
 * An empty list carries nothing. A text block carries something unless its
 * text is made only of invisible characters. Every other block type (image,
 * file, attachment) counts as readable: a carrier never holds one.
 *
 * @param content - the `content` array of a message.
 * @returns true when at least one block holds readable information.
 */
function hasReadableContent(content) {
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type !== 'text') return true
    if (typeof block.text !== 'string' || !INVISIBLE_TEXT_RE.test(block.text)) return true
  }
  return false
}

/**
 * Whether one event is a plugin's SILENT surface-replacement carrier.
 *
 * That shape is a `user/message` written by a plugin (`source.kind` is
 * `plugin:<id>`) that carries NO READABLE CONTENT: the replacement
 * dsh-delete-turn writes for a deletion and this plugin writes for a rerun's
 * shadow. It is not a prompt - there is nothing to re-send - and the platform
 * agrees: a human prompt is a user message whose `source.kind` is `'user'`
 * (`dsh-session-turn-outline` reads no other kind, which is why dsh-edit-turn's
 * rewrite deliberately keeps `kind: 'user'`).
 *
 * "No readable content" covers both carrier shapes: the empty list a host
 * writes where its adapter is proven to drop it, and the single zero-width
 * space the fallback writes (0.1.27). Requiring exact emptiness would make the
 * fallback carrier read as a human prompt and let a chained rerun re-send it -
 * a question nobody asked.
 *
 * The content-carrying half matters the other way: a rewrite that DOES carry
 * wording - current or historical `plugin:dsh-edit-turn` carriers - is a prompt
 * standing in a human's place and stays rerunnable.
 *
 * @param event - raw session event.
 * @returns true when the event is a plugin-written text-free replacement carrier.
 */
export function isSilentPluginCarrier(event) {
  if (!event) return false
  const type = event.type
  if (type !== 'user/message' && type !== 'developer/message' && type !== 'system/message') return false
  const data = event.data || {}
  const message = data.message && typeof data.message === 'object' ? data.message : data
  const source = message && message.source
  if (!source || typeof source.kind !== 'string' || !source.kind.startsWith('plugin:')) return false
  return !hasReadableContent(message.content)
}

/**
 * Build this plugin's rerun ledger from the log alone.
 *
 * Every rerun is one replacement whose carrier source is
 * `{ kind: 'plugin:dsh-rerun-turn', rerunBy, rerunId, ... }`. A replacement
 * landed by any other producer - compaction, dsh-edit-turn - is ignored.
 *
 * @param events - complete contiguous raw event log.
 * @returns `{ hidden, reruns }`: one hidden entry per retired or carrier seq,
 *   and one record per landed rerun with its replay progress.
 */
export function rerunLedger(events) {
  const folded = foldSurface(events)
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const turnOf = turnIndex(events)
  // Replacement lineage: shadowed seq -> replacement seq. A retired node may
  // itself be the stand-in for an older original (dsh-edit-turn rewrote a
  // prompt in place), and hiding must reach the original too - the sibling
  // plugin's client will surface that original row itself when its own
  // replacement bubble can no longer render.
  const revisions = new Map()
  for (const replacement of folded.replacements) {
    for (const seq of replacement.shadowed) revisions.set(seq, replacement.seq)
  }
  /** Whether following a node's replacement chain runs into this window. */
  const chainHits = (seq, shadowedSet) => {
    let current = revisions.get(seq)
    const seen = new Set([seq])
    while (current !== undefined && !seen.has(current)) {
      if (shadowedSet.has(current)) return true
      seen.add(current)
      current = revisions.get(current)
    }
    return false
  }
  const hidden = []
  const reruns = []
  for (const replacement of folded.replacements) {
    const carrier = bySeq.get(replacement.seq)
    if (!isRerunCarrier(carrier)) continue
    const carrierData = carrier.data || {}
    const carrierMessage = carrierData.message && typeof carrierData.message === 'object' ? carrierData.message : carrierData
    const source = carrierMessage.source
    const rerunId = source.rerunId
    const shadowedSet = new Set(replacement.shadowed)
    for (const seq of replacement.shadowed) {
      const turn = turnOf.get(seq)
      hidden.push({ seq, turn: typeof turn === 'number' ? turn : null, rerunId })
    }
    // Every original whose live stand-in this rerun retired is retired too:
    // its row would otherwise reappear (the sibling edit plugin's client
    // un-hides an original once its own replacement bubble cannot render).
    const already = new Set(replacement.shadowed)
    for (const seq of revisions.keys()) {
      if (already.has(seq)) continue
      if (!chainHits(seq, shadowedSet)) continue
      already.add(seq)
      const turn = turnOf.get(seq)
      hidden.push({ seq, turn: typeof turn === 'number' ? turn : null, rerunId })
    }
    // The carrier row itself is retired too: the synthetic turn around it has
    // no visible content, and hiding its seq takes any turn-tail strip with it.
    hidden.push({ seq: replacement.seq, turn: null, rerunId })
    // Replay progress: every shadowed surface seq the walk copies needs a
    // later copy citing it, except the prompt itself, which the regeneration
    // re-sends (spotted by its rpcId) or - when admission failed - replays as
    // a copy like the rest. Nodes the walk never copies (system messages) are
    // expected to stay uncited.
    const covered = new Set()
    for (const event of events) {
      if (event.seq <= replacement.seq) continue
      const marker = replayMarkerOf(event)
      if (marker !== null && marker.rerunId === rerunId && marker.originalSeq !== null) covered.add(marker.originalSeq)
    }
    const promptRequestId = typeof source.promptRequestId === 'string' ? source.promptRequestId : null
    let promptLanded = false
    if (promptRequestId !== null) {
      promptLanded = events.some((event) => {
        if (event.seq <= replacement.seq || event.type !== 'user/message') return false
        const promptSource = event.data && event.data.source
        return Boolean(promptSource && promptSource.kind === 'user' && promptSource.rpcId === promptRequestId)
      })
    }
    const walkTo = typeof source.logTo === 'number' ? source.logTo : Number.POSITIVE_INFINITY
    // The walk the replay actually takes: with the prompt landed it starts at
    // the next turn's bracket (`replayFrom`; absent = no tail to replay), and
    // without it - the failed-admission fallback - it reproduces the whole
    // window from the rerun turn's own bracket (`logFrom`).
    const tailFrom = typeof source.replayFrom === 'number' ? source.replayFrom : null
    const fallbackFrom = typeof source.logFrom === 'number' ? source.logFrom : null
    const expectsCopy = (seq) => {
      const event = bySeq.get(seq)
      if (event === undefined || !REPLAYED_SURFACE_TYPES.has(event.type)) return false
      // A carrier is bookkeeping, never conversation: the replay walk retires
      // it without a copy (see buildReplayWrites), so it must never be counted
      // as missing - an eternally missing seq would make every /state poll
      // append the replay batch again, growing the log without bound.
      if (isRerunCarrier(event)) return false
      const from = promptLanded ? tailFrom : fallbackFrom
      return from !== null && seq >= from && seq <= walkTo
    }
    const missing = []
    for (const seq of replacement.shadowed) {
      // The prompt itself: covered by the rpcId event, or by its own copy when
      // the regeneration never happened. Its seq can sit anywhere - an in-place
      // rewrite by a sibling plugin leaves the live prompt as a late carrier -
      // so it is classified first.
      if (seq === source.promptSeq) {
        if (!promptLanded && !covered.has(seq)) missing.push(seq)
        continue
      }
      // Everything else needs a copy exactly when the replay walk covers it
      // (its originalSeq is cited by the copy). Nodes the rerun turn itself
      // produced, and any surface node outside the walked range, are retired
      // without copies.
      if (expectsCopy(seq) && !covered.has(seq)) missing.push(seq)
    }
    reruns.push({
      rerunId,
      carrierSeq: replacement.seq,
      startSeq: replacement.startSeq,
      endSeq: replacement.endSeq,
      shadowed: replacement.shadowed,
      promptSeq: typeof source.promptSeq === 'number' ? source.promptSeq : null,
      promptRequestId,
      replayFrom: typeof source.replayFrom === 'number' ? source.replayFrom : null,
      logFrom: typeof source.logFrom === 'number' ? source.logFrom : null,
      logTo: typeof source.logTo === 'number' ? source.logTo : null,
      rerunTurnEnd: typeof source.rerunTurnEnd === 'number' ? source.rerunTurnEnd : null,
      turn: typeof source.turn === 'number' ? source.turn : null,
      // The synthetic bookkeeping turn a LEGACY carrier lives in
      // (0.1.14-0.1.25); the client hides its rows (an empty turn still draws a
      // process/tail strip). Current carriers open no turn, so this is null and
      // there is nothing to hide by turn number.
      carrierTurn: typeof source.carrierTurn === 'number' ? source.carrierTurn : null,
      complete: missing.length === 0,
      missing,
    })
  }
  return { hidden, reruns }
}

/**
 * Turns whose every surface node has been retired by a landed rerun.
 *
 * The platform renders a process/tail strip for every turn, and the client
 * hides retired rows by seq - but a turn whose content is gone leaves its
 * strip behind ("用时 1 秒" with nothing under it), which reads as debris after
 * a rerun of an earlier turn. Those turns have no visible nodes left, so their
 * whole rows must go. Mirrors the client's hidden-set gating: a rerun's
 * retirements count only once it is complete and is not the one in flight.
 *
 * @param events - complete contiguous raw event log.
 * @param folded - `foldSurface(events)`.
 * @param ledger - `rerunLedger(events)`.
 * @param options - `{ inFlightId? }`: the rerun whose retirements are still
 *   awaiting their replacement on screen.
 * @returns turn numbers, ascending.
 */
export function retiredTurnList(events, folded, ledger, options) {
  const completeIds = new Set(ledger.reruns.filter((entry) => entry.complete).map((entry) => entry.rerunId))
  const inFlightId = options && typeof options.inFlightId === 'string' ? options.inFlightId : null
  const active = ledger.hidden.filter((entry) => {
    if (typeof entry.rerunId !== 'string') return true
    if (!completeIds.has(entry.rerunId)) return false
    if (inFlightId !== null && entry.rerunId === inFlightId) return false
    return true
  })
  const hiddenSeqs = new Set(active.map((entry) => entry.seq))
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const turnOf = turnIndex(events)
  const visibleTurns = new Set()
  for (const seq of folded.nodes) {
    if (hiddenSeqs.has(seq)) continue
    // System messages render no chat row: a turn whose only visible node is
    // its system prompt is an empty turn to the viewer.
    const event = bySeq.get(seq)
    if (event !== undefined && event.type === 'system/message') continue
    const turn = turnOf.get(seq)
    if (typeof turn === 'number') visibleTurns.add(turn)
  }
  const markerTurns = new Set(ledger.reruns.map((entry) => entry.carrierTurn).filter((turn) => typeof turn === 'number'))
  const out = []
  for (const turn of new Set(active.map((entry) => entry.turn))) {
    if (typeof turn !== 'number') continue
    if (visibleTurns.has(turn)) continue
    if (markerTurns.has(turn)) continue
    out.push(turn)
  }
  // Brackets-only turns own no surface node at all (the log keeps turn/step
  // brackets a replay left behind), yet the platform still draws their process
  // strip. The trailing turn may be a generation in flight, so it is never
  // touched; during an in-flight rerun the retired window is awaiting its
  // replacement and stays untouched too.
  if (inFlightId === null) {
    const surfaceTurns = new Set()
    for (const seq of folded.nodes) {
      const turn = turnOf.get(seq)
      if (typeof turn === 'number') surfaceTurns.add(turn)
    }
    let maxTurn = null
    for (const event of events) {
      if (event.type !== 'turn/start') continue
      const turn = event.data && event.data.turn
      if (typeof turn !== 'number') continue
      if (maxTurn === null || turn > maxTurn) maxTurn = turn
    }
    for (const event of events) {
      if (event.type !== 'turn/start') continue
      const turn = event.data && event.data.turn
      if (typeof turn !== 'number') continue
      if (surfaceTurns.has(turn) || markerTurns.has(turn) || turn === maxTurn) continue
      if (!out.includes(turn)) out.push(turn)
    }
  }
  return out.sort((left, right) => left - right)
}

/** Planner rejection with a machine code the HTTP layer forwards verbatim. */
export class RerunPlanError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RerunPlanError'
    this.code = code
  }
}

/**
 * Resolve one rerun target inside a log: the reply the button was pressed on.
 * @param events - complete contiguous raw event log.
 * @param request - `{ seq?, messageId? }`.
 * @returns the target assistant event.
 * @throws {RerunPlanError} with `not-rerunnable` when no unique target exists.
 */
function resolveTarget(events, request) {
  let targetSeq = typeof request.seq === 'number' ? request.seq : undefined
  if (targetSeq === undefined && typeof request.messageId === 'string' && request.messageId !== '') {
    for (const event of events) {
      if (messageIdOf(event) === request.messageId) {
        targetSeq = event.seq
        break
      }
    }
  }
  if (targetSeq === undefined) throw new RerunPlanError('not-rerunnable', 'no rerun target was found')
  const target = events.find((event) => event.seq === targetSeq)
  if (!target) throw new RerunPlanError('not-rerunnable', 'the target event does not exist')
  // A reply is the normal target. A turn that never produced a finalized reply has
  // none - the user stopped it, or it failed - so its prompt is the target instead.
  // planRerun then requires that prompt to be the turn's own live prompt before it
  // plans anything, so this widens what can be addressed, not what can be planned.
  if (target.type !== 'assistant/message' && target.type !== 'user/message') {
    throw new RerunPlanError('not-rerunnable', 'rerunning targets a model reply')
  }
  return target
}

/**
 * Plan one rerun: the target turn, the shadow window, the log range the replay
 * walks, and the prompt the regeneration re-sends.
 *
 * The window is `[the turn's own prompt .. the last surface node]` - the
 * complete remainder of the conversation in surface order. The prompt is what
 * the rerun re-sends; everything the turn produced and everything built on it
 * is shadowed now and replayed after the fresh answer lands.
 *
 * @param events - complete contiguous raw event log.
 * @param surfaceNodes - current surface seqs in model order.
 * @param request - `{ seq?, messageId? }` addressing a reply.
 * @returns the plan (without `rerunId`, which the caller mints).
 * @throws {RerunPlanError} with a stable code when the target cannot be planned.
 */
export function planRerun(events, surfaceNodes, request) {
  const nodeIndex = new Map(surfaceNodes.map((seq, index) => [seq, index]))
  const turnOf = turnIndex(events)
  const target = resolveTarget(events, request)
  if (!nodeIndex.has(target.seq)) {
    throw new RerunPlanError('already-retired', 'this reply is no longer on the current surface')
  }
  if (target.seq === surfaceNodes[0]) {
    throw new RerunPlanError('not-rerunnable', 'the system prompt head cannot be rerun')
  }
  const turn = turnOf.get(target.seq)
  if (typeof turn !== 'number') {
    throw new RerunPlanError('not-rerunnable', 'the reply does not belong to a turn')
  }
  const bySeq = eventIndex(events)
  const brackets = turnSpans(events)
  const revisions = replacementChains(events)
  const head = surfaceNodes[0]
  const resolved = resolveRerunPrompt(bySeq, nodeIndex, brackets, revisions, head, turn, target.seq)
  if (resolved.reason === 'no-prompt') {
    throw new RerunPlanError('not-rerunnable', 'the turn has no prompt to re-send')
  }
  if (resolved.reason === 'retired') {
    throw new RerunPlanError('already-retired', 'the turn prompt is no longer on the current surface')
  }
  if (resolved.reason === 'not-user') {
    throw new RerunPlanError('not-rerunnable', 'the turn prompt is not a user message')
  }
  if (resolved.reason === 'carrier') {
    throw new RerunPlanError('not-rerunnable', 'the turn prompt was replaced by a deletion or an earlier rerun; there is no prompt left to re-send')
  }
  if (resolved.reason === 'head') {
    throw new RerunPlanError('not-rerunnable', 'the system prompt head cannot be rerun')
  }
  const livePromptSeq = resolved.promptSeq
  // A prompt target is an address, never a licence. It is accepted only for a turn
  // that has no rerunnable reply of its own - the shape a user reaches by stopping a
  // turn, or by a turn that failed - and only when it IS the turn's live prompt.
  // Everything else is refused exactly as before: a turn that does have a reply
  // addresses that reply, and a shadowed prompt (or another turn's prompt) would
  // re-ask a question this turn never asked. The predicate is the advertisement's
  // own, so advertised and plannable cannot drift apart.
  if (target.type !== 'assistant/message') {
    const ownReply = rerunnableReplyOf({ bySeq, nodeIndex, turnOf, brackets, revisions, head }, events, turn)
    if (target.seq !== livePromptSeq || ownReply !== null) {
      throw new RerunPlanError('not-rerunnable', 'rerunning targets a model reply')
    }
  }
  const span = resolved.span
  const promptEvent = bySeq.get(livePromptSeq)
  const slotWindow = surfaceNodes.slice(nodeIndex.get(livePromptSeq))
  if (slotWindow.length === 0 || slotWindow[0] !== livePromptSeq) {
    throw new RerunPlanError('not-rerunnable', 'the prompt does not open a rerun window')
  }
  // 单一来源：窗口就是「提示词槽位到表面末尾」这一段**表面**节点，按表面顺序。
  // 宿主的 replace 按表面位置解析（`indexOf(startSeq)`..`indexOf(endSeq)`），所以
  // 区间端点取这段的首尾即可；区间覆盖的正是这整段，不会多也不会少。
  const shadowed = slotWindow
  // 窗口里若站着一条 edit 载体（它占着提示词的槽位，正文是新文本），把它顶掉的原消息
  // 也一并退役：否则界面在 rerun 期间会把原文重新渲染出来（“回复数字1”闪回）。
  // 只加进 `retired`（写进 sourceEventSeqs 让客户端一起隐藏），不加进 `shadowed`
  // （重放不复制它，否则提示词会出现两份）。
  const replacements = foldSurface(events).replacements
  const carrierTargets = new Map()
  for (const replacement of replacements) carrierTargets.set(replacement.seq, replacement.shadowed)
  const retired = new Set(shadowed)
  for (const seq of shadowed) {
    const targets = carrierTargets.get(seq)
    if (targets === undefined) continue
    for (const target of targets) retired.add(target)
  }
  // 只有**提示词槽位上那条载体**被遮蔽时会让别人重新露出来：它就是 edit 载体，
  // 它的替换目标（原文）会在窗口盖掉它的一瞬回到表面。只把这**一跳**的目标交出去
  // 给客户端做乐观隐藏；多跳链上的目标属于别的轮次，隐藏它们会把界面清空。
  const restored = carrierTargets.get(shadowed[0]) ?? []
  const retiredList = [...retired].sort((left, right) => left - right)
  const windowLo = retiredList[0]
  const windowHi = retiredList[retiredList.length - 1]
  if (promptEvent.data && Array.isArray(promptEvent.data.content)) {
    const files = promptEvent.data.content.filter((block) => block && block.type === 'file')
    if (files.length > 0) {
      throw new RerunPlanError('attachments-unsupported', 'the turn prompt carries file attachments, which a rerun cannot re-admit yet')
    }
  }
  // The replay walks the tail AFTER the rerun turn: the shadowed window is
  // [the prompt .. the last surface node], but the rerun turn's own reply is
  // replaced by the fresh answer, not replayed - only the later turns come
  // back. When the prompt never lands (admission failed), the walk falls back
  // to the rerun turn's own `turn/start`, so the copies reproduce the whole
  // window and the context keeps its content.
  let logTo = windowHi
  for (let seq = windowHi + 1; ; seq += 1) {
    const event = bySeq.get(seq)
    if (event === undefined) break
    if (isSurfaceEvent(event)) break
    logTo = seq
    if (event.type === 'turn/end') break
  }
  const spans = turnSpans(events)
  const spanIndex = spans.findIndex((entry) => entry.turn === turn)
  const nextSpan = spanIndex >= 0 ? spans[spanIndex + 1] : undefined
  const replayFrom = nextSpan && nextSpan.startSeq <= logTo ? nextSpan.startSeq : null
  const parts = readPromptParts(promptEvent)
  return {
    turn,
    targetSeq: target.seq,
    promptSeq: livePromptSeq,
    // 宿主按**表面位置**遮蔽：range 的两个端点必须本身在表面上，区间内（表面顺序）
    // 的节点被一起替换。所以端点取窗口的首尾表面节点，而不是 seq 最小/最大——edit
    // 载体 seq 靠后但槽位在前，拿 seq 当端点会被宿主拒绝（`start seq 13 not found`）。
    startSeq: shadowed[0],
    endSeq: shadowed[shadowed.length - 1],
    shadowed,
    retired: retiredList,
    // 客户端在生成期间额外隐藏的行：只含“提示词槽位载体”的直接替换目标。
    restored,
    // The seq where the replay's copies start in the normal path - the next
    // turn's own bracket - and the fallback start (the rerun turn's bracket)
    // for the failed-admission replay. `rerunTurnEnd` closes the rerun turn;
    // its surface nodes are retired without copies.
    replayFrom,
    logFrom: span.startSeq,
    logTo,
    rerunTurnEnd: span.endSeq,
    prompt: parts,
  }
}

/**
 * The silent carrier of the shadow step.
 *
 * Two properties are mandatory, and only one shape has both: the carrier must
 * be a surface event whose `sourceEventSeqs` cover the shadowed window
 * completely, and it must leave no message the model can read. That shape is a
 * turn-free `user/message` carrying no READABLE text:
 *
 *   - the format reads a `user/message` with no open turn and no open step at
 *     all. Every other surface type needs one: `system/message` and
 *     `developer/message` are step events (`requireStep`), `assistant/message`
 *     goes through the same step check, and a replacement `tool/result` needs
 *     an open turn. So a carrier of any other type must open a turn - and a
 *     turn opened just to hold bookkeeping is exactly what shows up on screen
 *     as an empty "completed" strip and as a hole in the trajectory numbering
 *     (0.1.14-0.1.25). The agent loop's process-local turn counter would also
 *     have to be re-pointed at it (the 0.1.0/0.1.1 corruption, see README).
 *
 *   - "no readable text" is host-dependent, and that is measured rather than
 *     assumed: an EMPTY content list is only safe where the adapter in play
 *     drops a user message whose converted content is nothing.
 *     `dsh-llm-deepseek` always does (`role === "user" && content.length ===
 *     0`); `@deepseek-ai/dsh-llm-pi-ai` only where the local hand patch named
 *     `dsh-delete-turn:skip-empty-user` is present (upstream has not added the
 *     skip yet). Unpatched, pi-ai maps `content: []` to
 *     `{ role: 'user', content: '' }` and the provider refuses the whole
 *     request: HTTP 400 `user message must have content`, which aborts the
 *     turn (observed 2026-10-07 in the DSH desktop app, whose bundled runtime
 *     carries no patch, while the npx cache copy the web host loads does).
 *     The fallback is ONE ZERO-WIDTH SPACE, the shape dsh-delete-turn ships
 *     for the identical reason: it is invisible to the user, costs a few
 *     heuristic tokens, and every measured provider accepts it. A non-empty
 *     *readable* marker text is still out of the question - the model quoted
 *     it back at 0.1.13 - and nothing at all is not: an empty string is the
 *     one shape the provider rejects.
 */
const CARRIER_SOURCE_KIND = `plugin:${PLUGIN_ID}`

/**
 * The one adapter line that makes an empty carrier safe.
 *
 * `dsh-llm-pi-ai` drops a user message whose converted content is empty under
 * this marker (the official DeepSeek adapter already does it natively). Its
 * absence - a different build, an upstream release - is "not proven", and an
 * unproven host must never write an empty carrier.
 */
export const ADAPTER_PATCH_MARKER = 'dsh-delete-turn:skip-empty-user'

/** The one invisible character the fallback carrier carries. */
export const CARRIER_ZWSP = '\u200b'

/**
 * Pure decision shared by the probe and its tests: does this adapter source
 * carry the line that drops a user message whose content converts to nothing?
 * Anything that is not a string - an unreadable file, a missing package - is no
 * proof.
 *
 * @param adapterSource - the text of `@deepseek-ai/dsh-llm-pi-ai`'s entry file.
 * @returns true only when the skip is provably present.
 */
export function adapterSourceDropsEmptyUserContent(adapterSource) {
  return typeof adapterSource === 'string' && adapterSource.includes(ADAPTER_PATCH_MARKER)
}

/**
 * Pure carrier content for a host that does (or does not) prove the drop.
 *
 * @param dropsEmptyUserContent - the probe's verdict; anything but `true` fails
 *   closed to the carrier every provider accepts.
 * @returns the `content` array of the shadow carrier.
 */
export function silentCarrierContent(dropsEmptyUserContent) {
  return dropsEmptyUserContent === true ? [] : [{ type: 'text', text: CARRIER_ZWSP }]
}

/**
 * The provider a session's last model request used, from its own log. The
 * carrier shape follows the ADAPTER behind that provider, so the verdict has to
 * be per session rather than once at load.
 *
 * @param events - the session's committed events.
 * @returns the provider id, or null when the log does not name one.
 */
export function providerOf(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (event.type === 'model/selection' && typeof data.provider === 'string' && data.provider !== '') return data.provider
    const header = data.header
    const config = header !== null && typeof header === 'object' ? header.config : null
    if (event.type === 'request/header' && config !== null && typeof config === 'object' && typeof config.provider === 'string' && config.provider !== '') {
      return config.provider
    }
  }
  return null
}

/**
 * Whether the adapter serving `provider` drops an empty user message before the
 * wire. The DeepSeek adapter does it natively (its converter skips
 * `role === "user" | "assistant"` with no content) and is the one adapter whose
 * extension hooks include `prepareExtensions`; pi-ai carries the same
 * `resolveImageAccess` but no `prepareExtensions`.
 *
 * @param ctx - plugin context, for the `llm` registry.
 * @param provider - provider id from the session log.
 * @returns true only when the adapter in play is the proven one.
 */
export function adapterDropsEmptyUserContentFor(ctx, provider) {
  if (typeof provider !== 'string' || provider === '') return false
  try {
    const llm = ctx.get('llm')
    const adapters = llm === null || llm === undefined ? null : llm.adapters
    if (adapters === null || adapters === undefined || typeof adapters.get !== 'function') return false
    const entry = adapters.get(provider)
    const adapter = entry === null || entry === undefined ? null : entry.adapter
    return adapter !== null && adapter !== undefined && typeof adapter.prepareExtensions === 'function'
  } catch {
    return false
  }
}

/**
 * The carrier verdict for one session: the adapter in play first, the load-time
 * pi-ai proof as the fallback.
 *
 * @param ctx - plugin context.
 * @param events - the session's committed events.
 * @returns true when the empty carrier is safe for this session.
 */
export function dropsEmptyUserContentFor(ctx, events) {
  if (adapterDropsEmptyUserContentFor(ctx, providerOf(events))) return true
  return ADAPTER_DROPS_EMPTY_USER_CONTENT
}

/**
 * Resolve the one adapter this plugin can prove the drop for - the pi-ai build
 * the running host itself would load - and read the mark. Any failure (package
 * absent, file unreadable, resolution refused) is "not proven" and yields the
 * safe carrier; see {@link ADAPTER_DROPS_EMPTY_USER_CONTENT} for why a global
 * probe may never be optimistic.
 *
 * @returns true when the installed adapter text carries the skip.
 */
export function probeAdapterDropsEmptyUserContent() {
  try {
    const entry = process.argv[1]
    const require = createRequire(entry ?? import.meta.url)
    const resolved = require.resolve('@deepseek-ai/dsh-llm-pi-ai', { paths: entry ? [dirname(entry)] : [] })
    return adapterSourceDropsEmptyUserContent(readFileSync(resolved, 'utf8'))
  } catch {
    return false
  }
}

/**
 * The carrier shape this process writes, decided ONCE at load.
 *
 * Why one decision and not one per request: the adapter in play depends on the
 * session's provider, so a profile holding both a DeepSeek-adapter provider and
 * an unpatched pi-ai one would write an empty carrier for the latter and break
 * it. The empty carrier is therefore unlocked only where the installed pi-ai
 * build proves it skips empty user content, and the conservative zero-width
 * carrier is the default everywhere else.
 */
export const ADAPTER_DROPS_EMPTY_USER_CONTENT = probeAdapterDropsEmptyUserContent()

/**
 * Build the write of the shadow step: one silent carrier replacement over the
 * whole window, appended without any turn bracket.
 *
 * @param plan - the planned window.
 * @param rerunId - the operation identity the recovery path keys on.
 * @param promptRequestId - the `rpcId` the regenerated prompt will carry.
 * @param dropsEmptyUserContent - whether the installed adapter is proven to
 *   drop a user message with empty content. Defaults to the load-time probe;
 *   injectable so the shape is testable without this machine's adapter cache.
 * @returns a one-element `{ type, data }` list for `session.append`.
 */
/**
 * Normalize a shadowed-seq list to the shape the host's contract demands.
 *
 * `assertSourceEventReferences` requires a non-empty array of non-negative safe
 * integers, no duplicates, every entry earlier than the citing event. A list that
 * is nested (a range written as a pair), holds a non-number, or repeats a seq makes
 * the whole event unadoptable: the host's strict readers (`adoptSessionEvent`,
 * `snapshotSessionEvent`, `foldSurface`) reject it outright, so a log carrying one
 * can only be opened by the lenient path.
 *
 * @param shadowed - candidate list from a plan or a recovered record.
 * @returns a flat, ascending, de-duplicated list of seqs.
 */
export function normalizeShadowed(shadowed) {
  const flat = []
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const inner of value) visit(inner)
      return
    }
    // 只认真正的数字：`Number(null)` 是 0，而 0 在 0 基日志里是个合法 seq，
    // 用 Number() 强转等于往引用列表里塞一条假引用。
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return
    flat.push(value)
  }
  visit(shadowed)
  return [...new Set(flat)].sort((a, b) => a - b)
}

export function buildShadowWrites(
  plan,
  rerunId,
  promptRequestId,
  dropsEmptyUserContent = ADAPTER_DROPS_EMPTY_USER_CONTENT,
) {
  return [
    {
      type: 'user/message',
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      // 写入前规范化：嵌套数组/重复项/非整数都会让宿主的严格校验器拒绝整条事件。
      // 引用 = 将要退役的全部事件：窗口里的表面节点 + 被 edit 载体顶掉的原消息
      // （客户端据此把原文行一起隐藏，不会在 rerun 期间闪回旧提示词）。
      // 重放用的是 foldSurface 算出的真实遮蔽槽位，不读这个列表，所以多出来的
      // 原消息不会被复制第二遍。
      sourceEventSeqs: normalizeShadowed(plan.retired ?? plan.shadowed),
      data: {
        id: randomUUID(),
        role: 'user',
        content: silentCarrierContent(dropsEmptyUserContent),
        source: {
          kind: CARRIER_SOURCE_KIND,
          rerunBy: PLUGIN_ID,
          rerunId,
          promptRequestId,
          promptSeq: plan.promptSeq,
          turn: plan.turn,
          replayFrom: plan.replayFrom,
          logFrom: plan.logFrom,
          logTo: plan.logTo,
          rerunTurnEnd: plan.rerunTurnEnd,
        },
      },
    },
  ]
}

/** Source marker shared by every event a replay appends. */
function replaySource(source, rerunId, originalSeq) {
  return {
    ...(source && typeof source === 'object' ? source : {}),
    rerunBy: PLUGIN_ID,
    rerunId,
    originalSeq,
  }
}

/**
 * The edit-turn record type whose text/reasoning blocks this replay carries.
 *
 * edit-turn's patches are projections over the original assistant message: a
 * patch record names seq + blockIndex, and the model's copy is rewritten when
 * the session folds. A rerun that copies that later turn would otherwise copy
 * the recorded (pre-edit) content and silently drop the user's edit. Reading the
 * record here and applying it to the copy keeps both plugins usable in either
 * order: rerun an earlier turn and the edits on the turns it preserves travel
 * with them.
 *
 * This is a read-only cross-plugin contract. It never throws: a malformed or
 * future record is skipped, exactly as a projection would skip it.
 */
export const EDIT_TURN_PATCH_TYPE = 'plugin:dsh-edit-turn/patch'

const EDIT_BLOCK_TYPES = {
  text: ['text'],
  reasoning: ['reasoning', 'thinking'],
}

/**
 * Latest edit-turn patch per (seq, blockIndex) in the log.
 * @param events - complete event log.
 * @returns `Map<seq, Map<blockIndex, { kind, text }>>`.
 */
export function editPatchesOf(events) {
  const out = new Map()
  for (const event of events) {
    if (!event || event.type !== EDIT_TURN_PATCH_TYPE) continue
    const data = event.data
    if (!data || data.version !== 1 || !Array.isArray(data.targets)) continue
    for (const target of data.targets) {
      if (!target || typeof target !== 'object') continue
      const seq = target.seq
      const blockIndex = target.blockIndex
      if (!Number.isSafeInteger(seq) || seq < 0) continue
      if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) continue
      if (target.kind !== 'text' && target.kind !== 'reasoning') continue
      if (typeof target.text !== 'string') continue
      let byBlock = out.get(seq)
      if (byBlock === undefined) {
        byBlock = new Map()
        out.set(seq, byBlock)
      }
      byBlock.set(blockIndex, { kind: target.kind, text: target.text })
    }
  }
  return out
}

/**
 * Apply edit-turn patches to one recorded assistant message's content.
 *
 * The block indices address the recorded content, so this runs before the
 * replay filters unhealthy tool calls; a patch aimed at a tool-call block is
 * skipped, never invented. Reasoning text drops its signature for the same
 * reason edit-turn's projection does: the signature signs the old text.
 *
 * @param content - the recorded block array.
 * @param patches - the block map for this seq, if any.
 * @returns a patched copy (the recorded array is never mutated).
 */
export function applyEditPatches(content, patches) {
  const blocks = Array.isArray(content) ? content.slice() : []
  if (!(patches instanceof Map) || patches.size === 0) return blocks
  for (const [index, patch] of patches) {
    const block = blocks[index]
    if (!block || typeof block !== 'object') continue
    const accepted = EDIT_BLOCK_TYPES[patch.kind]
    if (!accepted || !accepted.includes(block.type)) continue
    if (typeof block.text !== 'string') continue
    const next = { ...block, text: patch.text }
    if (patch.kind === 'reasoning') {
      delete next.signature
      delete next.thinkingSignature
    }
    blocks[index] = next
  }
  return blocks
}

/**
 * Build the replay writes for one rerun's shadowed log range.
 *
 * Every shadowed event after the prompt is copied verbatim except for:
 * fresh turn numbers (the format requires them contiguous), fresh message
 * ids, remapped `sourceEventSeqs` on tool results, dropped usage numbers and
 * embedded streams, and the replay marker in each message source. System
 * messages are skipped - the system prompt is loop-owned machinery that
 * reconciles itself on the next request. Log-only records (attempts, retries,
 * splices, title/request bookkeeping) are skipped too: they describe the
 * original run, not the conversation.
 *
 * Tool calls are copied only as complete pairs. A call whose result never
 * landed (an interrupted turn) is dropped along with its advertisement in the
 * copied assistant content, because the format refuses a turn that closes with
 * an unresolved call. The inverse repair shape - a `TOOL_NOT_STARTED` result
 * with no call event - is copied as-is and keeps its absent
 * `sourceEventSeqs`: the validator accepts that repair only without one.
 *
 * @param events - complete contiguous raw event log.
 * @param plan - the planned window (`logFrom`..`logTo`).
 * @param baseTurn - the first turn number the replay may use.
 * @param rerunId - the operation identity.
 * @param startSeq - the seq the first write will land at (all writes are
 *   appended back to back, so each predicted seq is `startSeq` + its offset).
 * @param promptCopied - whether the prompt itself is part of the replay
 *   (admission failed); when false the walk skips the prompt event.
 * @returns an ordered `{ type, data, surfaceOp? }` write list.
 */
export function buildReplayWrites(events, plan, baseTurn, rerunId, startSeq, promptCopied) {
  // Replay EXACTLY the surface nodes the rerun shadowed - never the raw log
  // range. After earlier reruns the range can contain retired originals (and
  // retired replacement carriers) that are no longer on the surface; copying
  // them would resurrect content the conversation no longer has in its context
  // and grow a duplicate history with every chained rerun. Log-only companions
  // (turn/step brackets, tool calls) are included only for turns that still
  // own a shadowed node.
  const shadowedSet = new Set(plan.shadowed)
  const editPatches = editPatchesOf(events)
  const turnOf = turnIndex(events)
  // A replacement carrier (an edit rewriting a turn's prompt) is appended AFTER
  // the turn closed, so the bracket walk has no turn for it. Its slot belongs to
  // the original it replaced: follow the chain to the original and read ITS turn.
  const carrierTargets = new Map()
  for (const replacement of foldSurface(events).replacements) carrierTargets.set(replacement.seq, replacement.shadowed)
  const turnFor = (seq) => {
    const own = turnOf.get(seq)
    if (typeof own === 'number') return own
    const seen = new Set([seq])
    let queue = [...(carrierTargets.get(seq) ?? [])]
    while (queue.length > 0) {
      const next = queue.shift()
      if (seen.has(next)) continue
      seen.add(next)
      const turn = turnOf.get(next)
      if (typeof turn === 'number') return turn
      queue = queue.concat(carrierTargets.get(next) ?? [])
    }
    return undefined
  }
  const shadowedTurns = new Set()
  for (const seq of plan.shadowed) {
    const turn = turnFor(seq)
    if (typeof turn === 'number') shadowedTurns.add(turn)
  }
  // 按**表面顺序**重放。表面顺序与日志顺序不是一回事：替换事件占的是被替换节点的
  // 槽位，它的 seq 却更大（edit 把第 2 轮提问改在 seq 33，而它那条回复是 seq 30），
  // 按日志顺序复制会把「回复数字4」排到它自己那条回复的后面，模型看到的消息顺序就
  // 变了。这里按 turn → 轮级消息（user）→ step → step 内消息（assistant/tool）
  // 的槽位顺序排列，括号事件取原日志里的那一条（没有就合成一条）。
  const bySeq = eventIndex(events)
  // Which turns the replay copies: the rerun turn's own content is replaced by the
  // fresh answer, so the normal path starts at the NEXT turn; when the prompt never
  // landed (fallback) the whole window, rerun turn included, is copied. A caller
  // that hands us a trimmed plan without `turn` (the replay task re-reads it from
  // the carrier) still works: the walk start names the first copied turn.
  const rerunTurn = typeof plan.turn === 'number' ? plan.turn : null
  const walkTurn = typeof plan.logFrom === 'number' ? turnOf.get(plan.logFrom) : undefined
  const copyFromTurn =
    rerunTurn !== null
      ? promptCopied === true
        ? rerunTurn
        : rerunTurn + 1
      : typeof walkTurn === 'number'
        ? walkTurn
        : -Infinity
  // Where each surface event sits in the log's bracket tree: a user message written
  // inside a step belongs to that step; a replacement carrier appended after the
  // turn closed belongs to the turn (it stands in a slot inside it).
  const placement = new Map()
  {
    let openTurn = null
    let openStep = null
    for (const event of events) {
      if (event.type === 'turn/start') {
        openTurn = event.data.turn
        openStep = null
        continue
      }
      if (event.type === 'turn/end') {
        openTurn = null
        openStep = null
        continue
      }
      if (event.type === 'step/start') {
        openStep = event.data.step
        continue
      }
      if (event.type === 'step/end') {
        openStep = null
        continue
      }
      if (!isSurfaceEvent(event)) continue
      placement.set(event.seq, { turn: openTurn, step: openStep })
    }
  }
  const placeOf = (seq) => {
    const placed = placement.get(seq)
    if (placed !== undefined && typeof placed.turn === 'number') return placed
    return { turn: turnFor(seq), step: null }
  }
  const buckets = new Map()
  for (const seq of plan.shadowed) {
    const event = bySeq.get(seq)
    if (event === undefined) continue
    const place = placeOf(seq)
    if (typeof place.turn !== 'number' || place.turn < copyFromTurn) continue
    let bucket = buckets.get(place.turn)
    if (bucket === undefined) {
      bucket = { level: [], steps: new Map() }
      buckets.set(place.turn, bucket)
    }
    if (place.step === null) {
      bucket.level.push(event)
    } else {
      const list = bucket.steps.get(place.step)
      if (list === undefined) bucket.steps.set(place.step, [event])
      else list.push(event)
    }
  }
  const bracketOf = (type, turn, step) =>
    events.find(
      (event) =>
        event.type === type &&
        event.data !== null &&
        event.data !== undefined &&
        event.data.turn === turn &&
        (step === undefined || event.data.step === step),
    )
  const callIdsOf = (turn, step) =>
    events.filter(
      (event) =>
        event.type === 'tool/call' &&
        event.data !== null &&
        event.data !== undefined &&
        event.data.turn === turn &&
        event.data.step === step,
    )
  const pushWithCalls = (event, turn) => {
    range.push(event)
    if (event.type !== 'assistant/message') return
    const step = event.data !== null && event.data !== undefined && typeof event.data.step === 'number' ? event.data.step : null
    if (step === null) return
    for (const call of callIdsOf(turn, step)) if (!range.includes(call)) range.push(call)
  }
  const range = []
  for (const turn of [...buckets.keys()].sort((left, right) => left - right)) {
    const bucket = buckets.get(turn)
    range.push(bracketOf('turn/start', turn) ?? { type: 'turn/start', data: { turn } })
    for (const event of bucket.level) pushWithCalls(event, turn)
    for (const step of [...bucket.steps.keys()].sort((left, right) => left - right)) {
      range.push(bracketOf('step/start', turn, step) ?? { type: 'step/start', data: { turn, step } })
      for (const event of bucket.steps.get(step)) pushWithCalls(event, turn)
      range.push(bracketOf('step/end', turn, step) ?? { type: 'step/end', data: { turn, step } })
    }
    range.push(bracketOf('turn/end', turn) ?? { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  // Tool pairing facts for the whole range, so assistant content can be
  // corrected before anything is written.
  const calledIds = new Set()
  const resultIds = new Set()
  const repairIds = new Set()
  for (const event of range) {
    if (event.type === 'tool/call') calledIds.add(event.data.callId)
    else if (event.type === 'tool/result') {
      resultIds.add(event.data.message && event.data.message.source ? event.data.message.source.callId : event.data.callId)
      const error = event.data.error
      if (error && error.name === 'ToolNotStartedError' && error.code === 'TOOL_NOT_STARTED' && event.sourceEventSeqs === undefined) {
        repairIds.add(event.data.message && event.data.message.source ? event.data.message.source.callId : event.data.callId)
      }
    }
  }
  const healthyIds = new Set()
  for (const id of calledIds) if (resultIds.has(id)) healthyIds.add(id)
  for (const id of repairIds) if (!calledIds.has(id)) healthyIds.add(id)
  const pairedResultIds = new Set()
  for (const id of calledIds) if (resultIds.has(id)) pairedResultIds.add(id)
  for (const id of repairIds) if (!calledIds.has(id)) pairedResultIds.add(id)

  const writes = []
  let predicted = startSeq
  let nextTurn = baseTurn
  const turnMap = new Map()
  const assistantSeqById = new Map()
  let lastAssistantSeq = null
  const seqOf = () => {
    const seq = predicted
    predicted += 1
    return seq
  }
  for (const event of range) {
    const data = event.data || {}
    if (event.type === 'turn/start') {
      turnMap.set(data.turn, nextTurn)
      writes.push({ type: 'turn/start', data: { turn: nextTurn } })
      seqOf()
      continue
    }
    if (event.type === 'turn/end') {
      writes.push({ type: 'turn/end', data: { turn: turnMap.get(data.turn), reason: data.reason } })
      seqOf()
      nextTurn += 1
      continue
    }
    if (event.type === 'step/start' || event.type === 'step/end') {
      writes.push({ type: event.type, data: { turn: turnMap.get(data.turn), step: data.step } })
      seqOf()
      continue
    }
    if (event.type === 'user/message') {
      if (event.seq === plan.promptSeq && promptCopied !== true) continue
      // This plugin's own carriers are bookkeeping, not conversation: a later
      // rerun's window can contain one (it stands where a retired prompt was),
      // and copying it would resurrect an empty user node whose content no
      // adapter ever sends. Retire it without a copy - the same treatment
      // legacy system carriers already get by type.
      if (isRerunCarrier(event)) continue
      writes.push({
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          id: randomUUID(),
          role: 'user',
          content: data.content,
          source: replaySource(data.source, rerunId, event.seq),
        },
      })
      seqOf()
      continue
    }
    if (event.type === 'assistant/message') {
      const message = data.message || {}
      const source = { ...(message.source || {}) }
      delete source.replayState
      const content = applyEditPatches(message.content, editPatches.get(event.seq))
        .filter((block) => !(block && block.type === 'tool-call' && !healthyIds.has(block.id)))
      writes.push({
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: turnMap.get(data.turn),
          step: data.step,
          message: {
            id: randomUUID(),
            role: 'assistant',
            content,
            source: replaySource(source, rerunId, event.seq),
          },
          stream: [],
          ...(data.interrupted === true ? { interrupted: true } : {}),
        },
      })
      assistantSeqById.set(event.seq, predicted)
      lastAssistantSeq = predicted
      seqOf()
      continue
    }
    if (event.type === 'tool/call') {
      if (!pairedResultIds.has(data.callId)) continue
      writes.push({
        type: 'tool/call',
        data: { turn: turnMap.get(data.turn), step: data.step, callId: data.callId, name: data.name, arguments: data.arguments },
      })
      seqOf()
      continue
    }
    if (event.type === 'tool/result') {
      const callId = data.message && data.message.source ? data.message.source.callId : data.callId
      if (!pairedResultIds.has(callId)) continue
      const message = data.message
      const source = replaySource(message && message.source, rerunId, event.seq)
      // The TOOL_NOT_STARTED repair is accepted only without sourceEventSeqs;
      // ordinary results remap theirs onto the copied assistant message.
      let sourceEventSeqs
      if (!repairIds.has(callId)) {
        const remapped = Array.isArray(event.sourceEventSeqs)
          ? event.sourceEventSeqs.map((seq) => assistantSeqById.get(seq)).filter((seq) => typeof seq === 'number')
          : []
        if (remapped.length > 0) sourceEventSeqs = remapped
        else if (typeof lastAssistantSeq === 'number') sourceEventSeqs = [lastAssistantSeq]
      }
      const originalMessage = message || {}
      const rest = { ...originalMessage }
      delete rest.id
      delete rest.content
      delete rest.source
      // The interrupted-repair carrier must keep its contract-shaped id
      // (`interrupted-tool-result-<callId>-<n>`): the validator refuses a
      // repair whose id does not match, and a random id breaks it. The suffix
      // is the copy's own predicted seq, so the identity stays self-describing.
      const messageId = repairIds.has(callId) ? `interrupted-tool-result-${callId}-${predicted}` : randomUUID()
      writes.push({
        type: 'tool/result',
        surfaceOp: 'append',
        ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }),
        data: {
          turn: turnMap.get(data.turn),
          step: data.step,
          message: {
            // The message shape travels verbatim (v4's first-class tool role
            // keeps its `toolCallId` and bare content blocks); only the id and
            // the source attribution are ours.
            ...rest,
            id: messageId,
            content: originalMessage.content ?? [],
            source,
          },
          ...(data.error === undefined ? {} : { error: data.error }),
          ...(data.meta === undefined ? {} : { meta: data.meta }),
        },
      })
      seqOf()
      continue
    }
    // system/message and every log-only record are skipped on purpose.
  }
  return writes
}

/**
 * The first live reply of `turn` that can itself be rerun, or null.
 *
 * This is the predicate the advertisement uses for a reply, factored out so
 * `planRerun` can ask the identical question when it decides whether a prompt may
 * be addressed. Advertising and planning must not drift apart: an entry offered
 * for a turn whose reply is rerunnable would otherwise be refused on click.
 *
 * @param context - `{ bySeq, nodeIndex, brackets, revisions, head }` as prepared by the caller.
 * @param events - complete contiguous raw event log.
 * @param turn - the turn whose reply is asked about.
 * @returns the assistant event, or null when the turn has none that can be rerun.
 */
function rerunnableReplyOf(context, events, turn) {
  const { bySeq, nodeIndex, brackets, revisions, head } = context
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    if (!nodeIndex.has(event.seq)) continue
    if (event.seq === head) continue
    if (context.turnOf.get(event.seq) !== turn) continue
    if (resolveRerunPrompt(bySeq, nodeIndex, brackets, revisions, head, turn, event.seq).reason !== null) continue
    return event
  }
  return null
}

/**
 * Every model reply that can currently be rerun.
 * @param events - complete contiguous raw event log.
 * @param surfaceNodes - current surface seqs in model order.
 * @returns one entry per live reply, in conversation order.
 */
export function rerunnableReplies(events, surfaceNodes) {
  const nodeIndex = new Map(surfaceNodes.map((seq, index) => [seq, index]))
  const turnOf = turnIndex(events)
  const brackets = turnSpans(events)
  const revisions = replacementChains(events)
  const bySeq = eventIndex(events)
  const head = surfaceNodes[0]
  const out = []
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    if (!nodeIndex.has(event.seq)) continue
    if (event.seq === head) continue
    const turn = turnOf.get(event.seq)
    // Advertised here means plannable there: this is the SAME resolution
    // `planRerun` runs, so a reply whose prompt is gone - or whose prompt's
    // replacement chain lands on a non-user node such as dsh-delete-turn's
    // carrier - is left out instead of being offered as a button that can only
    // answer "this reply cannot be rerun".
    if (typeof turn !== 'number') continue
    // Advertised means "this turn has an O": a message whose blocks carry
    // nothing readable is not model output, so it is not a turn a rerun can be
    // addressed at (the plugin's own silent carrier is the case that reaches
    // here; the chain rule below also refuses it as a prompt).
    if (!hasReadableContent(event.data && event.data.message ? event.data.message.content : null)) continue
    if (resolveRerunPrompt(bySeq, nodeIndex, brackets, revisions, head, turn, event.seq).reason !== null) continue
    out.push({
      seq: event.seq,
      turn,
      messageId: messageIdOf(event) ?? null,
    })
  }
  // A turn whose reply never finalized has no answer to replace, but it still has
  // something worth restarting: its prompt. Addressing the prompt re-sends it, which
  // is what "run this again" means when there is no reply. It is also the only way
  // such a turn gets a button at all - the browser half finds a row's target by its
  // turn number, so a turn missing from this list offers nothing on the prompt row
  // and nothing on the answer strip. Only turns with no reply of their own are added,
  // so an existing row's target never moves, and the same resolveRerunPrompt decides
  // both sides (the 0.1.24 invariant: advertised means plannable).
  const addressed = new Set(out.map((entry) => entry.turn))
  for (const event of events) {
    if (event.type !== 'user/message') continue
    if (!nodeIndex.has(event.seq)) continue
    if (event.seq === head) continue
    const turn = turnOf.get(event.seq)
    if (typeof turn !== 'number' || addressed.has(turn)) continue
    const resolved = resolveRerunPrompt(bySeq, nodeIndex, brackets, revisions, head, turn, event.seq)
    if (resolved.reason !== null) continue
    // Only the turn's own live prompt addresses its turn; a shadowed copy does not.
    if (resolved.promptSeq !== event.seq) continue
    addressed.add(turn)
    out.push({ seq: event.seq, turn, messageId: null })
  }
  return out
}

// ---------------------------------------------------------------------------
// host service plumbing
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}

// A session id travels in two spellings: the raw uuid and `session-<uuid>`.
function idVariants(sessionId) {
  const out = new Set([sessionId])
  if (sessionId.startsWith('session-')) out.add(sessionId.slice('session-'.length))
  else out.add(`session-${sessionId}`)
  return [...out]
}

function findLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function') return undefined
  for (const variant of idVariants(sessionId)) {
    const found = sessions.get(variant)
    if (found) return found
  }
  return undefined
}

// Resolve the live Agent (and its Session) through the official controller -
// the same path the web UI uses, which resumes a cold session on the way.
// Always returns `{ agent?, session }`: `agent` is present only when the
// controller resolved one (the loop object exposes `whenIdle` and the idle
// turn counter the replay syncs); a bare live session is the fallback.
async function resolveAgent(ctx, sessionId) {
  const controller = ctx.get('sessionController')
  if (controller && typeof controller.resolveAgent === 'function') {
    try {
      const result = await controller.resolveAgent(sessionId)
      if (result && result.agent && result.agent.session) return { agent: result.agent, session: result.agent.session }
    } catch {
      // fall through to the live-store lookup
    }
  }
  const live = findLiveSession(ctx, sessionId)
  if (live) return { session: live }
  return undefined
}

function eventsFromLive(session) {
  if (session && typeof session.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    } catch {
      // fall through to the query service
    }
  }
  return undefined
}

// Live-preferred read through the public query service; the live session's own
// snapshot is the fallback when the service is absent.
async function readEvents(ctx, sessionId) {
  // 打开着的会话先读它自己的内存快照：`snapshotEvents()` 是 O(1) 的引用，
  // 而 `readSession` 会把整份日志重新解码一遍（大会话实测几十秒）。
  // 面板可见时宿主一定持有这个 session，所以这是最常走的路径。
  const live = findLiveSession(ctx, sessionId)
  const fromLive = eventsFromLive(live)
  if (Array.isArray(fromLive) && fromLive.length > 0) return fromLive
  const query = ctx.get('sessionQuery')
  if (query && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId)
      if (snapshot && Array.isArray(snapshot.events)) return snapshot.events
    } catch {
      // fall through to the live snapshot
    }
  }
  return eventsFromLive(live) ?? null
}

function surfaceOf(ctx, sessionId, events) {
  const live = findLiveSession(ctx, sessionId)
  const nodes = live && live.surface && Array.isArray(live.surface.nodes) ? live.surface.nodes : undefined
  return nodes ?? foldSurface(events).nodes
}

// The append is committed in memory the moment `session.append` returns; the
// persistence writer buffers asynchronously. Await the official durability
// checkpoint so a reload or a DSH restart still sees the write.
async function flushSession(ctx, session) {
  const errors = []
  const sessions = ctx.get('sessions')
  if (sessions && typeof sessions.flush === 'function') {
    try {
      await Promise.race([sessions.flush(session), new Promise((resolve) => setTimeout(resolve, FLUSH_DEADLINE_MS))])
      return { flushed: true }
    } catch (error) {
      errors.push(String((error && error.message) || error))
    }
  } else {
    errors.push('sessions.flush unavailable')
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence && typeof persistence.flush === 'function') {
    try {
      await Promise.race([persistence.flush(), new Promise((resolve) => setTimeout(resolve, FLUSH_DEADLINE_MS))])
      return { flushed: true }
    } catch (error) {
      errors.push(String((error && error.message) || error))
    }
  } else {
    errors.push('sessionPersistence.flush unavailable')
  }
  return { flushed: false, flushError: errors.join(' | ') }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Re-point the agent loop's idle turn counter at the log's true last turn.
 *
 * Why this exists: the replay (and any external writer of completed turns,
 * including the sibling edit plugin's corrections) appends `turn/start`
 * events the loop did not open. The loop's next turn is `phase.lastTurn + 1`
 * from its own process-local counter, initialized from the `turnBoundary`
 * projection only when the agent ATTACHES - an already-attached idle loop
 * never re-reads it. So without this sync the loop's next real prompt reuses
 * a turn number the replay already consumed, and the log fails its cold read
 * ("turn/start does not open the expected turn"). DSH exposes no official
 * re-sync API; this is the one place the plugin touches loop state, guarded
 * and best-effort: an unexpected shape changes nothing and is reported.
 *
 * @param agent - the live agent from `sessionController.resolveAgent`.
 * @param maxTurn - the highest turn number the log now contains.
 * @returns 'synced' | 'already-current' | 'unavailable'.
 */
export function syncLoopTurn(agent, maxTurn) {
  try {
    const phase = agent && agent.phase
    if (!phase || typeof phase !== 'object' || typeof phase.lastTurn !== 'number' || phase.kind !== 'idle') {
      return 'unavailable'
    }
    if (maxTurn > phase.lastTurn) {
      phase.lastTurn = maxTurn
      return 'synced'
    }
    return 'already-current'
  } catch {
    return 'unavailable'
  }
}

// ---------------------------------------------------------------------------
// rerun tasks
// ---------------------------------------------------------------------------

/** One in-flight operation per session; every route checks it first. */
const locks = new Map()

function lock(sessionId) {
  if (locks.has(sessionId)) return false
  locks.set(sessionId, { startedAt: Date.now() })
  return true
}

function unlock(sessionId) {
  locks.delete(sessionId)
}

function locked(sessionId) {
  return locks.has(sessionId)
}

/**
 * The last auto-resume attempt per rerun, for the no-progress gate: a replay
 * that leaves the same missing set behind must not be re-appended on every
 * poll.
 */
const resumeAttempts = new Map()

/** Live rerun progress for /state, keyed by session id. */
const progress = new Map()

/**
 * The next progress record for one session.
 *
 * `progress` describes the CURRENT phase, so a phase change replaces the
 * record instead of merging into it. Merging let one phase's `error` /
 * `promptError` survive every later phase - including `done` - so `/state`
 * kept reporting an interruption the rerun had already recovered from, and
 * the browser notice built from it could never go away.
 *
 * @param current - the stored record (may be empty).
 * @param patch - the fields being set now; a `phase` starts a new record.
 * @returns the record to store.
 */
export function progressAfter(current, patch) {
  const base = patch !== null && typeof patch === 'object' && patch.phase !== undefined ? {} : current || {}
  const next = { ...base, ...patch }
  if (next.phase === undefined) delete next.phase
  return next
}

function setProgress(sessionId, patch) {
  const next = progressAfter(progress.get(sessionId) || {}, patch)
  progress.set(sessionId, next)
  return next
}

/**
 * Append one write to the live session, expecting a specific seq.
 * @returns the landed event, or throws when the log moved under us.
 */
function appendWrite(session, write, expectedSeq) {
  if (typeof expectedSeq === 'number' && session.seq !== expectedSeq) {
    throw new HttpError(409, 'stale', `the log moved: expected seq ${expectedSeq}, found ${session.seq}`)
  }
  const opts = write.surfaceOp === undefined ? [] : [{ surfaceOp: write.surfaceOp, ...(write.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: write.sourceEventSeqs }) }]
  return session.append(write.type, write.data, ...opts)
}

/**
 * Whether the regenerated prompt (its rpcId) is still sitting unclaimed in the
 * agent inbox - replaying before it is claimed would put the copies before the
 * fresh answer.
 */
function inboxHoldsPrompt(agent, promptRequestId) {
  const inbox = agent && agent.inbox
  if (!inbox || !Array.isArray(inbox.nextTurn) || promptRequestId === null) return false
  return inbox.nextTurn.some((message) => {
    const source = message && message.source
    return Boolean(source && source.kind === 'user' && source.rpcId === promptRequestId)
  })
}

/**
 * Whether the regenerated prompt landed on the surface: either the loop
 * claimed it (the rpcId event exists) or an earlier replay copied it.
 */
function promptLandedIn(events, record) {
  const promptRequestId = record.promptRequestId
  const markerCopied = events.some((event) => {
    if (event.seq <= record.carrierSeq) return false
    const marker = replayMarkerOf(event)
    return marker !== null && marker.rerunId === record.rerunId && marker.originalSeq === record.promptSeq
  })
  if (markerCopied) return true
  if (promptRequestId === null) return false
  return events.some((event) => {
    if (event.seq <= record.carrierSeq || event.type !== 'user/message') return false
    const source = event.data && event.data.source
    return Boolean(source && source.kind === 'user' && source.rpcId === promptRequestId)
  })
}

/**
 * How many leading bracket writes a crashed replay already landed.
 *
 * A replay dies only between two appends, so a partial write is a prefix of
 * the plan sitting at the tail of the log. The largest tail that structurally
 * matches a plan prefix is skipped on resume - the format requires turn
 * numbers contiguous, and a duplicated `turn/start` would make the whole log
 * unreadable. Marker-bearing surface writes are never absorbed: their presence
 * is tracked separately through `originalSeq`.
 *
 * @param events - complete contiguous raw event log.
 * @param writes - the replay plan (ordered writes).
 * @param cap - how many trailing events may be considered.
 * @returns the number of leading writes already on the log tail.
 */
export function matchReplayPrefix(events, writes, cap) {
  const limit = Math.min(writes.length, typeof cap === 'number' && cap >= 0 ? cap : 0)
  for (let k = limit; k >= 1; k -= 1) {
    let match = true
    for (let j = 0; j < k; j += 1) {
      const write = writes[j]
      const landed = events[events.length - k + j]
      if (!landed || landed.type !== write.type || isSurfaceEvent(write)) {
        match = false
        break
      }
      if (write.type === 'turn/start' && landed.data.turn !== write.data.turn) { match = false; break }
      if ((write.type === 'step/start' || write.type === 'step/end') && (landed.data.turn !== write.data.turn || landed.data.step !== write.data.step)) { match = false; break }
      if (write.type === 'turn/end' && landed.data.turn !== write.data.turn) { match = false; break }
      if (write.type === 'tool/call' && landed.data.callId !== write.data.callId) { match = false; break }
    }
    if (match) return k
  }
  return 0
}

/**
 * The replay phase, shared by the fresh-rerun task and the resume path.
 *
 * Waits for a quiet tail - no open turn, no queued rerun prompt - because the
 * copies must land directly after the fresh answer for the spliced order to
 * hold, then appends the missing suffix. When the tail never quiets, the rerun
 * stays incomplete and `/state`'s resume path picks it up later.
 * @returns `{ replayed, deferred, error? }`.
 */
async function performReplay(ctx, sessionId, rerunId, config) {
  const resolution = await resolveAgent(ctx, sessionId)
  const session = resolution && (resolution.session ?? resolution.agent?.session)
  if (!session || typeof session.append !== 'function') {
    return { replayed: 0, deferred: true, error: 'session-not-active' }
  }
  let deferLeft = REPLAY_DEFER_MAX
  while (true) {
    const events = eventsFromLive(session) ?? (await readEvents(ctx, sessionId))
    if (!events) return { replayed: 0, deferred: true, error: 'session-not-found' }
    const ledger = rerunLedger(events)
    const record = ledger.reruns.find((entry) => entry.rerunId === rerunId)
    if (!record) return { replayed: 0, deferred: true, error: 'rerun-not-found' }
    if (record.complete) return { replayed: 0, deferred: false }
    const open = openTurn(events)
    if (isBusy(events) && !(open !== null && replayOrphanOpen(events, rerunId))) {
      // A real turn in flight or a compaction. Our own crash-orphan - an open
      // turn of pure brackets and marked copies - is continued below instead:
      // leaving it open would refuse the session's next real turn on read.
      if (deferLeft-- <= 0) return { replayed: 0, deferred: true, error: 'busy' }
      await sleep(REPLAY_DEFER_MS)
      continue
    }
    if (inboxHoldsPrompt(resolution && resolution.agent, record.promptRequestId)) {
      // The regenerated prompt is admitted but not claimed yet; the copies
      // must not overtake it.
      if (deferLeft-- <= 0) return { replayed: 0, deferred: true, error: 'prompt-pending' }
      await sleep(REPLAY_DEFER_MS)
      continue
    }
    const promptLanded = promptLandedIn(events, record)
    // Resume point: the suffix after the last original event that already has
    // a copy. Bracket events written just before a crash carry no marker, so
    // leading writes that already exist verbatim at the tail are skipped.
    let lastCopied = record.carrierSeq
    for (const event of events) {
      if (event.seq <= record.carrierSeq) continue
      const marker = replayMarkerOf(event)
      if (marker !== null && marker.rerunId === rerunId && marker.originalSeq !== null && marker.originalSeq > lastCopied) {
        lastCopied = marker.originalSeq
      }
    }
    // Continue an orphan open turn at its own number; otherwise open the next.
    const baseTurn = open !== null && replayOrphanOpen(events, rerunId) ? open : lastTurnOf(events) + 1
    // Normal path: the walk starts at the next turn's bracket (the rerun
    // turn's own reply is replaced, not replayed). Fallback - the prompt never
    // landed - the walk starts at the rerun turn's own bracket, so the copies
    // reproduce the whole window and the context keeps its content.
    const fallbackFrom = record.logFrom ?? record.promptSeq ?? record.startSeq
    const walkFrom = promptLanded ? record.replayFrom ?? fallbackFrom : fallbackFrom
    if (walkFrom === null || walkFrom > (record.logTo ?? record.endSeq)) {
      return { replayed: 0, deferred: false }
    }
    const plan = {
      logFrom: walkFrom,
      logTo: record.logTo ?? record.endSeq,
      promptSeq: record.promptSeq ?? record.startSeq,
      // The replay copies exactly these surface nodes (and nothing the log
      // happens to hold between them), so the shadowed list must travel - and it
      // travels normalized, because a record read back from an older log may hold
      // the nested shape this plugin used to write.
      shadowed: normalizeShadowed(record.shadowed),
    }
    const startSeq = session.seq
    const writes = buildReplayWrites(events, plan, baseTurn, rerunId, startSeq, !promptLanded)
    // The cap is a COUNT of events that follow the carrier, not an array
    // distance: the same number when the list is dense, and still right when the
    // list inherits its head.
    const skip = matchReplayPrefix(events, writes, events.filter((event) => typeof event.seq === 'number' && event.seq > record.carrierSeq).length)
    let replayed = 0
    try {
      for (let index = skip; index < writes.length; index += 1) {
        appendWrite(session, writes[index], startSeq + index)
        replayed += 1
      }
    } catch (error) {
      await flushSession(ctx, session)
      const message = String((error && error.message) || error)
      setProgress(sessionId, { phase: 'interrupted', rerunId, error: message })
      noteRequest({ kind: 'replay', sessionId, ok: false, rerunId, error: message })
      return { replayed, deferred: true, error: message }
    }
    // The log now holds completed turns the loop never opened; re-point its
    // idle counter SYNCHRONOUSLY (same tick as the appends, before any await)
    // so its next prompt opens the correct number instead of colliding.
    const playedMax = writes.reduce((max, write) => {
      const turn = write.data && typeof write.data.turn === 'number' ? write.data.turn : 0
      return turn > max ? turn : max
    }, 0)
    const sync = syncLoopTurn(resolution && resolution.agent, playedMax)
    if (sync === 'unavailable' && playedMax > lastTurnOf(events)) {
      noteRequest({ kind: 'replay', sessionId, ok: false, rerunId, error: `loop turn counter not synced (${playedMax}); a later prompt may reuse a turn number` })
    }
    await flushSession(ctx, session)
    noteRequest({ kind: 'replay', sessionId, ok: true, rerunId, replayed, skipped: skip, sync })
    return { replayed, deferred: false }
  }
}

/**
 * The background task behind one rerun: regenerate, then replay the tail.
 * Never throws - every outcome lands in `progress` for /state to report.
 * `afterSeq` is the log seq of the shadow's last write; the fallback poll
 * waits for a turn/end beyond it.
 */
async function runRerunTask(ctx, sessionId, resolution, plan, rerunId, promptRequestId, afterSeq, config) {
  const session = resolution.session
  try {
    setProgress(sessionId, { phase: 'generating', rerunId })
    let promptError = null
    let promptAccepted = false
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      promptError = 'sessionController.prompt unavailable'
    } else {
      const content = []
      if (plan.prompt.text.trim() !== '') content.push({ type: 'text', text: plan.prompt.text })
      for (const ref of plan.prompt.images) {
        try {
          const attachments = ctx.get('attachments')
          const stored = await attachments.readImage(ref)
          content.push({
            type: 'image',
            mediaType: ref.mediaType,
            data: Buffer.from(stored.data).toString('base64'),
            ...(ref.name === undefined ? {} : { name: ref.name }),
          })
        } catch (error) {
          promptError = `could not re-admit an image attachment: ${String((error && error.message) || error)}`
          break
        }
      }
      if (promptError === null && content.length > 0) {
        try {
          await controller.prompt(
            { requestId: promptRequestId, sessionId, mode: 'queue', content },
            AbortSignal.timeout(PROMPT_DEADLINE_MS),
          )
          promptAccepted = true
        } catch (error) {
          promptError = String((error && error.message) || error)
        }
      } else if (content.length === 0 && promptError === null) {
        promptError = 'the turn prompt has no re-sendable content'
      }
    }
    setProgress(sessionId, { phase: promptAccepted ? 'waiting' : 'replaying', rerunId, ...(promptError === null ? {} : { promptError }) })
    if (promptAccepted) {
      // Wait for the regenerated turn to close: `whenIdle` is the precise
      // signal, and the log poll - which only settles once a turn/end lands
      // after the shadow - is the fallback for an agent object without one.
      const deadline = Date.now() + (config.idleTimeoutMs > 0 ? config.idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS)
      const agent = resolution.agent
      const idle = agent && typeof agent.whenIdle === 'function' ? agent.whenIdle().catch(() => {}) : new Promise(() => {})
      const timeout = (async () => {
        while (Date.now() < deadline) {
          const events = eventsFromLive(session)
          if (events && afterSeq >= 0 && openTurn(events) === null && events.some((event) => event.type === 'turn/end' && event.seq > afterSeq)) return
          await sleep(700)
        }
      })()
      await Promise.race([idle, timeout])
      const events = eventsFromLive(session)
      const settled =
        events !== undefined &&
        afterSeq >= 0 &&
        openTurn(events) === null &&
        events.some((event) => event.type === 'turn/end' && event.seq > afterSeq)
      if (!settled && Date.now() >= deadline) {
        setProgress(sessionId, { phase: 'interrupted', rerunId, error: 'the regenerated turn did not settle in time; replay deferred' })
        return
      }
    }
    const result = await performReplay(ctx, sessionId, rerunId, config)
    if (result.deferred) {
      setProgress(sessionId, {
        phase: 'interrupted',
        rerunId,
        ...(result.error === undefined ? {} : { error: `replay deferred: ${result.error}; /state will resume it` }),
      })
    } else {
      setProgress(sessionId, { phase: 'done', rerunId, replayed: result.replayed })
    }
  } catch (error) {
    setProgress(sessionId, { phase: 'failed', rerunId, error: String((error && error.message) || error) })
    noteRequest({ kind: 'rerun', sessionId, ok: false, rerunId, error: String((error && error.message) || error) })
  } finally {
    unlock(sessionId)
  }
}

/**
 * Resume one interrupted rerun's replay: no regeneration, just the copies.
 */
async function runReplayTask(ctx, sessionId, rerunId, config) {
  try {
    setProgress(sessionId, { phase: 'replaying', ...(rerunId === null ? {} : { rerunId }) })
    const result = await performReplay(ctx, sessionId, rerunId, config)
    if (result.deferred) {
      setProgress(sessionId, { phase: 'interrupted', ...(rerunId === null ? {} : { rerunId }), ...(result.error === undefined ? {} : { error: `replay deferred: ${result.error}` }) })
    } else {
      setProgress(sessionId, { phase: 'done', ...(rerunId === null ? {} : { rerunId }), replayed: result.replayed })
    }
  } catch (error) {
    setProgress(sessionId, { phase: 'failed', ...(rerunId === null ? {} : { rerunId }), error: String((error && error.message) || error) })
  } finally {
    unlock(sessionId)
  }
}

// ---------------------------------------------------------------------------
// operations
// ---------------------------------------------------------------------------

/**
 * The state of a session that has no log (yet).
 *
 * A named session with nothing written to it is a normal, empty session, not an
 * error: the panel loads, shows "nothing to rerun", and the next refresh picks
 * the log up as soon as it exists. Answering 404 here is what turned a legal
 * session into "状态加载失败，稍后重试。".
 *
 * @param config - the resolved plugin config.
 * @returns the same shape {@link stateOf} returns for a real session.
 */
function emptyState(config) {
  return {
    hidden: [],
    markerTurns: [],
    retiredTurns: [],
    reruns: [],
    replies: [],
    live: false,
    busy: false,
    rerunning: false,
    progress: null,
    lastSeq: -1,
    config: { confirm: config.confirm, autoResume: config.autoResume === true },
    version: PLUGIN_VERSION,
  }
}


// /state 的派生结果缓存：同一份事件流被反复请求时（轮询、行增长、多个标签页），
// 只算一次。
//
// 键是**事件数组的引用**，不是「事件数 + 最后 seq」那种内容指纹。
// 指纹会撞：不同会话、或同一会话重置后重新开始，都可能有相同的长度与末 seq，
// 于是拿到别人的派生结果（实测 edit-turn 的测试套件就是这么撞的，
// 断言 states 时拿到另一个 harness 的 payload）。引用相等不会撞 ——
// 宿主 `append` 之后 `snapshotEvents()` 返回新数组，必然重算；同一份没变的
// 日志返回同一个对象，正是要省的那一次。
const STATE_CACHE_LIMIT = 8
const stateCache = new Map()
// 同一会话的并发请求共享一次计算（单飞）：轮询、多个面板行、多个标签页
// 同时问时不做各算各的。
const stateInflight = new Map()

/**
 * 同一会话的并发请求共享一次计算。
 *
 * @param {string} sessionId - 会话 id。
 * @param {() => Promise<object>} compute - 计算函数。
 * @returns {Promise<object>} payload。
 */
function singleFlight(sessionId, compute) {
  const running = stateInflight.get(sessionId)
  if (running !== undefined) return running
  const pending = compute().finally(() => {
    stateInflight.delete(sessionId)
  })
  stateInflight.set(sessionId, pending)
  return pending
}

/**
 * 取出（或计算）一份事件流的派生结果。
 *
 * @param {string} sessionId - 会话 id。
 * @param {object[]} events - 事件数组。
 * @returns {{ folded: object, ledger: object, replies: object[] }} 派生结果。
 */
function derivedOf(sessionId, events) {
  const cached = stateCache.get(sessionId)
  if (cached !== undefined && cached.eventsRef === events) return cached.value
  const folded = foldSurface(events)
  const ledger = rerunLedger(events)
  const replies = rerunnableReplies(events, folded.nodes)
  const value = { folded, ledger, replies }
  stateCache.set(sessionId, { eventsRef: events, value })
  if (stateCache.size > STATE_CACHE_LIMIT) stateCache.delete(stateCache.keys().next().value)
  return value
}

async function stateOf(ctx, sessionId, config) {
  return singleFlight(sessionId, () => computeState(ctx, sessionId, config))
}

async function computeState(ctx, sessionId, config) {
  const events = await readEvents(ctx, sessionId)
  if (!events) {
    // Honest in the diagnostics ledger, empty - not failed - to the panel.
    noteRequest({ kind: 'state', sessionId, ok: true, code: 'session-empty' })
    return emptyState(config)
  }
  const { folded, ledger, replies } = derivedOf(sessionId, events)
  const live = findLiveSession(ctx, sessionId)
  const busy = isBusy(events)
  const rerunning = locked(sessionId)
  const current = progress.get(sessionId) || null
  noteRequest({
    kind: 'state',
    sessionId,
    ok: true,
    events: events.length,
    replies: replies.length,
    hidden: ledger.hidden.length,
    reruns: ledger.reruns.length,
    incomplete: ledger.reruns.filter((entry) => !entry.complete).length,
    live: Boolean(live),
    rerunning,
  })
  // Auto-resume: a rerun whose replay never finished (a crash mid-generation,
  // a tail that never quieted) is completed from the log alone - no model call.
  // The gate exempts this plugin's own crash-orphan (an open turn of pure
  // brackets and marked copies): the resume is what closes it.
  if (config.autoResume === true && live && !rerunning && ledger.reruns.some((entry) => !entry.complete)) {
    const incomplete = ledger.reruns.find((entry) => !entry.complete)
    const orphanOpen = openTurn(events) !== null && replayOrphanOpen(events, incomplete.rerunId)
    // A replay that leaves the same missing set behind made no progress; the
    // next poll must not append it again (that is how a log grows hundreds of
    // duplicate turns in a minute). A changed set - shorter, or longer because
    // the tail moved - is progress and retries at once.
    const signature = incomplete.missing.join(',')
    const attempt = resumeAttempts.get(incomplete.rerunId)
    const stalled = attempt !== undefined && attempt.signature === signature && Date.now() - attempt.at < RESUME_STALL_MS
    if ((!isBusy(events) || orphanOpen) && !stalled && lock(sessionId)) {
      resumeAttempts.set(incomplete.rerunId, { signature, at: Date.now() })
      runReplayTask(ctx, sessionId, incomplete.rerunId, config)
    } else if (stalled) {
      noteRequest({ kind: 'resume-stalled', sessionId, ok: true, rerunId: incomplete.rerunId, missing: incomplete.missing })
    }
  }
  return {
    hidden: ledger.hidden,
    // Bookkeeping turns are UI noise, never conversation; the client hides
    // their rows by turn number.
    markerTurns: ledger.reruns.map((entry) => entry.carrierTurn).filter((turn) => typeof turn === 'number'),
    // Turns whose content is fully retired: their process/tail strips would
    // otherwise linger as empty "用时" debris.
    retiredTurns: retiredTurnList(events, folded, ledger, {
      inFlightId: rerunning === true && current !== null && typeof current.rerunId === 'string' ? current.rerunId : null,
    }),
    reruns: ledger.reruns,
    replies,
    live: Boolean(live),
    busy,
    rerunning,
    progress: current,
    lastSeq: events.length > 0 ? events[events.length - 1].seq : -1,
    config: { confirm: config.confirm, autoResume: config.autoResume === true },
    version: PLUGIN_VERSION,
  }
}

async function applyRerun(ctx, sessionId, body, config) {
  if (locked(sessionId)) throw new HttpError(409, 'rerunning', 'a rerun is already in flight')
  const resolution = await resolveAgent(ctx, sessionId)
  const session = resolution && (resolution.session ?? (resolution.agent && resolution.agent.session))
  if (!session || typeof session.append !== 'function') {
    throw new HttpError(409, 'session-not-active', 'the session is not open in DSH')
  }
  const events = await readEvents(ctx, sessionId)
  if (!events) throw new HttpError(404, 'session-not-found', 'no session log for this id')
  if (isBusy(events)) throw new HttpError(409, 'busy', 'the session is still working')
  const surfaceNodes = surfaceOf(ctx, sessionId, events)
  let plan
  try {
    plan = planRerun(events, surfaceNodes, {
      seq: typeof body.seq === 'number' ? body.seq : undefined,
      messageId: typeof body.messageId === 'string' ? body.messageId : undefined,
    })
  } catch (error) {
    if (error instanceof RerunPlanError) {
      const status = error.code === 'already-retired' ? 409 : 400
      throw new HttpError(status, error.code, error.message)
    }
    throw error
  }
  // The live surface is the append authority; a node that vanished between the
  // read and this check means another writer landed first.
  for (const seq of plan.shadowed) {
    if (!surfaceNodes.includes(seq)) throw new HttpError(409, 'stale', 'the session changed, retry')
  }
  if (!lock(sessionId)) throw new HttpError(409, 'rerunning', 'a rerun is already in flight')
  const rerunId = randomUUID()
  const promptRequestId = randomUUID()
  let afterSeq = -1
  try {
    // One write, no turn bracket: the carrier is a turn-free text-free
    // user/message replacement, so the log's turn numbering is untouched and the
    // loop's own counter stays authoritative for the regenerated turn. A carrier
    // that opened a turn would add a turn number with no content (the empty
    // "completed" strip and the trajectory numbering hole) and would have to be
    // synced into the loop's process-local counter by hand. Its content shape
    // follows the adapter that serves THIS session (empty where it drops an
    // empty user message, one zero-width space otherwise) - see
    // buildShadowWrites; a session whose provider is not the proven adapter
    // still gets the safe carrier.
    const shadowWrites = buildShadowWrites(plan, rerunId, promptRequestId, dropsEmptyUserContentFor(ctx, events))
    for (const write of shadowWrites) {
      appendWrite(session, write, session.seq)
      afterSeq = session.seq - 1
    }
  } catch (error) {
    unlock(sessionId)
    throw new HttpError(409, 'stale', `the surface refused the shadow: ${String((error && error.message) || error)}`)
  }
  const flush = await flushSession(ctx, session)
  setProgress(sessionId, { phase: 'generating', rerunId })
  // The regeneration and the replay run in the background; /apply returns as
  // soon as the shadow is durable so the client can retire the old rows.
  runRerunTask(ctx, sessionId, resolution, plan, rerunId, promptRequestId, afterSeq, config)
  return {
    started: true,
    rerunId,
    carrierSeq: plan.startSeq,
    shadowed: plan.shadowed,
    // 客户端在生成期间要额外隐藏的行：只含提示词槽位那条载体的**直接**替换目标
    // （即 edit 的原文）。多跳链上的其它目标属于别的轮次，隐藏它们会把界面清空。
    retired: plan.restored ?? [],
    turn: plan.turn,
    promptSeq: plan.promptSeq,
    ...flush,
  }
}

async function replayRoute(ctx, sessionId, body, config) {
  if (locked(sessionId)) throw new HttpError(409, 'rerunning', 'a rerun is already in flight')
  const live = findLiveSession(ctx, sessionId)
  if (!live) throw new HttpError(409, 'session-not-active', 'the session is not open in DSH')
  const events = await readEvents(ctx, sessionId)
  if (!events) throw new HttpError(404, 'session-not-found', 'no session log for this id')
  const ledger = rerunLedger(events)
  const rerunId = typeof body.rerunId === 'string' && body.rerunId !== '' ? body.rerunId : null
  const incomplete = rerunId === null ? ledger.reruns.find((entry) => !entry.complete) : ledger.reruns.find((entry) => entry.rerunId === rerunId && !entry.complete)
  // The busy gate exempts this plugin's own crash-orphan: the replay is what
  // closes it.
  const orphanOpen = incomplete !== undefined && openTurn(events) !== null && replayOrphanOpen(events, incomplete.rerunId)
  if (isBusy(events) && !orphanOpen) throw new HttpError(409, 'busy', 'the session is still working')
  if (!incomplete) {
    if (rerunId !== null && ledger.reruns.some((entry) => entry.rerunId === rerunId)) {
      return { started: false, complete: true }
    }
    throw new HttpError(404, 'rerun-not-found', 'no incomplete rerun for this id')
  }
  if (!lock(sessionId)) throw new HttpError(409, 'rerunning', 'a rerun is already in flight')
  setProgress(sessionId, { phase: 'replaying', rerunId: incomplete.rerunId })
  runReplayTask(ctx, sessionId, incomplete.rerunId, config)
  return { started: true, rerunId: incomplete.rerunId }
}

// ---------------------------------------------------------------------------
// http
// ---------------------------------------------------------------------------

function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address.length === 0) return false
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('127.')
}

function isLocalHostHeader(host) {
  if (typeof host !== 'string' || host.length === 0) return false
  const trimmed = host.trim().toLowerCase()
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    if (end === -1) return false
    const rest = trimmed.slice(end + 1)
    if (rest !== '' && !/^:[0-9]+$/.test(rest)) return false
    return trimmed.slice(1, end) === '::1'
  }
  const match = /^([^:]*)(?::([0-9]+))?$/.exec(trimmed)
  if (match === null) return false
  return match[1] === 'localhost' || match[1] === '127.0.0.1' || match[1] === '::1'
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1e6) req.destroy()
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
    req.on('aborted', () => reject(new Error('aborted')))
  })
}

// Rewriting the derived context is destructive for the model, so every route
// demands a loopback socket, a loopback Host header, and a same-origin check
// when the browser sends Origin.
function guard(req, res) {
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, code: 'forbidden', error: 'loopback only' })
    return false
  }
  const host = req.headers.host
  if (!isLocalHostHeader(host)) {
    sendJson(res, 403, { ok: false, code: 'forbidden', error: 'unexpected host' })
    return false
  }
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    let originHost = null
    try {
      originHost = new URL(origin).host
    } catch {
      originHost = null
    }
    if (originHost !== host) {
      sendJson(res, 403, { ok: false, code: 'forbidden', error: 'cross-origin request' })
      return false
    }
  }
  return true
}

function sessionIdFromQuery(url) {
  try {
    return (new URL(url, 'http://localhost').searchParams.get('sessionId') || '').trim()
  } catch {
    return ''
  }
}

function requireSessionId(value) {
  if (!value) throw new HttpError(400, 'invalid', 'sessionId required')
  if (!SESSION_ID_RE.test(value)) throw new HttpError(400, 'invalid', 'invalid session id')
  return value
}

function failure(res, error) {
  const status = error instanceof HttpError ? error.status : 500
  const code = error instanceof HttpError ? error.code : 'internal'
  if (!(error instanceof HttpError)) console.error('[dsh-rerun-turn] internal error', error)
  sendJson(res, status, { ok: false, code, error: String((error && error.message) || error) })
}

// ---------------------------------------------------------------------------
// dev tools (config.devTools; used by end-to-end verification)
// ---------------------------------------------------------------------------

/** Compact text of one derived message, for the dev transcript route. */
function messageTextOf(message) {
  if (!message || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block && block.type === 'tool-call') parts.push(`<tool-call ${block.name}>`)
  }
  return parts.join('\n')
}

/**
 * Wait until a fresh session has closed `count` turns.
 * @returns the events, or null on timeout.
 */
async function waitForTurns(ctx, sessionId, count, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const live = findLiveSession(ctx, sessionId)
    const events = live ? eventsFromLive(live) : await readEvents(ctx, sessionId)
    if (events) {
      let closed = 0
      for (const event of events) if (event.type === 'turn/end') closed += 1
      if (closed >= count && openTurn(events) === null) return events
    }
    await sleep(500)
  }
  return null
}

/**
 * Create a throwaway session and drive `turns` short model turns in it.
 * Every turn asks for a unique token, so a replayed copy can be told apart
 * from a regenerated answer in the derived context.
 */
async function devScratch(ctx, turns, cwd) {
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
    throw new HttpError(503, 'dev-unavailable', 'sessionController is not available')
  }
  const count = Math.max(1, Math.min(6, typeof turns === 'number' ? Math.floor(turns) : 3))
  const sessionId = `session-${randomUUID()}`
  const created = await controller.create({ sessionId, cwd })
  const tokens = []
  for (let turn = 1; turn <= count; turn += 1) {
    const token = `TOKEN-${turn}-${randomUUID().slice(0, 8)}`
    tokens.push(token)
    await controller.prompt(
      {
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: `Reply with exactly this text and nothing else: ${token}` }],
      },
      AbortSignal.timeout(PROMPT_DEADLINE_MS),
    )
    const settled = await waitForTurns(ctx, sessionId, turn, 5 * 60_000)
    if (!settled) throw new HttpError(504, 'dev-timeout', `turn ${turn} did not settle`)
  }
  return { sessionId: created && created.sessionId ? created.sessionId : sessionId, turns: count, tokens }
}

/** Send one prompt into a live session and wait for its turn to close. */
async function devPrompt(ctx, sessionId, text) {
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.prompt !== 'function') {
    throw new HttpError(503, 'dev-unavailable', 'sessionController is not available')
  }
  await controller.prompt(
    {
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: typeof text === 'string' && text !== '' ? text : 'ping' }],
    },
    AbortSignal.timeout(PROMPT_DEADLINE_MS),
  )
  const live = findLiveSession(ctx, sessionId)
  const before = live ? eventsFromLive(live) : await readEvents(ctx, sessionId)
  const closed = before ? before.filter((event) => event.type === 'turn/end').length : 0
  const settled = await waitForTurns(ctx, sessionId, closed + 1, 5 * 60_000)
  if (!settled) throw new HttpError(504, 'dev-timeout', 'the prompt did not settle')
  return { sessionId, turns: closed + 1 }
}

/** The live derived context of one session - exactly what the next request sends. */
async function devDerived(ctx, sessionId) {
  const resolution = await resolveAgent(ctx, sessionId)
  const session = resolution && (resolution.session ?? resolution.agent?.session)
  if (!session) throw new HttpError(404, 'session-not-found', 'no live session for this id')
  let messages
  if (typeof session.deriveMessages === 'function') {
    messages = session.deriveMessages()
  } else {
    const events = await readEvents(ctx, sessionId)
    if (!events) throw new HttpError(404, 'session-not-found', 'no session log for this id')
    const folded = foldSurface(events)
    const bySeq = new Map(events.map((event) => [event.seq, event]))
    messages = []
    for (const seq of folded.nodes) {
      const event = bySeq.get(seq)
      if (!event) continue
      const message = event.type === 'user/message' ? event.data : event.data && event.data.message
      if (!message) continue
      if (Array.isArray(message.content) && message.content.length === 0) continue
      messages.push(message)
    }
  }
  const derived = messages
    // What the next request really sends. `deriveMessages()` still carries an
    // empty user message (this plugin's silent replacement carrier) and an empty
    // developer message. An empty USER message only leaves the wire where the
    // installed adapter is proven to drop it (dsh-llm-deepseek natively, pi-ai
    // under `dsh-delete-turn:skip-empty-user`); on a host without that proof the
    // carrier is one zero-width space instead - that message IS what the adapter
    // sends, so it stays in this report rather than being explained away.
    .filter(
      (message) =>
        !(
          Array.isArray(message.content) &&
          message.content.length === 0 &&
          (message.role === 'developer' || (message.role === 'user' && ADAPTER_DROPS_EMPTY_USER_CONTENT))
        ),
    )
    .map((message) => ({
      role: message.role,
      text: messageTextOf(message),
      id: message.id,
    }))
    .filter((entry) => entry.text !== '' || entry.role !== 'developer')
  // The replay markers, so a verification can tell copies from fresh output.
  const events = (session && eventsFromLive(session)) ?? (await readEvents(ctx, sessionId)) ?? []
  const copies = events
    .map((event) => {
      const marker = replayMarkerOf(event)
      return marker === null ? null : { seq: event.seq, ...marker }
    })
    .filter(Boolean)
  return {
    sessionId,
    derived,
    copies,
    // Which carrier shape this host writes, so a live check can tell "no blank
    // message reaches the model" from "the fallback carrier is the one blank
    // message on the wire".
    carrier: {
      shape: ADAPTER_DROPS_EMPTY_USER_CONTENT ? 'empty' : 'zero-width-space',
      adapterDropsEmptyUserContent: ADAPTER_DROPS_EMPTY_USER_CONTENT,
    },
  }
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

export function apply(ctx, config) {
  const resolved = {
    confirm: config && config.confirm === true,
    autoResume: !(config && config.autoResume === false),
    idleTimeoutMs:
      config && typeof config.idleTimeoutMs === 'number' && config.idleTimeoutMs > 0 ? config.idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS,
    devTools: config && config.devTools === true,
  }

  const registerRoutes = (webServer, fiber) => {
    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/state`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' })
            return
          }
          try {
            const sessionId = requireSessionId(sessionIdFromQuery(req.url))
            sendJson(res, 200, { ok: true, ...(await stateOf(ctx, sessionId, resolved)) })
          } catch (error) {
            failure(res, error)
          }
        },
      }),
    )

    // Read-only diagnostics. The browser half's own state cannot be observed
    // from here, so the next best thing is an honest record of what its
    // requests asked for and what they got back.
    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/debug`,
        handler: (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' })
            return
          }
          sendJson(res, 200, { ok: true, version: PLUGIN_VERSION, requests: recentRequests() })
        },
      }),
    )

    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/apply`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' })
            return
          }
          let body = {}
          try {
            const raw = await readBody(req)
            if (raw) body = JSON.parse(raw)
          } catch {
            sendJson(res, 400, { ok: false, code: 'invalid', error: 'malformed JSON body' })
            return
          }
          try {
            const sessionId = requireSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : '')
            const result = await applyRerun(ctx, sessionId, body, resolved)
            noteRequest({
              kind: 'apply',
              sessionId,
              ok: true,
              rerunId: result.rerunId,
              seq: typeof body.seq === 'number' ? body.seq : null,
              shadowed: Array.isArray(result.shadowed) ? result.shadowed.length : null,
            })
            sendJson(res, 200, { ok: true, ...result })
          } catch (error) {
            noteRequest({
              kind: 'apply',
              sessionId: typeof body.sessionId === 'string' ? body.sessionId.trim() : null,
              ok: false,
              code: error && error.code ? String(error.code) : 'internal',
            })
            failure(res, error)
          }
        },
      }),
    )

    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/replay`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' })
            return
          }
          let body = {}
          try {
            const raw = await readBody(req)
            if (raw) body = JSON.parse(raw)
          } catch {
            sendJson(res, 400, { ok: false, code: 'invalid', error: 'malformed JSON body' })
            return
          }
          try {
            const sessionId = requireSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : '')
            sendJson(res, 200, { ok: true, ...(await replayRoute(ctx, sessionId, body, resolved)) })
          } catch (error) {
            failure(res, error)
          }
        },
      }),
    )

    if (resolved.devTools === true) {
      fiber.effect(() =>
        webServer.register({
          kind: 'exact',
          path: `${ROUTE_PREFIX}/dev/scratch`,
          handler: async (req, res) => {
            if (!guard(req, res)) return
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' })
              return
            }
            let body = {}
            try {
              const raw = await readBody(req)
              if (raw) body = JSON.parse(raw)
            } catch {
              sendJson(res, 400, { ok: false, code: 'invalid', error: 'malformed JSON body' })
              return
            }
            try {
              const cwd = typeof body.cwd === 'string' && body.cwd !== '' ? body.cwd : process.cwd()
              sendJson(res, 200, { ok: true, ...(await devScratch(ctx, body.turns, cwd)) })
            } catch (error) {
              failure(res, error)
            }
          },
        }),
      )
      fiber.effect(() =>
        webServer.register({
          kind: 'exact',
          path: `${ROUTE_PREFIX}/dev/prompt`,
          handler: async (req, res) => {
            if (!guard(req, res)) return
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' })
              return
            }
            let body = {}
            try {
              const raw = await readBody(req)
              if (raw) body = JSON.parse(raw)
            } catch {
              sendJson(res, 400, { ok: false, code: 'invalid', error: 'malformed JSON body' })
              return
            }
            try {
              const sessionId = requireSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : '')
              sendJson(res, 200, { ok: true, ...(await devPrompt(ctx, sessionId, body.text)) })
            } catch (error) {
              failure(res, error)
            }
          },
        }),
      )
      fiber.effect(() =>
        webServer.register({
          kind: 'exact',
          path: `${ROUTE_PREFIX}/dev/derived`,
          handler: async (req, res) => {
            if (!guard(req, res)) return
            if (req.method !== 'GET') {
              sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' })
              return
            }
            try {
              const sessionId = requireSessionId(sessionIdFromQuery(req.url))
              sendJson(res, 200, { ok: true, ...(await devDerived(ctx, sessionId)) })
            } catch (error) {
              failure(res, error)
            }
          },
        }),
      )
    }
  }

  const webServer = ctx.get('webServer')
  if (webServer) {
    registerRoutes(webServer, ctx)
  } else {
    ctx.inject(['webServer'], (sub) => registerRoutes(sub.webServer, sub))
  }
}
