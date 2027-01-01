import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from './index.js'

function makeObservation(id, workspaceId, cwd, onDispose = () => {}) {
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
    [Symbol.dispose]: onDispose,
  }
}

function fixture(t) {
  const controller = new AbortController()
  const workspace = {
    id: 'workspace-dsa',
    defaultEnvironmentId: 'environment-dsa',
    title: 'dsa_train/pallas-kernel',
    sessionIds: ['session-caller'],
    attachSession: t.mock.fn(async id => {
      if (!workspace.sessionIds.includes(id)) workspace.sessionIds.push(id)
    }),
  }
  const workspaces = [workspace]
  let listedWorkspaces = workspaces
  const environments = new Map([['environment-dsa', '/work/dsa']])
  let observationDisposals = 0
  const sessions = new Map([['session-caller', makeObservation('session-caller', workspace.id, '/work/dsa')]])
  const agents = new Map()
  const registered = []
  const tables = { endpoints: new Map(), messages: new Map() }
  let sendCount = 0
  let failNextSend = false
  let insertThenFail = false
  let failInitialSave = false
  let failAcceptedSave = false
  let messagePuts = 0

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
    if (!existing) sessions.set(id, makeObservation(id, request.workspaceId, cwd, () => { observationDisposals++ }))
    const observation = sessions.get(id)
    const agent = agents.get(id) ?? {
      id,
      session: { header: observation.header },
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [] },
    }
    agents.set(id, agent)
    const selectedWorkspace = workspaces.find(item => item.id === request.workspaceId)
    await selectedWorkspace?.attachSession(id)
    return { sessionId: id }
  })

  const nativeSend = async (request, packet) => {
    sendCount++
    if (failNextSend) {
      failNextSend = false
      return { isError: true, error: { info: { code: 'ABORTED' }, message: 'local send failed' } }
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
        put: async (key, row) => {
            if (name === 'messages') {
              messagePuts++
              if (failInitialSave && messagePuts === 1) {
                failInitialSave = false
                throw new Error('initial persistence failed')
              }
              if (failAcceptedSave && messagePuts === 2) throw new Error('result persistence failed')
          }
          tables[name].set(key, structuredClone(spec.tables[name].valueSchema.parse(row)))
        },
      }),
      close: async () => {},
    }),
  }
  const ctx = {
    storageDomain,
    effect: setup => setup(),
    tools: {
      register: tool => registered.push(tool),
      get: (name, agent) => name === 'session_send_message' && agent === caller ? nativeSend : undefined,
      execute: toolBatch,
    },
    agents,
    sessions: { flush: t.mock.fn(async () => true) },
    sessionController: {
      create,
      rename: t.mock.fn(async ({ sessionId, title }) => {
        sessions.get(sessionId).projections.values.title = title
        return { title, seq: 0 }
      }),
    },
    sessionQuery: {
      observeSession: async (id, options) => {
        const observation = sessions.get(id)
        if (!observation) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return observation
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      get: id => listedWorkspaces.find(item => item.id === id),
      list: () => listedWorkspaces,
      resolveByPath: async path => listedWorkspaces.find(item => environments.get(item.defaultEnvironmentId) === path)
        ?? (path === '/work/link' ? workspace : undefined),
      resolveBySession: id => workspaces.find(item => item.sessionIds.includes(id)),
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
    tool,
    failSend: () => { failNextSend = true },
    failAfterInsert: () => { insertThenFail = true },
    failInitialSave: () => { failInitialSave = true },
    failAcceptedSave: () => { failAcceptedSave = true },
    hideWorkspaces: () => { listedWorkspaces = [] },
    detachFromWorkspace: id => { workspace.sessionIds = workspace.sessionIds.filter(item => item !== id) },
    tables,
    get observationDisposals() { return observationDisposals },
    get sendCount() { return sendCount },
  }
}

async function openPeer(f) {
  return f.tool('session_open').execute({ request_id: 'peer-open' }, f.exec)
}

async function failInitialAttach(f) {
  const [workspace] = f.ctx.workspaceRegistry.list()
  workspace.attachSession.mock.mockImplementationOnce(async sessionId => {
    throw Object.assign(new Error('failed to attach'), {
      code: 'session/workspace-attach-failed', details: { sessionId, workspaceId: workspace.id },
    })
  })
  const partial = await openPeer(f)
  assert.equal(partial.state, 'unknown')
  assert.equal(workspace.sessionIds.includes(partial.session_id), false)
  return { workspace, id: partial.session_id }
}

test('registers only the two network primitives', t => {
  const f = fixture(t)
  assert.deepEqual(f.registered.map(item => item.name), [
    'session_open', 'session_send',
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
  assert.equal(f.observationDisposals, 2)
})

test('open names a new Session once and respects a later manual rename', async t => {
  const f = fixture(t)
  const open = title => f.tool('session_open').execute({ request_id: 'worker-a', title }, f.exec)
  const peer = await open('  随机数测试 · A  ')
  assert.equal(peer.title, '随机数测试 · A')
  const session = f.sessions.get(peer.session_id)
  assert.equal(session.projections.values.title, peer.title)
  session.projections.values.title = '手动改名'
  assert.equal((await open('重试')).title, '手动改名')
  assert.equal(f.ctx.sessionController.rename.mock.callCount(), 1)
  assert.equal(f.create.mock.callCount(), 1)
  assert.equal(f.sendCount, 0)
})

test('rename failure preserves the endpoint and retries the original title', async t => {
  const f = fixture(t)
  f.ctx.sessionController.rename.mock.mockImplementationOnce(async () => { throw new Error('offline') })
  const peer = await f.tool('session_open').execute({ request_id: 'peer-open', title: '验证端' }, f.exec)
  assert.equal(peer.state, 'ready')
  assert.match(peer.warning, /offline/)
  assert.equal(peer.title, undefined)
  const retry = await openPeer(f)
  assert.equal(retry.session_id, peer.session_id)
  assert.equal(retry.title, '验证端')
  assert.equal(retry.warning, undefined)
  assert.equal(f.create.mock.callCount(), 1)
})

test('blank placement fields inherit the Workspace or leave the other selector intact', async t => {
  const f = fixture(t)
  const open = args => f.tool('session_open').execute(args, f.exec)
  const key = { request_id: 'inherit' }
  const peer = await open({ ...key, cwd: '', workspace_id: '' })
  assert.equal(peer.state, 'ready')
  assert.equal(peer.workspace_id, 'workspace-dsa')
  for (const placement of [{}, { cwd: '  ', workspace_id: 'workspace-dsa' }, { cwd: '/work/dsa', workspace_id: null }]) {
    assert.deepEqual(await open({ ...key, ...placement }), { ...peer, reused: true })
  }
  const other = await open({ request_id: 'other', cwd: '/work/elsewhere', workspace_id: '' })
  assert.equal(other.cwd, '/work/elsewhere')
  assert.equal(other.workspace_id, undefined)
  await assert.rejects(open({ ...key, workspace_id: 'another', cwd: '' }), /different endpoint placement/)
  assert.equal(f.create.mock.callCount(), 2)
})

test('blank placeholders do not relax required fields or permit two placements', async t => {
  const f = fixture(t)
  const open = args => f.tool('session_open').execute(args, f.exec)
  await assert.rejects(open({ request_id: '', cwd: '' }), /request_id/)
  await assert.rejects(open({ request_id: 'both', cwd: '/work/dsa', workspace_id: 'workspace-dsa' }), /Choose/)
  const send = args => f.tool('session_send').execute({ request_id: 'send', session_id: 'peer', message: 'test', ...args }, f.exec)
  await assert.rejects(send({ session_id: ' ' }), /session_id/)
  await assert.rejects(send({ message: '\n' }), /message must be nonblank/)
  assert.equal(f.tables.endpoints.size + f.tables.messages.size, 0)
  assert.equal(f.sendCount, 0)
})

test('retries a stored endpoint without resolving a removed Workspace placement', async t => {
  const f = fixture(t)
  const first = await openPeer(f)
  f.hideWorkspaces()
  const retry = await f.tool('session_open').execute({
    request_id: 'peer-open', workspace_id: 'workspace-dsa',
  }, f.exec)
  assert.equal(retry.session_id, first.session_id)
  assert.equal(retry.state, 'ready')
  assert.equal(retry.reused, true)
})

test('canonicalizes a Workspace symlink before validating the created Session', async t => {
  const f = fixture(t)
  const opened = await f.tool('session_open').execute({ request_id: 'symlink', cwd: '/work/link' }, f.exec)
  assert.equal(opened.state, 'ready')
  assert.equal(opened.cwd, '/work/dsa')
})

test('resume a failed workspace attach across reload without creating another Session', async t => {
  const f = fixture(t)
  const { workspace, id } = await failInitialAttach(f)
  f.registered.length = 0
  apply(f.ctx)
  workspace.attachSession.mock.mockImplementationOnce(async () => { throw new Error('still offline') })
  const retry = await openPeer(f)
  assert.equal(retry.state, 'unknown')
  assert.match(retry.warning, /still offline/)
  const [ready, concurrent] = await Promise.all([openPeer(f), openPeer(f)])
  assert.equal(ready.state, 'ready')
  assert.equal(ready.session_id, id)
  assert.equal(ready.title, 'peer-open')
  assert.equal(concurrent.session_id, id)
  assert.ok(workspace.sessionIds.includes(id))
  assert.equal(f.create.mock.callCount(), 1)
  f.detachFromWorkspace(id)
  await assert.rejects(openPeer(f), /not attached/)
  assert.equal(workspace.attachSession.mock.callCount(), 3)
})

test('pending attach refuses a changed directory, another owner or a removed workspace', async t => {
  const f = fixture(t)
  const { workspace, id } = await failInitialAttach(f)
  const header = f.sessions.get(id).header
  const original = header.cwd
  header.cwd = '/elsewhere'
  await assert.rejects(openPeer(f), /different directory/)
  header.cwd = original
  f.ctx.workspaceRegistry.resolveBySession = () => ({ id: 'other' })
  await assert.rejects(openPeer(f), /not attached/)
  f.ctx.workspaceRegistry.resolveBySession = () => undefined
  f.hideWorkspaces()
  await assert.rejects(openPeer(f), /missing or has moved/)
  assert.equal(workspace.attachSession.mock.callCount(), 1)
})

test('a deleted or archived Session is not recreated for a pending attach', async t => {
  for (const archive of [false, true]) {
    const f = fixture(t)
    const { workspace, id } = await failInitialAttach(f)
    if (archive) f.ctx.workspaceRegistry.archivedSessionIds.push(id)
    else f.sessions.delete(id)
    assert.equal((await openPeer(f)).state, archive ? 'archived' : 'unavailable')
    assert.equal(f.create.mock.callCount(), 1)
    assert.equal(workspace.attachSession.mock.callCount(), 1)
  }
})

test('does not mark an endpoint ready after Workspace detachment', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  f.detachFromWorkspace(peer.session_id)
  await assert.rejects(
    f.tool('session_open').execute({ request_id: 'peer-open' }, f.exec),
    /not attached to workspace/,
  )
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

test('unregistered directories need a positive path match, even when lookup fails', async t => {
  const f = fixture(t)
  const open = cwd => f.tool('session_open').execute({ request_id: 'plain', cwd }, f.exec)
  const first = await open('/work/one')
  assert.equal(first.workspace_id, undefined)
  await assert.rejects(open('/work/two'), { code: 'SESSION_NETWORK_IDEMPOTENCY_CONFLICT' })
  f.ctx.workspaceRegistry.resolveByPath = async () => { throw new Error('lookup failed') }
  await assert.rejects(open('/work/missing'), { code: 'SESSION_NETWORK_IDEMPOTENCY_CONFLICT' })
  assert.equal((await open('/work/one')).session_id, first.session_id)
  assert.equal(f.create.mock.callCount(), 1)
})

test('an earlier unknown symlink reservation reconciles with its canonical Host header', async t => {
  const f = fixture(t)
  const open = cwd => f.tool('session_open').execute({ request_id: 'legacy', cwd }, f.exec)
  const first = await open('/work/alias')
  const row = f.tables.endpoints.values().next().value
  row.state = 'unknown'
  f.sessions.get(first.session_id).header.cwd = '/work/real'
  f.ctx.get = name => name === 'fs' ? {
    resolve: async path => path === '/work/alias' ? '/work/real' : path,
    processPath: path => path,
  } : undefined
  const recovered = await open('/work/alias')
  assert.equal(recovered.state, 'ready')
  assert.equal(recovered.cwd, '/work/real')
  assert.equal((await open('/work/real')).session_id, first.session_id)
  assert.equal(f.create.mock.callCount(), 1)
})

test('a deleted endpoint never reports ready or gets recreated on retry', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  f.sessions.delete(peer.session_id)
  for (let index = 0; index < 2; index++) {
    const retry = await openPeer(f)
    assert.equal(retry.session_id, peer.session_id)
    assert.equal(retry.state, 'unavailable')
    assert.equal(retry.reused, true)
  }
  assert.equal(f.create.mock.callCount(), 1)
})

test('rejects endpoint creation from a subagent', async t => {
  const f = fixture(t)
  f.exec.agent = { ...f.caller, session: { header: { origin: 'subagent' } } }
  await assert.rejects(f.tool('session_open').execute({ request_id: 'subagent' }, f.exec), /top-level/)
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
  assert.equal(first.status, 'accepted')
  assert.equal(first.reused, false)
  assert.equal(retry.message_id, first.message_id)
  assert.equal(retry.reused, true)
  assert.equal(f.sendCount, 1)
  const event = f.sessions.get(peer.session_id).events[0]
  const body = event.data.inserted[0].content[0].text
  assert.equal(event.data.inserted[0].source.senderSessionId, f.caller.id)
  assert.match(body, /DSH-SESSION-NETWORK v1/)
  assert.match(body, /"kind":"review"/)
  assert.ok(body.endsWith(args.message))
})

test('blank metadata is omitted from the envelope and the idempotency key', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  const args = { request_id: 'blank', session_id: peer.session_id, message: '  opaque\n' }
  const send = extra => f.tool('session_send').execute({ ...args, ...extra }, f.exec)
  const first = await send({ kind: '', correlation_id: ' \t', reply_to: '' })
  assert.equal(first.status, 'accepted')
  assert.deepEqual(await send({}), { ...first, reused: true })
  const wire = f.sessions.get(peer.session_id).events[0].data.inserted[0].content[0].text
  assert.doesNotMatch(wire, /"(?:kind|correlation_id|reply_to)":/)
  assert.ok(wire.endsWith(args.message))
  await assert.rejects(send({ kind: 'probe' }), /different message content/)
  assert.equal(f.sendCount, 1)
  const mixed = await send({ request_id: 'mixed', kind: '  probe  ', correlation_id: '', reply_to: null })
  assert.equal(mixed.kind, '  probe  ')
  assert.equal(mixed.correlation_id, undefined)
  assert.equal(mixed.reply_to, undefined)
})

test('missing delivery tool leaves the key free; accepted retries survive a later disable', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  const args = { request_id: 'offline', session_id: peer.session_id, message: 'hello' }
  const send = () => f.tool('session_send').execute(args, f.exec)
  const lookup = f.ctx.tools.get
  f.ctx.tools.get = () => undefined
  const first = await send()
  assert.equal(first.status, 'rejected')
  assert.equal(first.code, 'UNKNOWN_TOOL')
  assert.equal(first.retryable, true)
  assert.match(first.warning, /tool-session-control/)
  assert.equal(f.tables.messages.size, 0)
  assert.equal(f.ctx.tools.execute.mock.callCount(), 0)
  f.ctx.tools.get = lookup
  const accepted = await send()
  assert.equal(accepted.status, 'accepted')
  f.ctx.tools.get = () => undefined
  assert.deepEqual(await send(), { ...accepted, reused: true })
  assert.equal(f.sendCount, 1)
})

test('retry only the same envelope after an UNKNOWN_TOOL dispatch failure, even across reload', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  const args = { request_id: 'vanished', session_id: peer.session_id, message: 'hello' }
  const send = changes => f.tool('session_send').execute({ ...args, ...changes }, f.exec)
  f.ctx.tools.execute.mock.mockImplementationOnce(async () => ({
    results: [{ result: { isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } } }],
  }))
  const first = await send()
  assert.equal(first.status, 'rejected')
  assert.equal(first.retryable, true)
  const row = f.tables.messages.values().next().value
  row.status = 'unknown' // The previous release wrote this for missing tools.
  f.registered.length = 0
  apply(f.ctx)
  await assert.rejects(send({ message: 'changed' }), /different message/)
  const [accepted, concurrent] = await Promise.all([send(), send()])
  assert.equal(accepted.status, 'accepted')
  assert.equal(concurrent.message_id, accepted.message_id)
  assert.equal((await send()).reused, true)
  assert.equal(f.sendCount, 1)
})

