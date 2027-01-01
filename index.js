/** Minimal transport and endpoint primitives for communication between top-level Sessions. */
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import {
  checkKey,
  compact,
  Conflict,
  digest,
  field,
  nameSession,
  observe,
  output,
  parameters,
  requestKey,
  releaseObservation,
  supplied,
  text,
  topLevel,
} from './ledger.js'
import { openNetworkStore } from './network-store.js'

export const name = 'dsh-session-network'
export const inject = [
  'tools',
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
  title: field('Short, descriptive sidebar title for the new Session. Defaults to request_id. Retries preserve existing titles.'),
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

function endpointIdentity(owner, request) {
  const hex = createHash('sha256').update(owner).update('\0').update(request).digest('hex')
  const variant = ((parseInt(hex[16], 16) & 3) | 8).toString(16)
  return `session-${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function isArchived(registry, sessionId) {
  return registry.archivedSessionIds?.includes(sessionId) ?? false
}

function workspaceDirectory(ctx, workspace) {
  if (!workspace) return undefined
  return ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)
}

function placement(workspace, cwd) {
  if (typeof cwd !== 'string' || !cwd) throw new Error('Session endpoint has no directory')
  return compact({ cwd, workspaceId: workspace?.id, workspace: workspace?.title })
}

// Match the path spelling the Session controller records in the header.
async function canonicalDirectory(ctx, cwd) {
  const fs = ctx.get?.('fs')
  return fs === undefined ? cwd : fs.processPath(await fs.resolve(cwd))
}

async function directoryPlacement(ctx, path) {
  const cwd = resolve(path)
  const workspace = await ctx.workspaceRegistry.resolveByPath(cwd)
  return placement(workspace, workspaceDirectory(ctx, workspace) ?? await canonicalDirectory(ctx, cwd))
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
    return placement(workspace, workspaceDirectory(ctx, workspace))
  }
  if (args.cwd !== undefined) {
    text(args.cwd, 'cwd', 4096)
    if (!isAbsolute(args.cwd)) throw new TypeError('cwd must be an absolute directory')
    return directoryPlacement(ctx, args.cwd)
  }

  const current = workspaces.find(item => item.sessionIds?.includes(caller.id))
  if (current) return placement(current, workspaceDirectory(ctx, current))

  const currentCwd = ctx.workingDirectory.get(caller.session)
  if (typeof currentCwd !== 'string' || !isAbsolute(currentCwd)) {
    throw new Error('The caller has no absolute working directory')
  }
  return directoryPlacement(ctx, currentCwd)
}

function validateEndpointHeader(observation, record) {
  const header = observation.header
  if (header.id !== record.sessionId || header.cwd !== record.cwd || header.parentSession || header.origin === 'subagent') {
    throw new Conflict(`Session ${record.sessionId} has a different directory or owner`)
  }
}

async function storedPlacement(ctx, input, row) {
  if (input.workspace_id !== undefined && input.cwd !== undefined) {
    throw new TypeError('Choose workspace_id or cwd')
  }
  // Older releases reserved the symlink spelling and then failed header validation.
  const storedCwd = row.workspaceId === undefined && row.state === 'unknown'
    ? await canonicalDirectory(ctx, row.cwd)
    : row.cwd
  if (input.workspace_id !== undefined) {
    text(input.workspace_id, 'workspace_id', 256)
    if (input.workspace_id !== row.workspaceId) {
      throw new Conflict(`request_id ${row.request} already has a different endpoint placement`)
    }
  } else if (input.cwd !== undefined) {
    text(input.cwd, 'cwd', 4096)
    if (!isAbsolute(input.cwd)) throw new TypeError('cwd must be an absolute directory')
    const cwd = resolve(input.cwd)
    if (cwd !== storedCwd) {
      const selected = await directoryPlacement(ctx, cwd).catch(() => undefined)
      const matches = row.workspaceId === undefined
        ? selected?.cwd === storedCwd
        : selected?.workspaceId === row.workspaceId
      if (!matches) {
        throw new Conflict(`request_id ${row.request} already has a different endpoint placement`)
      }
    }
  }
  return compact({ workspaceId: row.workspaceId, workspace: row.workspace, cwd: storedCwd })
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

async function confirmEndpoint(ctx, store, operation, row, observation, reused) {
  validateEndpointHeader(observation, row)
  if (row.workspaceId !== undefined) {
    const registry = ctx.workspaceRegistry
    let owner = registry.resolveBySession(row.sessionId)
    // Only repair an explicit creation failure, never a subsequent user move or detach.
    if (!owner && row.pendingAttach) {
      const workspace = registry.get(row.workspaceId)
      if (workspaceDirectory(ctx, workspace) !== row.cwd) {
        throw new Conflict(`Original workspace ${row.workspaceId} is missing or has moved`)
      }
      try {
        await workspace.attachSession(row.sessionId)
      } catch (error) {
        return endpointResult(row, true, String(error?.message ?? error))
      }
      owner = registry.resolveBySession(row.sessionId)
    }
    if (owner?.id !== row.workspaceId) {
      throw new Conflict(`Session ${row.sessionId} is not attached to workspace ${row.workspaceId}`)
    }
  }
  const current = observation.projections?.values.title
  // Only a pending initial title can trigger a write. Never overwrite a later user rename.
  const naming = row.pendingTitle && !current
    ? await nameSession(args => ctx.sessionController.rename(args), row.sessionId, row.pendingTitle)
    : compact({ title: current ?? undefined })
  const ready = await store.save('endpoints', operation, {
    ...row,
    state: 'ready',
    pendingAttach: undefined,
    pendingTitle: naming.warning ? row.pendingTitle : undefined,
  })
  return { ...endpointResult(ready, reused), ...naming }
}

async function openEndpoint(ctx, store, args, exec) {
  const caller = topLevel(exec)
  const input = supplied(args)
  const request = checkKey(input.request_id)
  const operation = requestKey(caller.id, request)
  const table = await store.table('endpoints')
  const existing = table.get(operation)
  const selected = existing ? await storedPlacement(ctx, input, existing) : await resolvePlacement(ctx, caller, input)
  const fingerprint = existing?.fingerprint ?? digest([selected.workspaceId ?? null, selected.cwd])

  return store.once(`open:${operation}`, fingerprint, async () => {
    let row = table.get(operation)
    const sessionId = endpointIdentity(caller.id, request)
    if (row && row.fingerprint !== fingerprint) {
      throw new Conflict(`request_id ${request} already has a different endpoint placement`)
    }
    if (row && row.sessionId !== sessionId) throw new Conflict('Stored endpoint address does not match the request')
    if (row && row.cwd !== selected.cwd) {
      row = { ...row, cwd: selected.cwd, fingerprint: digest([row.workspaceId ?? null, selected.cwd]) }
    }
    if (!row) {
      row = await store.save('endpoints', operation, {
        owner: caller.id,
        request,
        fingerprint,
        pendingTitle: input.title === undefined ? request : text(input.title, 'title').trim(),
        sessionId,
        workspaceId: selected.workspaceId,
        workspace: selected.workspace,
        cwd: selected.cwd,
        time: Date.now(),
        state: 'reserved',
      })
    }

    if (isArchived(ctx.workspaceRegistry, sessionId)) {
      const archived = await store.save('endpoints', operation, { ...row, state: 'archived', pendingAttach: undefined })
      return endpointResult(archived, true, 'Session is archived and was not recreated.')
    }

    const prior = await observe(ctx, sessionId, exec.signal, 'all')
    if (prior) {
      try {
        return await confirmEndpoint(ctx, store, operation, row, prior, true)
      } finally {
        releaseObservation(prior)
      }
    }
    if (row.pendingAttach || (row.state !== 'reserved' && row.state !== 'unknown')) {
      // Keep the confirmed reservation as a guard against recreating a deleted Session.
      return endpointResult({ ...row, state: 'unavailable' }, true, 'The original endpoint is unavailable. No replacement was created.')
    }

    let persisted
    try {
      exec.signal.throwIfAborted()
      const created = await ctx.sessionController.create(compact({
        sessionId,
        ...(selected.workspaceId ? { workspaceId: selected.workspaceId } : { cwd: selected.cwd }),
      }))
      if (created.sessionId !== sessionId) throw new Error('Host returned a different Session ID')
      persisted = await observe(ctx, sessionId, exec.signal, 'all')
      if (!persisted) throw new Error('Host did not confirm Session persistence')
      return await confirmEndpoint(ctx, store, operation, row, persisted, false)
    } catch (error) {
      const attachFailed = row.workspaceId !== undefined && error?.code === 'session/workspace-attach-failed'
        && error.details?.sessionId === sessionId && error.details.workspaceId === row.workspaceId
      const unknown = await store.save('endpoints', operation, {
        ...row, state: 'unknown', pendingAttach: attachFailed || undefined,
      })
      return endpointResult(unknown, false, String(error?.message ?? error))
    } finally {
      releaseObservation(persisted)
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

// DSH rejects UNKNOWN_TOOL before dispatch. Older installs recorded it as unknown.
function missingDeliveryTool(row) {
  return row.code === 'UNKNOWN_TOOL' && row.status !== 'accepted' && !row.messageId
}

function messageResult(row, reused, warning) {
  const missing = missingDeliveryTool(row)
  return compact({
    request_id: row.request,
    session_id: row.target,
    status: row.status,
    retryable: missing || (row.status === 'rejected' && row.code === 'SESSION_NETWORK_RATE_LIMIT') || undefined,
    message_id: row.messageId,
    kind: row.kind,
    correlation_id: row.correlationId,
    reply_to: row.replyTo,
    code: row.code,
    reused,
    warning: missing
      ? 'session_send_message is unavailable. Check tool-session-control and Session permissions, then retry the same request.'
      : warning,
  })
}

const definiteRejections = new Set([
  'UNKNOWN_TOOL',
  'SESSION_MESSAGE_SELF',
  'SESSION_MESSAGE_ARCHIVED',
  'SESSION_MESSAGE_SUBAGENT_OWNED',
  'session/not-found',
  'session/agent-busy',
  'session/writer-held',
])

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
    return { status: code === 'UNKNOWN_TOOL' ? 'rejected' : 'unknown', code }
  }
  for (const context of nested.additionalContexts ?? []) exec.deferContext?.(context)
  if (nested.concluded) exec.concludeTurn?.()
  const result = nested.results?.[0]?.result
  const code = result?.error?.info?.code ?? result?.error?.code
  if (result?.isError) return { status: definiteRejections.has(code) ? 'rejected' : 'unknown', code }
  if (!result?.value?.message_id) return { status: 'unknown', code }
  return { status: 'accepted', messageId: result.value.message_id }
}

function recentWindow(table, windows, owner, now) {
  let window = windows.get(owner)
  if (!window) {
    window = new Map()
    for (const [key, item] of table.entries()) {
      if (item.owner === owner && item.time > now - 60_000 && !missingDeliveryTool(item)) window.set(key, item.time)
    }
    windows.set(owner, window)
  }
  for (const [key, time] of window) {
    if (time <= now - 60_000) window.delete(key)
  }
  if (window.size === 0) windows.delete(owner)
  return window
}

async function unknownMessage(store, key, row, error) {
  const unknown = {
    ...row,
    status: 'unknown',
    // A post-dispatch failure cannot prove the message was never delivered.
    code: 'SESSION_NETWORK_RESULT_UNKNOWN',
  }
  try {
    const saved = await store.save('messages', key, unknown)
    return messageResult(saved, false, String(error?.message ?? error))
  } catch {
    // The initial row was persisted before dispatch, so returning unknown is
    // safer than converting an already-delivered message to rejected.
    return messageResult(unknown, false, String(error?.message ?? error))
  }
}

async function sendMessage(ctx, store, windows, args, exec) {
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
    if (existing && !missingDeliveryTool(existing)) return messageResult(existing, true)

    const row = compact({
      owner,
      request,
      fingerprint,
      target,
      kind,
      correlationId,
      replyTo,
      status: 'unknown',
    })
    if (!ctx.tools.get('session_send_message', exec.agent)) {
      return messageResult({ ...row, status: 'rejected', code: 'UNKNOWN_TOOL' }, false)
    }
    const admitted = await store.serialize(async () => {
      exec.signal.throwIfAborted()
      row.time = Date.now()
      const window = recentWindow(table, windows, owner, row.time)
      if (window.size >= 60) return false
      await store.save('messages', key, row)
      window.set(key, row.time)
      windows.set(owner, window)
      return true
    })
    if (!admitted) {
      return messageResult({ ...row, status: 'rejected', code: 'SESSION_NETWORK_RATE_LIMIT' }, false,
        'Tracked message limit reached for this sender (60 per minute). Retry the same request later.')
    }

    try {
      const outcome = await dispatch(ctx, exec, row, message)
      try {
        const saved = await store.save('messages', key, { ...row, ...outcome })
        // A registry change between lookup and dispatch can still remove the tool.
        if (missingDeliveryTool(saved)) windows.get(owner)?.delete(key)
        return messageResult(saved, false)
      } catch (error) {
        return unknownMessage(store, key, row, error)
      }
    } catch (error) {
      return unknownMessage(store, key, row, error)
    }
  })
}

function register(ctx, tool) {
  ctx.effect(() => ctx.tools.register(tool))
}

export function apply(ctx) {
  const store = openNetworkStore(ctx)
  const recentMessages = new Map()
  register(ctx, {
    name: 'session_open',
    host: 'independent',
    description: 'Open and name one durable top-level Session. Choose a short title describing its purpose. No task or initial message is sent.',
    parameters: openParameters,
    output,
    execute: (args, exec) => openEndpoint(ctx, store, args, exec),
  })
  register(ctx, {
    name: 'session_send',
    host: 'independent',
    description: 'Deliver one opaque message to a Session with a durable idempotency key and send result.',
    parameters: sendParameters,
    output,
    execute: (args, exec) => sendMessage(ctx, store, recentMessages, args, exec),
  })
}
