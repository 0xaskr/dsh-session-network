/** Typed handoffs use the official tool pipeline. No automatic replies or background retries. */
import { randomUUID } from 'node:crypto'
import { checkKey, compact, Conflict, digest, field, groupFor, inputs, observe, output, parameters, requestKey, supplied, text, topLevel } from './ledger.js'

const types = ['REQUEST', 'ACK', 'PROGRESS', 'QUESTION', 'RESULT', 'BLOCKED', 'NOTIFY']
const replies = ['ACK', 'PROGRESS', 'RESULT', 'BLOCKED']
const unknown = 'No confirmed target receipt. Use session_message_status with the original IDs. Do not change the key or automatically resend.'
const definitive = new Set(['SESSION_MESSAGE_SELF', 'SESSION_MESSAGE_ARCHIVED', 'SESSION_MESSAGE_SUBAGENT_OWNED', 'INVALID_ARGS', 'UNKNOWN_TOOL', 'ABORTED_BEFORE_DISPATCH'])

function marker(row) {
  const reply = row.parent ? ` ref=${row.parent}` : ''
  return `[DSH-NETWORK v1 id=${row.request} type=${row.type} task=${row.task ?? '-'} reply=${row.reply}${reply} payload=${row.fingerprint.slice(0, 24)}]`
}
function receipt(row, reused, warning) {
  return compact({ request_id: row.request, session_id: row.target, status: row.status, type: row.type, task_id: row.task,
    in_reply_to: row.parent, reply_required: row.reply, message_id: row.messageId, reused,
    warning: warning ?? (row.status === 'unknown' ? unknown : undefined) })
}

// Reconcile an interrupted send only against the provider-stamped sender and the first header.
async function findReceipt(ctx, row, signal) {
  const obs = await observe(ctx, row.target, signal)
  if (!obs) return undefined
  try {
    const prefix = `Session ${row.owner} sent a message: ${marker(row)}\n`
    let upper = obs.data.seq
    const first = obs.inheritedEventCount ?? 0
    while (upper > first) {
      signal.throwIfAborted()
      const lower = Math.max(first, upper - 256)
      for (const event of await obs.data.readEvents(lower, upper)) {
        for (const m of inputs(event)) {
          if (m.source?.kind !== 'agent-message' || m.source.senderSessionId !== row.owner) continue
          if (m.content.map(b => b.text ?? '').join('').startsWith(prefix)) return m.id
        }
      }
      upper = lower
    }
  } finally { obs[Symbol.dispose]() }
}
async function reconcile(ctx, store, id, row, signal) {
  if (row.status !== 'unknown') return row
  const messageId = await findReceipt(ctx, row, signal)
  if (!messageId) return row
  const target = ctx.agents.get(row.target)
  if (target && ctx.sessions && !await ctx.sessions.flush(target.session)) return row
  return store.save('messages', id, { ...row, status: 'accepted', messageId })
}

function linked(table, row) {
  return Array.from(table.entries(), ([, item]) => item).filter(item =>
    item.parent === row.request && item.owner === row.target && item.target === row.owner && item.status !== 'rejected')
}
function checkReply(table, row) {
  if (!row.parent) {
    if (replies.includes(row.type)) throw new TypeError(`${row.type} needs in_reply_to with the original request ID`)
    return
  }
  const root = table.get(requestKey(row.target, row.parent))
  if (!root || root.target !== row.owner || !root.reply || !replies.includes(row.type) || root.status === 'rejected') {
    throw new Error('The original request must ask this Session for a reply. Do not reply to an ACK or RESULT.')
  }
  if (row.task !== undefined && row.task !== root.task) throw new Conflict('Reply task_id differs from the original request')
  row.task = root.task
  const prior = linked(table, root)
  if (prior.some(r => r.type === 'RESULT' || r.type === 'BLOCKED')) throw new Conflict('A terminal reply already exists')
  if (row.type === 'ACK' && prior.some(r => r.type === 'ACK')) throw new Conflict('Already acknowledged')
  if (row.type === 'PROGRESS' && prior.filter(r => r.type === 'PROGRESS').length >= 12) throw new Error('Progress update limit reached. Reserve the next message for the outcome.')
}
async function address(store, args, owner) {
  if (args.session_id !== undefined) {
    if (args.group_id !== undefined || args.role !== undefined) throw new TypeError('Choose a Session ID or a group and role')
    return checkKey(args.session_id, 'session_id')
  }
  const group = groupFor(await store.table('operations'), owner, checkKey(args.group_id, 'group_id'))
  const member = group.members.find(m => m.role === checkKey(args.role, 'role'))
  if (!member || !member.accepted) throw new Error('Group role has no confirmed first task. Check session_status first.')
  return member.id
}
async function dispatch(ctx, exec, row, message) {
  const nested = await ctx.tools.execute({ agent: exec.agent, signal: exec.signal,
    calls: [{ id: `call_${randomUUID()}`, type: 'tool-call', name: 'session_send_message',
      arguments: JSON.stringify({ session_id: row.target, message: `${marker(row)}\n${message}` }) }] })
  for (const context of nested.additionalContexts ?? []) exec.deferContext(context)
  if (nested.concluded) exec.concludeTurn()
  const result = nested.results[0]?.result
  const code = result?.error?.info?.code
  if (result?.isError && definitive.has(code)) return { status: 'rejected', code }
  if (result?.isError || !result?.value?.message_id) return { status: 'unknown' }
  const peer = ctx.agents.get(row.target)
  if (peer && ctx.sessions && !await ctx.sessions.flush(peer.session)) return { status: 'unknown' }
  return { status: 'accepted', messageId: result.value.message_id }
}

