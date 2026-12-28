/** Minimal transport and endpoint primitives for communication between top-level Sessions. */
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import {
  checkKey,
  compact,
  Conflict,
  digest,
  field,
  inputs,
  observe,
  output,
  parameters,
  requestKey,
  supplied,
  text,
  topLevel,
} from './ledger.js'
import { openNetworkStore } from './network-store.js'

export const name = 'dsh-session-network'
export const inject = [
  'tools',
  'agents',
  'sessions',
  'sessionController',
  'sessionQuery',
  'workingDirectory',
  'workspaceRegistry',
  'storageDomain',
]

const endpointRequest = field('Idempotency key for opening this Session endpoint. Reuse only for the same placement.')
const sessionIdField = field('Exact recipient Session ID.')
const workspaceIdField = field('Exact Workspace ID. Omit to inherit the caller Workspace.')
const cwdField = field('Absolute directory for the endpoint. Omit to inherit the caller directory.')
const messageRequest = field('Idempotency key for this message. Reuse only for the same envelope and body.')
const messageField = field('Opaque message body delivered to the recipient Session.')

const openParameters = parameters({
  request_id: endpointRequest,
  workspace_id: workspaceIdField,
  cwd: cwdField,
}, ['request_id'])

const sendParameters = parameters({
  request_id: messageRequest,
  session_id: sessionIdField,
  message: messageField,
  kind: field('Optional opaque application label. The network does not interpret it.'),
  correlation_id: field('Optional opaque correlation key.'),
  reply_to: field('Optional opaque message ID being answered.'),
}, ['request_id', 'session_id', 'message'])

const receiptParameters = parameters({ request_id: messageRequest, session_id: sessionIdField }, ['request_id'])
const inspectParameters = parameters({ session_id: sessionIdField }, ['session_id'])

const definitiveSendErrors = new Set([
  'SESSION_MESSAGE_SELF',
  'SESSION_MESSAGE_ARCHIVED',
  'SESSION_MESSAGE_SUBAGENT_OWNED',
  'INVALID_ARGS',
  'UNKNOWN_TOOL',
  'TOOL_CONTEXT_UNAVAILABLE',
  'ABORTED_BEFORE_DISPATCH',
])

