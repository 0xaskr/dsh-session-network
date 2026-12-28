import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from './index.js'

function makeObservation(id, workspaceId, cwd) {
  const events = []
  return {
    header: { id, cwd, workspaceId },
    projections: { values: {} },
    inheritedEventCount: 0,
    events,
    data: {
      isEmpty: true,
      seq: 0,
      readEvents: async (from, to) => events.slice(from, to),
    },
    [Symbol.dispose]() {},
  }
}

function fixture(t) {
  const controller = new AbortController()
  const workspace = {
    id: 'workspace-dsa',
    defaultEnvironmentId: 'environment-dsa',
    title: 'dsa_train/pallas-kernel',
    sessionIds: ['session-caller'],
  }
  const workspaces = [workspace]
  const environments = new Map([['environment-dsa', '/work/dsa']])
  const sessions = new Map([['session-caller', makeObservation('session-caller', workspace.id, '/work/dsa')]])
  const agents = new Map()
  const registered = []
  const tables = { endpoints: new Map(), messages: new Map() }
  const observeCalls = []
  let sendCount = 0
  let failNextSend = false
  let insertThenFail = false

  const caller = {
    id: 'session-caller',
    session: { header: { id: 'session-caller', cwd: '/work/dsa', agentPreset: 'standard' } },
    status: 'idle',
    inbox: { nextStep: [], nextTurn: [] },
  }
  agents.set(caller.id, caller)
  const exec = { signal: controller.signal, agent: caller }

  const create = t.mock.fn(async request => {
    const id = request.sessionId ?? `session-created-${sessions.size}`
    const existing = sessions.get(id)
    if (existing && !existing.data.isEmpty) return { sessionId: `session-minted-${sessions.size}` }
    const cwd = request.workspaceId
      ? environments.get(workspaces.find(item => item.id === request.workspaceId).defaultEnvironmentId)
      : request.cwd
    if (!existing) sessions.set(id, makeObservation(id, request.workspaceId, cwd))
    const observation = sessions.get(id)
    const agent = agents.get(id) ?? {
      id,
      session: { header: observation.header },
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [] },
    }
    agents.set(id, agent)
    const selectedWorkspace = workspaces.find(item => item.id === request.workspaceId)
    if (selectedWorkspace && !selectedWorkspace.sessionIds.includes(id)) selectedWorkspace.sessionIds.push(id)
    return { sessionId: id }
  })

  const nativeSend = async (request, packet) => {
    sendCount++
    if (failNextSend) {
      failNextSend = false
      return { isError: true, error: { info: { code: 'ABORTED' }, message: 'delivery outcome is unknown' } }
    }
    const recipient = sessions.get(request.session_id)
    if (!recipient) {
      return { isError: true, error: { info: { code: 'session/not-found' }, message: 'session not found' } }
    }
    const message = {
      id: `message-${sendCount}`,
      source: { kind: 'agent-message', form: 'relay', senderSessionId: packet.agent.id },
      content: [{ type: 'text', text: `Session ${packet.agent.id} sent a message: ${request.message}` }],
    }
    recipient.events.push({
      type: 'agent/inbox/spliced',
      data: { target: 'step', start: recipient.events.length, inserted: [message] },
    })
    recipient.data.isEmpty = false
    recipient.data.seq = recipient.events.length
    agents.get(request.session_id)?.inbox.nextStep.push(message)
    if (insertThenFail) {
      insertThenFail = false
      return { isError: true, error: { info: { code: 'ABORTED' }, message: 'cancelled after insertion' } }
    }
    return { isError: false, value: { message_id: message.id }, content: [] }
  }

  const toolBatch = t.mock.fn(async packet => {
    const call = packet.calls[0]
    const request = JSON.parse(call.arguments)
    return { results: [{ callId: call.id, result: await nativeSend(request, packet) }], additionalContexts: [], concluded: false }
  })

  const storageDomain = {
    open: async spec => ({
      table: name => ({
        get: key => tables[name].get(key),
        entries: () => tables[name].entries(),
        put: async (key, row) => tables[name].set(key, structuredClone(spec.tables[name].valueSchema.parse(row))),
      }),
      close: async () => {},
    }),
  }
  const ctx = {
    storageDomain,
    effect: setup => setup(),
    tools: { register: tool => registered.push(tool), execute: toolBatch },
    agents,
    sessions: { flush: t.mock.fn(async () => true) },
    sessionController: {
      create,
      resolveAgent: t.mock.fn(async id => agents.has(id) ? { agent: agents.get(id) } : { error: new Error('missing agent') }),
    },
    sessionQuery: {
      observeSession: async (id, options) => {
        observeCalls.push({ id, options })
        const observation = sessions.get(id)
        if (!observation) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return observation
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      list: () => workspaces,
      resolveByPath: async path => workspaces.find(item => environments.get(item.defaultEnvironmentId) === path),
      environments: { mainDirectory: id => environments.get(id) },
    },
    workingDirectory: { get: () => '/work/dsa' },
  }
  apply(ctx)
  const tool = name => registered.find(item => item.name === name)
  return {
    ctx,
    exec,
    caller,
    sessions,
    agents,
    registered,
    create,
    observeCalls,
    tool,
    failSend: () => { failNextSend = true },
    failAfterInsert: () => { insertThenFail = true },
    get sendCount() { return sendCount },
  }
}