async function send(ctx, store, args, exec) {
  const owner = topLevel(exec).id
  const { type = 'NOTIFY', reply_required: reply = false, message, task_id: task, in_reply_to: parent } = args
  const request = checkKey(args.request_id)
  if (!types.includes(type) || typeof reply !== 'boolean') throw new TypeError('Invalid message type or reply_required value')
  if (reply && !['REQUEST', 'QUESTION'].includes(type)) throw new TypeError(`${type} messages cannot request a reply`)
  if (task !== undefined) checkKey(task, 'task_id')
  if (parent !== undefined) checkKey(parent, 'in_reply_to')
  text(message, 'message')
  const target = await address(store, args, owner)
  if (target === owner) throw new Error('Choose another Session')
  const key = requestKey(owner, request)
  const fingerprint = digest([owner, request, target, task, type, reply, parent, message])
  const flight = `send:${key}`
  return store.once(flight, fingerprint, async () => {
    const table = await store.table('messages')
    const old = table.get(key)
    if (old && old.fingerprint !== fingerprint) throw new Conflict('request_id already used with different message content or target')
    if (old && old.status !== 'rejected') {
      try { return receipt(await reconcile(ctx, store, key, old, exec.signal), true) }
      catch { return receipt(old, true) }
    }
    const row = compact({ owner, request, fingerprint, target, type, reply, task, parent, time: Date.now(), status: 'unknown' })
    // Serialize reply validation and reservation so two concurrent ACKs cannot both pass.
    await store.serialize(async () => {
      exec.signal.throwIfAborted()
      checkReply(table, row)
      const recent = Array.from(table.entries(), ([, r]) => r).filter(r => r.owner === owner && r.time > row.time - 60_000)
      if (recent.length >= 60) throw new Error('Tracked message limit reached for this sender (60 per minute)')
      await store.save('messages', key, row)
    })
    try {
      const outcome = await dispatch(ctx, exec, row, message)
      const saved = await store.save('messages', key, { ...row, ...outcome })
      return receipt(saved, false, outcome.code)
    } catch {
      // Cancellation can arrive after steer() committed. Never infer rejection from it.
      return receipt(row, false)
    }
  })
}
async function status(ctx, store, args, exec) {
  const owner = topLevel(exec).id
  const request = checkKey(args.request_id)
  const target = args.session_id === undefined ? undefined : checkKey(args.session_id, 'session_id')
  const id = requestKey(owner, request)
  const active = store.active(`send:${id}`)
  if (active) await active.promise
  const table = await store.table('messages')
  let row = table.get(id)
  if (!row) return compact({ request_id: request, session_id: target, status: 'not-found' })
  if (target && row.target !== target) throw new Conflict('request_id was used with a different target')
  try { row = await reconcile(ctx, store, id, row, exec.signal) } catch { return receipt(row, true) }
  const result = receipt(row, true, row.code)
  if (row.reply) {
    const responses = linked(table, row).sort((a, b) => a.time - b.time)
    result.replies = responses.map(r => compact({ request_id: r.request, type: r.type, status: r.status, message_id: r.messageId }))
    result.reply_status = responses.filter(r => r.status === 'accepted').at(-1)?.type ?? 'pending'
  }
  return result
}
export function messageTools(ctx, store) {
  const senderKey = field('Unique per sender. Use a new key for each message, including replies.')
  const target = field('Recipient Session ID.')
  return [
    { name: 'session_send_request', host: 'independent', output,
      description: 'Send a tracked message only when explicitly requested by the user. Address by session_id or group_id and role. Check unknown outcomes with session_message_status. Never automatically reply.',
      parameters: parameters({ request_id: senderKey, session_id: target, group_id: field('Original group creation key.'), role: field('Target role in that group.'),
        type: { type: 'string', enum: types, description: 'Defaults to NOTIFY.' }, message: field('Nonblank message.'),
        task_id: field('Optional shared work reference.'), in_reply_to: field('Original request ID for ACK, PROGRESS, RESULT or BLOCKED.'),
        reply_required: { type: 'boolean', description: 'Only REQUEST and QUESTION may request a reply. Defaults to false.' } }, ['request_id', 'message']),
      execute: (args, exec) => send(ctx, store, supplied(args), exec) },
    { name: 'session_message_status', host: 'independent', output,
      description: 'Check your tracked message and linked reply IDs without resending. Accepted means inbox acceptance only.',
      parameters: parameters({ request_id: senderKey, session_id: target }, ['request_id']), execute: (args, exec) => status(ctx, store, supplied(args, true), exec) },
  ]
}