test('writer-held is a durable pre-delivery rejection', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  const args = { request_id: 'held', session_id: peer.session_id, message: 'test' }
  f.ctx.tools.execute.mock.mockImplementationOnce(async () => ({
    results: [{ result: { isError: true, error: { info: { code: 'session/writer-held' } } } }],
  }))
  const first = await f.tool('session_send').execute(args, f.exec)
  assert.equal(first.status, 'rejected')
  assert.equal(first.code, 'session/writer-held')
  const retry = await f.tool('session_send').execute(args, f.exec)
  assert.deepEqual(retry, { ...first, reused: true })
  assert.equal(f.ctx.tools.execute.mock.callCount(), 1)
})

test('returns ambiguous send failures as unknown without retrying', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  const failed = { request_id: 'failed', session_id: peer.session_id, message: 'not delivered' }
  f.failSend()
  assert.equal((await f.tool('session_send').execute(failed, f.exec)).status, 'unknown')
  assert.equal((await f.tool('session_send').execute(failed, f.exec)).status, 'unknown')
  assert.equal(f.sendCount, 1)

  const late = { request_id: 'late', session_id: peer.session_id, message: 'inserted before cancellation' }
  f.failAfterInsert()
  assert.equal((await f.tool('session_send').execute(late, f.exec)).status, 'unknown')
  assert.equal((await f.tool('session_send').execute(late, f.exec)).status, 'unknown')
  assert.equal(f.sendCount, 2)
})