async function openPeer(f) {
  return f.tool('session_open').execute({ request_id: 'peer-open' }, f.exec)
}

test('registers only the four network primitives', t => {
  const f = fixture(t)
  assert.deepEqual(f.registered.map(item => item.name), [
    'session_open', 'session_send', 'session_receipt', 'session_inspect',
  ])
})

test('opens one stable blank endpoint without creating a task or message', async t => {
  const f = fixture(t)
  const first = await f.tool('session_open').execute({ request_id: 'peer-open' }, f.exec)
  const second = await f.tool('session_open').execute({ request_id: 'peer-open' }, f.exec)
  assert.equal(first.state, 'ready')
  assert.equal(first.reused, false)
  assert.equal(second.session_id, first.session_id)
  assert.equal(second.reused, true)
  assert.equal(f.create.mock.callCount(), 1)
  assert.deepEqual(f.create.mock.calls[0].arguments[0], {
    sessionId: first.session_id,
    workspaceId: 'workspace-dsa',
  })
  assert.equal(f.sessions.get(first.session_id).events.length, 0)
})

test('conflicting placement under one open key fails before creating another endpoint', async t => {
  const f = fixture(t)
  const first = await f.tool('session_open').execute({ request_id: 'same' }, f.exec)
  await assert.rejects(
    f.tool('session_open').execute({ request_id: 'same', cwd: '/work/other' }, f.exec),
    /different endpoint placement/,
  )
  assert.equal(f.create.mock.callCount(), 1)
  assert.equal(first.state, 'ready')
})

test('rejects endpoint creation from a subagent', async t => {
  const f = fixture(t)
  f.exec.agent = { ...f.caller, session: { header: { origin: 'subagent' } } }
  await assert.rejects(f.tool('session_open').execute({ request_id: 'subagent' }, f.exec), /top-level/)
  await assert.rejects(f.tool('session_inspect').execute({ session_id: f.caller.id }, f.exec), /top-level/)
  assert.equal(f.create.mock.callCount(), 0)
})