function endpointIdentity(owner, request) {
  const hex = createHash('sha256').update(owner).update('\0').update(request).digest('hex')
  const variant = ((parseInt(hex[16], 16) & 3) | 8).toString(16)
  return `session-${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function isArchived(registry, sessionId) {
  return registry.archivedSessionIds?.includes(sessionId) ?? false
}

function getAgent(ctx, sessionId) {
  return ctx.agents?.get?.(sessionId)
}

function workspaceDirectory(ctx, workspace) {
  if (!workspace) return undefined
  return ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)
}

function placement(ctx, workspace, cwd) {
  if (typeof cwd !== 'string' || !cwd) throw new Error('Session endpoint has no directory')
  return compact({ cwd, workspaceId: workspace?.id, workspace: workspace?.title })
}

async function resolvePlacement(ctx, caller, args) {
  if (args.workspace_id !== undefined && args.cwd !== undefined) {
    throw new TypeError('Choose workspace_id or cwd')
  }
  const registry = ctx.workspaceRegistry
  const workspaces = registry.list()
  if (args.workspace_id !== undefined) {
    text(args.workspace_id, 'workspace_id', 256)
    const workspace = workspaces.find(item => item.id === args.workspace_id)
    if (!workspace) throw new Error(`Workspace ${args.workspace_id} was not found`)
    return placement(ctx, workspace, workspaceDirectory(ctx, workspace))
  }
  if (args.cwd !== undefined) {
    text(args.cwd, 'cwd', 4096)
    if (!isAbsolute(args.cwd)) throw new TypeError('cwd must be an absolute directory')
    const cwd = resolve(args.cwd)
    const workspace = await registry.resolveByPath(cwd)
    return placement(ctx, workspace, cwd)
  }

  const current = workspaces.find(item => item.sessionIds?.includes(caller.id))
  if (current) return placement(ctx, current, workspaceDirectory(ctx, current))

  const currentCwd = ctx.workingDirectory.get(caller.session)
  if (typeof currentCwd !== 'string' || !isAbsolute(currentCwd)) {
    throw new Error('The caller has no absolute working directory')
  }
  const cwd = resolve(currentCwd)
  const workspace = await registry.resolveByPath(cwd)
  return placement(ctx, workspace, workspaceDirectory(ctx, workspace) ?? cwd)
}

function validateEndpointSession(observation, record) {
  const header = observation.header
  if (header.id !== record.sessionId || header.cwd !== record.cwd || header.parentSession || header.origin === 'subagent') {
    throw new Conflict(`Session ${record.sessionId} has a different directory or owner`)
  }
}

function endpointResult(row, reused = false, warning) {
  return compact({
    request_id: row.request,
    session_id: row.sessionId,
    workspace_id: row.workspaceId,
    workspace: row.workspace,
    cwd: row.cwd,
    state: row.state,
    reused,
    warning,
  })
}

async function openEndpoint(ctx, store, args, exec) {
  const caller = topLevel(exec)
  const input = supplied(args)
  const request = checkKey(input.request_id)
  const selected = await resolvePlacement(ctx, caller, input)
  const fingerprint = digest([selected.workspaceId ?? null, selected.cwd])
  const operation = requestKey(caller.id, request)

  return store.once(`open:${operation}`, fingerprint, async () => {
    const table = await store.table('endpoints')
    let row = table.get(operation)
    const sessionId = endpointIdentity(caller.id, request)
    if (row && row.fingerprint !== fingerprint) {
      throw new Conflict(`request_id ${request} already has a different endpoint placement`)
    }
    if (row && row.sessionId !== sessionId) throw new Conflict('Stored endpoint address does not match the request')
    if (!row) {
      row = await store.save('endpoints', operation, {
        owner: caller.id,
        request,
        fingerprint,
        sessionId,
        workspaceId: selected.workspaceId,
        workspace: selected.workspace,
        cwd: selected.cwd,
        time: Date.now(),
        state: 'reserved',
      })
    }

    if (isArchived(ctx.workspaceRegistry, sessionId)) {
      const archived = await store.save('endpoints', operation, { ...row, state: 'archived' })
      return endpointResult(archived, true, 'Session is archived and was not recreated.')
    }

    const prior = await observe(ctx, sessionId, exec.signal, 'none')
    if (prior) {
      validateEndpointSession(prior, row)
      const ready = await store.save('endpoints', operation, { ...row, state: 'ready' })
      return endpointResult(ready, true)
    }
    if (row.state !== 'reserved' && row.state !== 'unknown') {
      return endpointResult(row, true, 'The original endpoint is unavailable. No replacement was created.')
    }

    try {
      exec.signal.throwIfAborted()
      const created = await ctx.sessionController.create(compact({
        sessionId,
        ...(selected.workspaceId ? { workspaceId: selected.workspaceId } : { cwd: selected.cwd }),
      }))
      if (created.sessionId !== sessionId) throw new Error('Host returned a different Session ID')
      const persisted = await observe(ctx, sessionId, exec.signal, 'none')
      if (!persisted) throw new Error('Host did not confirm Session persistence')
      validateEndpointSession(persisted, row)
      const ready = await store.save('endpoints', operation, { ...row, state: 'ready' })
      return endpointResult(ready)
    } catch (error) {
      const unknown = await store.save('endpoints', operation, { ...row, state: 'unknown' })
      return endpointResult(unknown, false, String(error?.message ?? error))
    }
  })
}

function envelope(row) {
  const header = compact({
    version: 1,
    id: row.request,
    kind: row.kind,
    correlation_id: row.correlationId,
    reply_to: row.replyTo,
    payload: row.fingerprint.slice(0, 24),
  })
  return `[DSH-SESSION-NETWORK v1 ${JSON.stringify(header)}]`
}

function deliveryReceipt(row, reused, warning) {
  return compact({
    request_id: row.request,
    session_id: row.target,
    status: row.status,
    message_id: row.messageId,
    kind: row.kind,
    correlation_id: row.correlationId,
    reply_to: row.replyTo,
    code: row.code,
    reused,
    warning: warning ?? (row.status === 'unknown'
      ? 'Delivery is unconfirmed. Query session_receipt before deciding whether to send anything else. The network will not resend automatically.'
      : undefined),
  })
}

async function findDeliveredMessage(ctx, row, signal) {
  const observation = await observe(ctx, row.target, signal)
  if (!observation) return undefined
  try {
    const prefix = `Session ${row.owner} sent a message: ${envelope(row)}\n`
    let upper = observation.data.seq
    const first = observation.inheritedEventCount ?? 0
    while (upper > first) {
      signal.throwIfAborted()
      const lower = Math.max(first, upper - 256)
      for (const event of await observation.data.readEvents(lower, upper)) {
        for (const message of inputs(event)) {
          if (message?.source?.kind !== 'agent-message' || message.source.senderSessionId !== row.owner) continue
          const body = message.content?.map(block => block.text ?? '').join('') ?? ''
          if (body.startsWith(prefix)) return message.id
        }
      }
      upper = lower
    }
  } finally {
    observation[Symbol.dispose]?.()
  }
}

async function reconcile(ctx, store, key, row, signal) {
  if (row.status !== 'unknown') return row
  const messageId = await findDeliveredMessage(ctx, row, signal)
  if (!messageId) return row
  const target = getAgent(ctx, row.target)
  if (target && ctx.sessions?.flush && !await ctx.sessions.flush(target.session)) return row
  return store.save('messages', key, { ...row, status: 'accepted', messageId, code: undefined })
}

function resultCode(result) {
  return result?.error?.info?.code ?? result?.error?.code
}

function definitiveCode(code) {
  return typeof code === 'string' && (definitiveSendErrors.has(code)
    || /^session\/(not-found|writer-held|workspace-attach-failed)$/.test(code))
}

async function dispatch(ctx, exec, row, message) {
  let nested
  try {
    nested = await ctx.tools.execute({
      agent: exec.agent,
      signal: exec.signal,
      calls: [{
        id: `call_${randomUUID()}`,
        type: 'tool-call',
        name: 'session_send_message',
        arguments: JSON.stringify({ session_id: row.target, message: `${envelope(row)}\n${message}` }),
      }],
    })
  } catch (error) {
    const code = error?.info?.code ?? error?.code
    return definitiveCode(code) ? { status: 'rejected', code } : { status: 'unknown', code }
  }
  for (const context of nested.additionalContexts ?? []) exec.deferContext?.(context)
  if (nested.concluded) exec.concludeTurn?.()
  const result = nested.results?.[0]?.result
  const code = resultCode(result)
  if (result?.isError) return definitiveCode(code) ? { status: 'rejected', code } : { status: 'unknown', code }
  if (!result?.value?.message_id) return { status: 'unknown', code }
  const target = getAgent(ctx, row.target)
  if (target && ctx.sessions?.flush && !await ctx.sessions.flush(target.session)) return { status: 'unknown' }
  return { status: 'accepted', messageId: result.value.message_id }
}

async function sendMessage(ctx, store, args, exec) {
  const owner = topLevel(exec).id
  const input = supplied(args)
  const request = checkKey(input.request_id)
  const target = checkKey(input.session_id, 'session_id')
  const message = text(input.message, 'message')
  const kind = input.kind === undefined ? undefined : text(input.kind, 'kind', 128)
  const correlationId = input.correlation_id === undefined
    ? undefined
    : text(input.correlation_id, 'correlation_id', 256)
  const replyTo = input.reply_to === undefined ? undefined : text(input.reply_to, 'reply_to', 256)
  if (target === owner) throw new Error('session_send requires another Session')

  const key = requestKey(owner, request)
  const fingerprint = digest([owner, request, target, kind, correlationId, replyTo, message])
  return store.once(`send:${key}`, fingerprint, async () => {
    const table = await store.table('messages')
    const existing = table.get(key)
    if (existing && existing.fingerprint !== fingerprint) {
      throw new Conflict('request_id already used with different message content or target')
    }
    if (existing) {
      try {
        return deliveryReceipt(await reconcile(ctx, store, key, existing, exec.signal), true)
      } catch {
        return deliveryReceipt(existing, true)
      }
    }

    const row = compact({
      owner,
      request,
      fingerprint,
      target,
      kind,
      correlationId,
      replyTo,
      time: Date.now(),
      status: 'unknown',
    })
    try {
      await store.serialize(async () => {
        exec.signal.throwIfAborted()
        const recent = Array.from(table.entries(), ([, item]) => item).filter(item =>
          item.owner === owner && item.time > row.time - 60_000)
        if (recent.length >= 60) {
          const error = new Error('Tracked message limit reached for this sender (60 per minute)')
          error.code = 'SESSION_NETWORK_RATE_LIMIT'
          throw error
        }
        await store.save('messages', key, row)
      })
    } catch (error) {
      if (error?.code !== 'SESSION_NETWORK_RATE_LIMIT') throw error
      const rejected = await store.save('messages', key, { ...row, status: 'rejected', code: error.code })
      return deliveryReceipt(rejected, false, error.message)
    }

    try {
      const outcome = await dispatch(ctx, exec, row, message)
      const saved = await store.save('messages', key, { ...row, ...outcome })
      return deliveryReceipt(saved, false)
    } catch (error) {
      const saved = await store.save('messages', key, { ...row, status: 'unknown', code: error?.code })
      return deliveryReceipt(saved, false)
    }
  })
}

async function messageReceipt(ctx, store, args, exec) {
  const owner = topLevel(exec).id
  const input = supplied(args, true)
  const request = checkKey(input.request_id)
  const target = input.session_id === undefined ? undefined : checkKey(input.session_id, 'session_id')
  const key = requestKey(owner, request)
  const active = store.active(`send:${key}`)
  if (active) await active.promise.catch(() => {})
  const row = (await store.table('messages')).get(key)
  if (!row) return compact({ request_id: request, session_id: target, status: 'not-found' })
  if (target && row.target !== target) throw new Conflict('request_id was used with a different target')
  try {
    return deliveryReceipt(await reconcile(ctx, store, key, row, exec.signal), true)
  } catch {
    return deliveryReceipt(row, true)
  }
}

async function inspectSession(ctx, store, id, signal) {
  const endpointRows = await store.table('endpoints')
  const endpoint = Array.from(endpointRows.entries(), ([, row]) => row).find(row => row.sessionId === id)
  const observation = await observe(ctx, id, signal, 'all')
  if (!observation) return compact({ session_id: id, endpoint_state: endpoint?.state, agent_status: 'not-found' })
  try {
    const projection = observation.projections?.values ?? {}
    const agent = getAgent(ctx, id)
    const workspace = ctx.workspaceRegistry.list().find(item => item.sessionIds?.includes(id))
    const pending = agent?.inbox
      ? (agent.inbox.nextStep?.length ?? 0) + (agent.inbox.nextTurn?.length ?? 0)
      : undefined
    const last = observation.data.seq
      ? (await observation.data.readEvents(observation.data.seq - 1, observation.data.seq))[0]
      : undefined
    return compact({
      session_id: id,
      endpoint_state: endpoint?.state,
      cwd: observation.header.cwd,
      workspace_id: workspace?.id ?? endpoint?.workspaceId,
      workspace: workspace?.title ?? endpoint?.workspace,
      title: projection.title,
      archived: isArchived(ctx.workspaceRegistry, id),
      agent_status: agent?.status ?? 'not-loaded',
      pending_messages: pending,
      last_activity: last?.time,
    })
  } finally {
    observation[Symbol.dispose]?.()
  }
}

function register(ctx, tool) {
  ctx.effect(() => ctx.tools.register(tool))
}

export function apply(ctx) {
  const store = openNetworkStore(ctx)
  register(ctx, {
    name: 'session_open',
    host: 'independent',
    description: 'Open one durable top-level Session endpoint. The network creates no task and sends no initial message.',
    parameters: openParameters,
    output,
    execute: (args, exec) => openEndpoint(ctx, store, args, exec),
  })
  register(ctx, {
    name: 'session_send',
    host: 'independent',
    description: 'Deliver one opaque message to a Session with a durable idempotency key and delivery receipt.',
    parameters: sendParameters,
    output,
    execute: (args, exec) => sendMessage(ctx, store, args, exec),
  })
  register(ctx, {
    name: 'session_receipt',
    host: 'independent',
    description: 'Inspect one message delivery receipt without resending it.',
    parameters: receiptParameters,
    output,
    execute: (args, exec) => messageReceipt(ctx, store, args, exec),
  })
  register(ctx, {
    name: 'session_inspect',
    host: 'independent',
    description: 'Inspect one exact Session endpoint without waking it.',
    parameters: inspectParameters,
    output,
    execute: async (args, exec) => {
      topLevel(exec)
      return inspectSession(ctx, store, checkKey(supplied(args).session_id, 'session_id'), exec.signal)
    },
  })
}