test('does not downgrade an accepted delivery when result persistence fails', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  const args = { request_id: 'persist-fail', session_id: peer.session_id, message: 'persist this result' }
  f.failAcceptedSave()
  const first = await f.tool('session_send').execute(args, f.exec)
  const retry = await f.tool('session_send').execute(args, f.exec)
  assert.equal(first.status, 'unknown')
  assert.equal(retry.status, 'unknown')
  assert.equal(retry.reused, true)
  assert.equal(f.sendCount, 1)
})

test('does not count an initial persistence failure against the rate window', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  f.failInitialSave()
  await assert.rejects(
    f.tool('session_send').execute({ request_id: 'initial-fail', session_id: peer.session_id, message: 'retry me' }, f.exec),
    /initial persistence failed/,
  )
  for (let index = 0; index < 60; index++) {
    const result = await f.tool('session_send').execute({
      request_id: `after-fail-${index}`, session_id: peer.session_id, message: `message-${index}`,
    }, f.exec)
    assert.equal(result.status, 'accepted')
  }
})

test('rejects self-send and conflicting message keys', async t => {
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
})

test('limits tracked sends to sixty per sender per minute', async t => {
  const f = fixture(t)
  const peer = await openPeer(f)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (let index = 0; index < 60; index++) {
    const result = await f.tool('session_send').execute({
      request_id: `rate-${index}`,
      session_id: peer.session_id,
      message: `message-${index}`,
    }, f.exec)
    assert.equal(result.status, 'accepted')
  }
  const send = () => f.tool('session_send').execute({
    request_id: 'rate-limit', session_id: peer.session_id, message: 'sixty-one',
  }, f.exec)
  const limited = await send()
  assert.equal(limited.status, 'rejected')
  assert.equal(limited.code, 'SESSION_NETWORK_RATE_LIMIT')
  assert.equal(limited.retryable, true)
  assert.equal(f.sendCount, 60)
  assert.equal(f.tables.messages.size, 60)
  now += 59_999
  assert.equal((await send()).status, 'rejected')
  now++
  const accepted = await send()
  assert.equal(accepted.status, 'accepted')
  assert.deepEqual(await send(), { ...accepted, reused: true })
  assert.equal(f.sendCount, 61)
})