test('delivers an opaque body with metadata and deduplicates exact sends', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  const args = {
    request_id: 'message-one',
    session_id: peer.session_id,
    kind: 'review',
    correlation_id: 'case-7',
    reply_to: 'message-zero',
    message: '  Keep this body exactly.\nDo not interpret it.  ',
  }
  const first = await f.tool('session_send').execute(args, f.exec)
  const retry = await f.tool('session_send').execute(args, f.exec)
  const receipt = await f.tool('session_receipt').execute({ request_id: args.request_id }, f.exec)
  assert.equal(first.status, 'accepted')
  assert.equal(first.reused, false)
  assert.equal(retry.message_id, first.message_id)
  assert.equal(retry.reused, true)
  assert.equal(receipt.status, 'accepted')
  assert.equal(f.sendCount, 1)
  const event = f.sessions.get(peer.session_id).events[0]
  const body = event.data.inserted[0].content[0].text
  assert.equal(event.data.inserted[0].source.senderSessionId, f.caller.id)
  assert.match(body, /DSH-SESSION-NETWORK v1/)
  assert.match(body, /"kind":"review"/)
  assert.ok(body.endsWith(args.message))
})

test('does not resend an unknown delivery and can reconcile a late insertion', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  const uncertain = { request_id: 'uncertain', session_id: peer.session_id, message: 'maybe delivered' }
  f.failSend()
  assert.equal((await f.tool('session_send').execute(uncertain, f.exec)).status, 'unknown')
  assert.equal((await f.tool('session_send').execute(uncertain, f.exec)).status, 'unknown')
  assert.equal((await f.tool('session_receipt').execute(uncertain, f.exec)).status, 'unknown')
  assert.equal(f.sendCount, 1)

  const late = { request_id: 'late', session_id: peer.session_id, message: 'inserted before cancellation' }
  f.failAfterInsert()
  assert.equal((await f.tool('session_send').execute(late, f.exec)).status, 'unknown')
  const reconciled = await f.tool('session_receipt').execute({ request_id: late.request_id }, f.exec)
  assert.equal(reconciled.status, 'accepted')
  assert.equal(f.sendCount, 2)
})

test('rejects self-send, conflicting message keys, and unknown receipt lookups', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  await assert.rejects(
    f.tool('session_send').execute({ request_id: 'self', session_id: f.caller.id, message: 'x' }, f.exec),
    /another Session/,
  )
  const first = { request_id: 'conflict', session_id: peer.session_id, message: 'one' }
  await f.tool('session_send').execute(first, f.exec)
  await assert.rejects(
    f.tool('session_send').execute({ ...first, message: 'two' }, f.exec),
    /different message content/,
  )
  assert.deepEqual(await f.tool('session_receipt').execute({ request_id: 'missing' }, f.exec), {
    request_id: 'missing',
    status: 'not-found',
  })
})

test('session_inspect reads exact history without activating the target', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  const before = f.ctx.sessionController.resolveAgent.mock.callCount()
  const result = await f.tool('session_inspect').execute({ session_id: peer.session_id }, f.exec)
  assert.equal(result.session_id, peer.session_id)
  assert.equal(result.endpoint_state, 'ready')
  assert.equal(result.workspace_id, 'workspace-dsa')
  assert.equal(f.ctx.sessionController.resolveAgent.mock.callCount(), before)
  const call = f.observeCalls.at(-1)
  assert.equal(call.id, peer.session_id)
  assert.equal(call.options.projectionMode, 'all')
  assert.deepEqual(await f.tool('session_inspect').execute({ session_id: 'session-missing' }, f.exec), {
    session_id: 'session-missing',
    agent_status: 'not-found',
  })
})

test('limits tracked sends to sixty per sender per minute', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  for (let index = 0; index < 60; index++) {
    const result = await f.tool('session_send').execute({
      request_id: `rate-${index}`,
      session_id: peer.session_id,
      message: `message-${index}`,
    }, f.exec)
    assert.equal(result.status, 'accepted')
  }
  const limited = await f.tool('session_send').execute({
    request_id: 'rate-limit', session_id: peer.session_id, message: 'sixty-one',
  }, f.exec)
  assert.equal(limited.status, 'rejected')
  assert.equal(limited.code, 'SESSION_NETWORK_RATE_LIMIT')
  assert.equal(f.sendCount, 60)
})
