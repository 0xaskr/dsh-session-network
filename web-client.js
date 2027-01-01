/** DSH Web transport. Keep wire names and response formats out of the CLI. */
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { nameSession } from './ledger.js'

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
    if (value.type !== 'matches') throw new Error('Invalid DSH search response')
    for (const { sessionId, title, field, snippet } of value.items) {
      if (typeof sessionId !== 'string' || !sessionId || typeof field !== 'string' || typeof snippet !== 'string') {
        throw new Error('Invalid DSH search match')
      }
      items.push({ session_id: sessionId, title, field, snippet })
    }
  }
}

export async function runWeb(command, input, loginUrl, timeout = AbortSignal.timeout(35_000)) {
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
