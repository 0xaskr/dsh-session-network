/** DSH Web transport. Keep wire names and response formats out of the CLI. */
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { compact, nameSession } from './ledger.js'

async function login(loginUrl, signal) {
  const url = URL.parse(loginUrl)
  // fetch includes the full URL in its error if it contains user credentials.
  if (!url?.searchParams.get('token') || url.username || url.password || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Set DSH_LOGIN_URL to the full login URL printed by dsh web')
  }
  const base = new URL('.', url)
  const connect = new URL('connect', base)
  connect.searchParams.set('token', url.searchParams.get('token'))
  const response = await fetch(connect, { redirect: 'manual', signal })
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  if (response.status !== 302 || !cookie) throw new Error(`DSH Web login failed (HTTP ${response.status})`)
  return { base, cookie }
}

async function search(socket, request, signal) {
  const streamId = randomUUID()
  const items = []
  socket.send(JSON.stringify({
    type: 'open', streamId, endpoint: 'session/searchStream', payload: { args: { request } },
  }))
  for await (const [event] of on(socket, 'message', { signal })) {
    const frame = JSON.parse(event.data)
    if (frame.streamId !== streamId) continue
    if (frame.type === 'error') throw new Error(frame.error.message)
    if (frame.type !== 'item') throw new Error('DSH search ended before reporting coverage')
    const value = frame.value
    if (value.type === 'done') {
      if (value.available === false) throw new Error('Session search is disabled on this Host')
      if (value.available !== true || typeof value.hasMore !== 'boolean' || typeof value.complete !== 'boolean') {
        throw new Error('Invalid DSH search coverage')
      }
      return { items, has_more: value.hasMore, complete: value.complete }
    }
    if (value.type !== 'matches' || !Array.isArray(value.items)) throw new Error('Invalid DSH search response')
    for (const { sessionId, title, field, snippet } of value.items) {
      if (typeof sessionId !== 'string' || !sessionId || (title != null && typeof title !== 'string')
        || typeof field !== 'string' || typeof snippet !== 'string') {
        throw new Error('Invalid DSH search match')
      }
      items.push({ session_id: sessionId, title, field, snippet })
    }
  }
}

// History also contains runtime context, model-only replacements and tool traffic.
// Expose only original conversation text, never the raw event or its stream.
function conversationMessage(event) {
  if (event.surfaceOp !== 'append') return
  const assistant = event.type === 'assistant/message'
  if (!assistant && event.type !== 'user/message') return
  const message = assistant ? event.data?.message : event.data
  if (!Array.isArray(message?.content)) throw new Error('Invalid DSH message')
  const source = assistant ? undefined : message.source
  if (!assistant && source?.kind !== 'user' && source?.kind !== 'agent-message') return
  const text = message.content.filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('')
  if (!text) return
  return compact({
    seq: event.seq,
    role: assistant ? 'assistant' : 'user',
    text,
    request_id: source?.kind === 'user' && typeof source.rpcId === 'string' ? source.rpcId : undefined,
    sender_session_id: source?.kind === 'agent-message' && typeof source.senderSessionId === 'string' ? source.senderSessionId : undefined,
  })
}

export async function readSession(rpc, { session_id: sessionId, limit, before, after = -1, wait_ms: waitMs }) {
  const request = { address: { kind: 'session', sessionId }, maxMessages: limit, beforeSeq: before }
  let reason
  if (waitMs !== undefined) {
    const wait = await rpc('session/wait', { sessionId, timeoutMs: waitMs, afterSeq: after, maxMessages: 1 })
    if (!['idle', 'timeout', 'input-required'].includes(wait?.reason)
      || !Number.isSafeInteger(wait.state?.cursor) || wait.state.cursor < -1) {
      throw new Error('Invalid DSH wait response')
    }
    reason = wait.reason
    // Avoid mixing a later turn with the state observed by wait.
    request.throughSeq = wait.state.cursor
  }
  const { records, cursor, hasMore } = await rpc('session/events', request)
  if (!Array.isArray(records) || !Number.isSafeInteger(cursor) || cursor < -1
    || (request.throughSeq !== undefined && cursor !== request.throughSeq)
    || typeof hasMore !== 'boolean' || (hasMore && !records.length)) {
    throw new Error('Invalid DSH history page')
  }
  const messages = []
  let previous = -1
  for (const { type, event } of records) {
    if (type !== 'event' || !Number.isSafeInteger(event?.seq) || event.seq <= previous
      || event.seq > cursor || (before !== undefined && event.seq >= before)) {
      throw new Error('Invalid DSH history record')
    }
    previous = event.seq
    if (event.seq <= after) continue
    const message = conversationMessage(event)
    if (message) messages.push(message)
  }
  // A page can contain only filtered events. Advance by the raw cut, not by visible text.
  const first = records[0]?.event.seq
  const older = hasMore && first > after + 1
  return compact({ session_id: sessionId, cursor, reason, messages, has_more: older, next_before: older ? first : undefined })
}

export async function runWeb(command, input, loginUrl, timeout = AbortSignal.timeout(35_000 + (input.wait_ms ?? 0))) {
  const { base, cookie } = await login(loginUrl, timeout)
  // Closing this socket releases the API peer issued by /connect, including for unary calls.
  const socket = new WebSocket(new URL('api/remote.mux', base), { headers: { cookie } })
  const closed = new AbortController()
  const signal = AbortSignal.any([timeout, closed.signal])
  socket.onclose = socket.onerror = () => closed.abort(new Error('DSH Web connection closed'))

  async function rpc(method, request) {
    const rpcId = randomUUID()
    const response = await fetch(new URL('api/' + method, base), {
      method: 'POST',
      redirect: 'error',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId, method, payload: { args: { request } },
      }),
      signal,
    })
    if (!response.ok) throw new Error(`DSH Web request failed (HTTP ${response.status})`)
    const reply = await response.json()
    if (reply.rpcId !== rpcId || reply.type !== 'server-response') throw new Error('Invalid DSH Web response')
    if (!reply.result.ok) throw new Error(reply.result.error.message)
    return reply.result.value
  }

  try {
    await once(socket, 'open', { signal })
    switch (command) {
      case 'open': {
        const placement = input.workspace_id ? { workspaceId: input.workspace_id } : { cwd: input.cwd }
        const { sessionId } = await rpc('session/create', placement)
        if (!sessionId) throw new Error('DSH did not return a Session ID')
        const title = input.title || `Session ${sessionId.slice(-8)}`
        const naming = await nameSession(args => rpc('session/rename', args), sessionId, title)
        return { session_id: sessionId, ...naming }
      }
      case 'send': {
        const { accepted } = await rpc('session/prompt', {
          sessionId: input.session_id,
          requestId: input.request_id,
          mode: input.mode,
          content: [{ type: 'text', text: input.message }],
        })
        if (accepted !== true) throw new Error('DSH did not confirm prompt admission')
        return { request_id: input.request_id, accepted }
      }
      case 'read': return await readSession(rpc, input)
      case 'search': return await search(socket, input, signal)
      default: throw new Error('Unknown command')
    }
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    socket.close()
  }
}
