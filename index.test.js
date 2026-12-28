import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from './index.js'

function fixture(t) {
  const controller = new AbortController()
  const caller = { id: 'session-caller', session: { header: { agentPreset: 'standard' } } }
  const exec = { signal: controller.signal, agent: caller }
  const workspace = { id: 'workspace-dsa', defaultEnvironmentId: 'environment-dsa', title: 'dsa_train/pallas-kernel', path: '/work/dsa' }
  const workspaces = [workspace]
  const environments = new Map([['environment-dsa', '/work/dsa']])
  const sessions = new Map()
  sessions.set(caller.id, makeObservation(caller.id, 'workspace-dsa', '/work/dsa'))
  const agents = new Map()
  const goals = new Map()
  const selectGlobal = t.mock.fn(() => { throw new Error('global model selection is forbidden') })
  const create = t.mock.fn(async request => {
    const id = request.sessionId ?? `session-${sessions.size + 1}`
    if (sessions.has(id) && !sessions.get(id).data.isEmpty) return { sessionId: `session-minted-${sessions.size}` }
    const agent = agents.get(id) ?? { id, selections: [], model: { select: value => { agent.selections.push(value) } } }
    agents.set(id, agent)
    if (!sessions.has(id)) sessions.set(id, makeObservation(id, request.workspaceId, request.cwd))
    return { sessionId: id }
  })
  const prompt = t.mock.fn(async (request, signal) => {
    signal.throwIfAborted()
    const session = sessions.get(request.sessionId)
    session.events.push({
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content },
    })
    session.data.isEmpty = false
    session.data.seq = session.events.length
    return { accepted: true }
  })
  const rename = t.mock.fn(async ({ sessionId, title }) => {
    sessions.get(sessionId)?.events.push({ type: 'session/title', data: { title } })
  })
  const goalService = {
    get: agent => goals.get(agent.id),
    create: t.mock.fn((agent, request) => {
      if (goalService.failNext) {
        goalService.failNext = false
        throw new Error('goal write failed')
      }
      const view = { id: `goal-${agent.id}`, phase: 'active', roundsStarted: 0,
        maxGoalRounds: request.maxGoalRounds ?? 256, objective: request.objective, activation: 'armed' }
      goals.set(agent.id, view)
      return view
    }),
    failNext: false,
  }
  const registered = []
  const tables = { operations: new Map(), messages: new Map() }
  const storageDomain = { open: async spec => ({
    table: name => ({
      get: key => tables[name].get(key), entries: () => tables[name].entries(),
      put: async (key, row) => tables[name].set(key, spec.tables[name].valueSchema.parse(structuredClone(row))),
    }), close: async () => {},
  }) }
  let sendCount = 0
  let failNextSend = false
  const nativeSend = async (request, input) => {
    sendCount++
    if (failNextSend) {
      failNextSend = false
      return { isError: true, error: { message: 'delivery outcome is unknown' } }
    }
    const recipient = sessions.get(request.session_id)
    if (!recipient) return { isError: true, error: { message: 'session not found' } }
    const messageId = `message-${sendCount}`
    const message = {
      id: messageId,
      source: { kind: 'agent-message', form: 'relay', senderSessionId: input.agent.id },
      content: [{ type: 'text', text: `Session ${input.agent.id} sent a message: ${request.message}` }],
    }
    recipient.events.push({ type: 'agent/inbox/spliced', data: { target: 'step', start: recipient.events.length, inserted: [message] } })
    recipient.data.isEmpty = false
    recipient.data.seq = recipient.events.length
    return { isError: false, value: { message_id: messageId }, content: [] }
  }
  const toolBatch = t.mock.fn(async input => {
    const call = input.calls[0]
    const request = JSON.parse(call.arguments)
    return { results: [{ callId: call.id, result: await nativeSend(request, input) }], additionalContexts: [], concluded: false }
  })
  const ctx = {
    storageDomain,
    effect: setup => setup(),
    tools: { register: tool => { registered.push(tool) }, execute: toolBatch },
    sessionController: {
      create, prompt, rename, selectModel: selectGlobal,
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: new Error('missing agent') },
    },
    sessionQuery: {
      observeSession: async id => {
        const item = sessions.get(id)
        if (!item) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return item
      },
    },
    workspaceRegistry: {
      list: () => workspaces,
      resolveByPath: async path => workspaces.find(item => environments.get(item.defaultEnvironmentId) === path),
      create: async path => {
        const id = `workspace-${workspaces.length}`
        const defaultEnvironmentId = `environment-${workspaces.length}`
        environments.set(defaultEnvironmentId, path)
        const item = { id, defaultEnvironmentId, title: path.split('/').at(-1), path }
        workspaces.push(item)
        return item
      },
      environments: { mainDirectory: id => environments.get(id) },
    },
    workingDirectory: { get: () => '/work/dsa' },
    agents,
    llm: { resolveCallConfig: async value => ({ ...value }) },
    get: name => name === 'goals' ? goalService : undefined,
  }
  apply(ctx)
  return { exec, caller, ctx, registered, agents, sessions, goals, create, prompt, rename, tables, controller,
    goalService, selectGlobal, toolBatch, get sendCount() { return sendCount }, failSend: () => { failNextSend = true } }
}

function makeObservation(id, workspaceId, cwd) {
  const events = []
  return {
    header: { id, cwd: cwd ?? (workspaceId === 'workspace-dsa' ? '/work/dsa' : '/work/other') },
    events,
    data: {
      isEmpty: true,
      seq: 0,
      readEvents: async (from, to) => events.slice(from, to),
    },
    [Symbol.dispose]() {},
  }
}

function tool(fixture, name = 'session_create') {
  return fixture.registered.find(item => item.name === name)
}

async function executeLogged(fixture, name, args, { turn = 1, step = 1 } = {}) {
  const callId = `call-${fixture.sessions.get(fixture.caller.id).events.length}`
  const callerSession = fixture.sessions.get(fixture.caller.id)
  callerSession.events.push({ type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args), turn, step } })
  callerSession.data.seq = callerSession.events.length
  try {
    const value = await tool(fixture, name).execute(args, { ...fixture.exec, callId })
    callerSession.events.push({ type: 'tool/result', data: { toolCallId: callId, message: { content: [{ type: 'text', text: JSON.stringify(value) }] } } })
    callerSession.data.seq = callerSession.events.length
    return value
  } catch (error) {
    callerSession.events.push({ type: 'tool/result', data: { toolCallId: callId, message: { content: [{ type: 'text', text: String(error) }], isError: true } } })
    callerSession.data.seq = callerSession.events.length
    throw error
  }
}

test('resolves an exact Workspace title and creates a stable top-level peer there', async t => {
  const f = fixture(t)
  const result = await tool(f).execute({ request_id: 'one', workspace: 'dsa_train/pallas-kernel', prompt: 'Start here', title: 'DSA BWD · Developer' }, f.exec)
  const expectedId = f.ctx.sessionController.create.mock.calls[0].arguments[0].sessionId
  assert.equal(result.sessionId, expectedId)
  assert.match(expectedId, /^session-[0-9a-f]{8}-[0-9a-f-]{27}$/)
  assert.equal(result.workspaceId, 'workspace-dsa')
  assert.deepEqual(f.create.mock.calls[0].arguments[0], {
    sessionId: expectedId, workspaceId: 'workspace-dsa', agentPreset: 'standard',
  })
  assert.match(f.prompt.mock.calls[0].arguments[0].content[0].text, /^Start here\n\n\[Session request [0-9a-f]{16}\]\nCreated by Session session-caller\./)
  assert.deepEqual(f.rename.mock.calls[0].arguments[0], { sessionId: expectedId, title: 'DSA BWD · Developer' })
})

test('default placement inherits the caller Workspace instead of confusing directory labels', async t => {
  const f = fixture(t)
  const result = await tool(f).execute({ request_id: 'one', prompt: 'Start here' }, f.exec)
  assert.equal(result.workspaceId, 'workspace-dsa')
  assert.equal(f.create.mock.calls[0].arguments[0].cwd, undefined)
})

test('empty read selectors and null optional fields do not change the target or request identity', async t => {
  const f = fixture(t)
  const lookup = tool(f, 'session_status')
  const before = await lookup.execute({ session_id: f.caller.id, request_id: '', workspace: '' }, f.exec)
  assert.equal(before.sessionId, f.caller.id)
  const place = await lookup.execute({ workspace: 'workspace-dsa', session_id: null, request_id: null }, f.exec)
  assert.equal(place.cwd, '/work/dsa')
  await assert.rejects(lookup.execute({ session_id: f.caller.id, workspace: 'workspace-dsa' }, f.exec), /Choose/)
  await assert.rejects(lookup.execute({ request_id: '', workspace: null }, f.exec), /Choose/)
  const request = { request_id: 'nullable', prompt: 'Start here' }
  await assert.rejects(tool(f).execute({ ...request, workspace: ' ' }, f.exec), /workspace/)
  assert.equal(f.create.mock.callCount(), 0)
  const created = await tool(f).execute({ ...request, workspace: null, title: null, provider: null, model: null,
    reasoning_effort: null, goal: null, max_goal_rounds: null }, f.exec)
  assert.equal((await tool(f).execute(request, f.exec)).sessionId, created.sessionId)
  assert.equal(f.prompt.mock.callCount(), 1)
  const sent = await tool(f, 'session_send_request').execute({ session_id: created.sessionId, group_id: null,
    role: null, request_id: 'notify', type: null, reply_required: null, in_reply_to: null, task_id: null, message: 'test' }, f.exec)
  assert.equal(sent.status, 'accepted')
  assert.equal((await tool(f, 'session_message_status').execute({ request_id: 'notify', session_id: null }, f.exec)).message_id, sent.message_id)
})

test('uses a validated per-Session model route without changing the global default', async t => {
  const f = fixture(t)
  const result = await tool(f).execute({
    request_id: 'local-model',
    prompt: 'Analyze one task',
    provider: 'newapi-inc',
    model: 'gpt-6.3-astra',
    reasoning_effort: 'max',
  }, f.exec)
  const agent = f.agents.get(result.sessionId)
  assert.deepEqual(agent.selections, [{ provider: 'newapi-inc', model: 'gpt-6.3-astra', reasoningEffort: 'max' }])
  assert.deepEqual(result.modelSelection, agent.selections[0])
  assert.equal(f.selectGlobal.mock.callCount(), 0)
})

test('rejects an ambiguous Workspace title without creating a Session', async t => {
  const f = fixture(t)
  f.ctx.workspaceRegistry.list().push({ id: 'workspace-ambiguous', defaultEnvironmentId: 'environment-other', title: 'dsa_train/pallas-kernel', path: '/work/other' })
  await assert.rejects(tool(f).execute({ request_id: 'one', workspace: 'dsa_train/pallas-kernel', prompt: 'x' }, f.exec), /ambiguous/)
  assert.equal(f.create.mock.callCount(), 0)
})

test('repeating one request id resumes the same Session without resending or rearming', async t => {
  const f = fixture(t)
  const request = { request_id: 'stable-1', prompt: 'Do one task', goal: 'Finish one task', max_goal_rounds: 8 }
  const first = await tool(f).execute(request, f.exec)
  const second = await tool(f).execute(request, f.exec)
  assert.equal(first.sessionId, second.sessionId)
  assert.equal(second.resumed, true)
  assert.equal(f.create.mock.callCount(), 1)
  assert.equal(f.prompt.mock.callCount(), 1)
  assert.equal(f.goalService.create.mock.callCount(), 1)
  assert.equal(second.goalId, first.goalId)
})

test('concurrent identical calls single-flight to one Session and one Goal', async t => {
  const f = fixture(t)
  let release
  const gate = new Promise(resolve => { release = resolve })
  f.prompt.mock.mockImplementationOnce(async (request, signal) => {
    await gate
    signal.throwIfAborted()
    const session = f.sessions.get(request.sessionId)
    session.events.push({ type: 'user/message', data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content } })
    session.data.isEmpty = false
    session.data.seq = session.events.length
    return { accepted: true }
  })
  const request = { request_id: 'concurrent-1', prompt: 'implement', goal: 'finish' }
  const first = tool(f).execute(request, f.exec)
  const second = tool(f).execute(request, f.exec)
  await new Promise(resolve => setImmediate(resolve))
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.sessionId, b.sessionId)
  assert.equal(f.create.mock.callCount(), 1)
  assert.equal(f.prompt.mock.callCount(), 1)
  assert.equal(f.goalService.create.mock.callCount(), 1)
})

test('rejects reuse of one request id for different prompt content', async t => {
  const f = fixture(t)
  await tool(f).execute({ request_id: 'stable-1', prompt: 'first' }, f.exec)
  await assert.rejects(tool(f).execute({ request_id: 'stable-1', prompt: 'different' }, f.exec), /different prompt content/)
  assert.equal(f.create.mock.callCount(), 1)
  assert.equal(f.prompt.mock.callCount(), 1)
})

test('exact retry arms a Goal after the first Goal storage attempt failed', async t => {
  const f = fixture(t)
  f.goalService.failNext = true
  const request = { request_id: 'stable-goal', prompt: 'start', goal: 'finish' }
  const first = await tool(f).execute(request, f.exec)
  assert.match(first.warning, /Goal was not armed/)
  const second = await tool(f).execute(request, f.exec)
  assert.equal(first.sessionId, second.sessionId)
  assert.equal(second.resumed, true)
  assert.ok(second.goalId)
  assert.equal(f.create.mock.callCount(), 1)
  assert.equal(f.prompt.mock.callCount(), 1)
})

test('reusing an idempotency key with a different Goal is rejected', async t => {
  const f = fixture(t)
  await tool(f).execute({ request_id: 'stable-goal', prompt: 'start', goal: 'original' }, f.exec)
  await assert.rejects(
    tool(f).execute({ request_id: 'stable-goal', prompt: 'start', goal: 'different' }, f.exec),
    /different prompt content/,
  )
  assert.equal(f.create.mock.callCount(), 1)
  assert.equal(f.goalService.get(f.agents.get([...f.agents.keys()][0])).objective, 'original')
})

test('reports an active Goal that is disarmed after restart', async t => {
  const f = fixture(t)
  const request = { request_id: 'restart-goal', prompt: 'start', goal: 'finish' }
  const created = await tool(f).execute(request, f.exec)
  f.goalService.get(f.agents.get(created.sessionId)).activation = 'disarmed'
  const retried = await tool(f).execute(request, f.exec)
  assert.equal(retried.goalStatus, 'active')
  assert.equal(retried.goalActivation, 'disarmed')
  assert.match(retried.warning, /goal resume/)
})

test('a retry after prompt admission failed reuses the created Session', async t => {
  const f = fixture(t)
  f.prompt.mock.mockImplementationOnce(async () => { throw new Error('temporary prompt failure') })
  const request = { request_id: 'prompt-retry', prompt: 'start' }
  const first = await tool(f).execute(request, f.exec)
  assert.match(first.warning, /first task was not confirmed/)
  const second = await tool(f).execute(request, f.exec)
  assert.equal(first.sessionId, second.sessionId)
  assert.equal(f.create.mock.callCount(), 1)
  assert.equal(f.prompt.mock.callCount(), 2)
})

test('partial session_group_create is safely resumable by stable group id', async t => {
  const f = fixture(t)
  const create = tool(f, 'session_group_create')
  const members = [
    { role: 'developer', title: 'DSA BWD · Developer', prompt: 'implement', goal: 'complete implementation', max_goal_rounds: 4 },
    { role: 'verifier', title: 'DSA BWD · Verifier', prompt: 'verify', goal: 'complete verification', max_goal_rounds: 3 },
  ]
  f.prompt.mock.mockImplementationOnce(async (_request, signal) => { throw new Error('temporary failure') })
  const first = await create.execute({ request_id: 'group-1', workspace: 'workspace-dsa', members }, f.exec)
  assert.equal(first.members.length, 2)
  assert.ok(first.members[0].warning)
  assert.ok(first.members[1].goalId)
  const retry = await create.execute({ request_id: 'group-1', workspace: 'workspace-dsa', members }, f.exec)
  assert.equal(retry.members.length, 2)
  assert.ok(retry.members.every(member => member.goalId))
  assert.equal(f.create.mock.callCount(), 2)
  assert.equal(f.prompt.mock.callCount(), 3)
})

test('requires a new request id and refuses subagent creation', async t => {
  const f = fixture(t)
  await assert.rejects(tool(f).execute({ prompt: 'x' }, f.exec), /request_id/)
  f.exec.agent.session.header.origin = 'subagent'
  await assert.rejects(tool(f).execute({ request_id: 'x', prompt: 'x' }, f.exec), /top-level/)
  assert.equal(f.create.mock.callCount(), 0)
})

test('limits oversized groups and rejects duplicate roles before creating', async t => {
  const f = fixture(t)
  const create = tool(f, 'session_group_create')
  const member = role => ({ role, prompt: role })
  await assert.rejects(create.execute({ request_id: 'g', members: Array.from({ length: 13 }, (_, i) => member(`role-${i}`)) }, f.exec), /between 1 and 12/)
  await assert.rejects(create.execute({ request_id: 'g', members: [member('same'), member('same')] }, f.exec), /unique/)
  assert.equal(f.create.mock.callCount(), 0)
})

test('validates a group before registering an explicitly named Workspace', async t => {
  const f = fixture(t)
  const create = tool(f, 'session_group_create')
  const before = f.ctx.workspaceRegistry.list().length
  await assert.rejects(create.execute({ request_id: 'bad-group', workspace: '/tmp/future-workspace', members: [] }, f.exec), /between 1 and 12/)
  assert.equal(f.ctx.workspaceRegistry.list().length, before)
  assert.equal(f.create.mock.callCount(), 0)
})

test('group members receive a stable peer roster in the first task', async t => {
  const f = fixture(t)
  const result = await tool(f, 'session_group_create').execute({
    request_id: 'roster-group',
    members: [{ role: 'dev', prompt: 'implement' }, { role: 'verify', prompt: 'check' }],
  }, f.exec)
  const messages = f.prompt.mock.calls.map(call => call.arguments[0].content[0].text)
  for (const member of result.members) {
    const own = member.role
    assert.match(messages.find(text => text.startsWith(own === 'dev' ? 'implement' : 'check')),
      /dev=session-[0-9a-f-]+, verify=session-[0-9a-f-]+/)
  }
})

test('session_send_request deduplicates by sender, recipient, and request_id', async t => {
  const f = fixture(t)
  const recipient = await tool(f).execute({ request_id: 'recipient-1', prompt: 'receive messages' }, f.exec)
  const args = { request_id: 'message-1', session_id: recipient.sessionId, task_id: 'task-1', type: 'REQUEST', reply_required: true, message: 'Please validate case A.' }
  const first = await executeLogged(f, 'session_send_request', args, { turn: 2, step: 1 })
  const retry = await executeLogged(f, 'session_send_request', args, { turn: 3, step: 1 })
  const status = await executeLogged(f, 'session_message_status', { request_id: args.request_id, session_id: args.session_id }, { turn: 4, step: 1 })
  assert.equal(first.status, 'accepted')
  assert.equal(retry.message_id, first.message_id)
  assert.equal(retry.reused, true)
  assert.equal(status.status, 'accepted')
  assert.equal(status.message_id, first.message_id)
  assert.equal(f.sendCount, 1)
  const inbox = f.sessions.get(recipient.sessionId).events.find(event => event.type === 'agent/inbox/spliced')
  assert.equal(inbox.data.inserted[0].source.senderSessionId, f.caller.id)
  assert.match(inbox.data.inserted[0].content[0].text, /DSH-NETWORK v1 id=message-1 type=REQUEST task=task-1 reply=true/)
})

test('session_send_request refuses to replay an unknown prior delivery', async t => {
  const f = fixture(t)
  const recipient = await tool(f).execute({ request_id: 'recipient-2', prompt: 'receive messages' }, f.exec)
  const args = { request_id: 'uncertain-1', session_id: recipient.sessionId, type: 'NOTIFY', message: 'status update' }
  f.failSend()
  const uncertain = await executeLogged(f, 'session_send_request', args)
  assert.equal(uncertain.status, 'unknown')
  assert.equal(uncertain.request_id, args.request_id)
  assert.equal(uncertain.session_id, args.session_id)
  const status = await executeLogged(f, 'session_message_status', { request_id: args.request_id, session_id: args.session_id }, { turn: 2, step: 1 })
  const retry = await executeLogged(f, 'session_send_request', args, { turn: 3, step: 1 })
  assert.equal(status.status, 'unknown')
  assert.match(status.warning, /no confirmed target receipt/i)
  assert.equal(retry.status, 'unknown')
  assert.equal(f.sendCount, 1)
})

test('same message request_id cannot be reused with different content', async t => {
  const f = fixture(t)
  const recipient = await tool(f).execute({ request_id: 'recipient-3', prompt: 'receive messages' }, f.exec)
  const args = { request_id: 'message-conflict', session_id: recipient.sessionId, type: 'REQUEST', reply_required: true, message: 'first' }
  await executeLogged(f, 'session_send_request', args)
  await assert.rejects(executeLogged(f, 'session_send_request', { ...args, message: 'changed' }, { turn: 2, step: 1 }), /different message content/)
  assert.equal(f.sendCount, 1)
})

test('a reordered group survives reload; a changed group fails before any new role is started', async t => {
  const f = fixture(t)
  const members = ['dev', 'verify'].map(role => ({ role, prompt: role, goal: `finish ${role}` }))
  const args = { request_id: 'exact', members }
  const first = await tool(f, 'session_group_create').execute(args, f.exec)
  assert.equal(first.partial, false)
  f.registered.length = 0
  apply(f.ctx)
  const retry = await tool(f, 'session_group_create').execute({ ...args, members: members.toReversed() }, f.exec)
  assert.deepEqual(retry.members.map(m => m.sessionId), first.members.map(m => m.sessionId).toReversed())
  for (const replacement of [[...members, { role: 'extra', prompt: 'extra' }], [members[1]], [{ role: 'another', prompt: 'different' }]]) {
    await assert.rejects(tool(f, 'session_group_create').execute({ ...args, members: replacement }, f.exec), /membership/)
  }
  assert.equal(f.create.mock.callCount(), 2)
  assert.equal(f.prompt.mock.callCount(), 2)
  assert.equal(f.goals.size, 2)
})

test('reject concurrent conflicting requests and preserve the first task on a blank Session', async t => {
  const f = fixture(t)
  const a = { request_id: 'conflict', prompt: 'safe task' }
  const b = { ...a, prompt: 'other task' }
  f.prompt.mock.mockImplementationOnce(async () => { throw new Error('interrupted') })
  const [one, two] = await Promise.allSettled([tool(f).execute(a, f.exec), tool(f).execute(b, f.exec)])
  assert.equal(one.value.state, 'unconfirmed')
  assert.equal(two.status, 'rejected')
  await assert.rejects(tool(f).execute(b, f.exec), /different prompt/)
  assert.equal((await tool(f).execute(a, f.exec)).sessionId, one.value.sessionId)
  assert.equal(f.create.mock.callCount(), 1)
})

test('a queued but not yet consumed task is not resubmitted; a cleared Goal stays cleared', async t => {
  const f = fixture(t)
  const request = { request_id: 'queued', prompt: 'work', goal: 'done' }
  const item = await tool(f).execute(request, f.exec)
  const session = f.sessions.get(item.sessionId)
  session.events[0] = { type: 'agent/inbox/spliced', data: { inserted: [session.events[0].data] } }
  f.goals.delete(item.sessionId)
  const again = await tool(f).execute(request, f.exec)
  assert.equal(again.goalStatus, 'cleared')
  assert.equal(f.prompt.mock.callCount(), 1)
  assert.equal(f.goalService.create.mock.callCount(), 1)
})

test('partial receipts show the outer key, state, and a reserved address without claiming acceptance', async t => {
  const f = fixture(t)
  f.create.mock.mockImplementationOnce(async () => { throw new Error('host unavailable') })
  const args = { request_id: 'partial', members: [{ role: 'dev', prompt: 'task' }, { role: 'qa', prompt: 'check' }] }
  const definition = tool(f, 'session_group_create')
  const value = await definition.execute(args, f.exec)
  const rendered = JSON.parse(definition.output.render(args, value)[0].text)
  assert.equal(rendered.request_id, 'partial')
  assert.equal(rendered.partial, true)
  assert.equal(rendered.members[0].promptAccepted, false)
  assert.equal(rendered.members[0].sessionId, undefined)
  assert.ok(rendered.members[0].reservedSessionId)
  assert.equal(rendered.members[1].promptAccepted, true)
  assert.equal(rendered.workspaceId, 'workspace-dsa')
  assert.equal((await definition.execute(args, f.exec)).partial, false)
  assert.equal(f.prompt.mock.callCount(), 2)
})

test('role handoff, linked ACK and result survive lookup; ACK loops and duplicate results are refused', async t => {
  const f = fixture(t)
  const group = await tool(f, 'session_group_create').execute({ request_id: 'handoff', members: [
    { role: 'dev', prompt: 'develop' }, { role: 'qa', prompt: 'review' },
  ] }, f.exec)
  const [dev, qa] = group.members.map(m => ({ ...f.exec, agent: { id: m.sessionId, session: { header: {} } } }))
  const send = tool(f, 'session_send_request')
  const check = tool(f, 'session_message_status')
  const args = { group_id: 'handoff', role: 'qa', request_id: 'first', task_id: 'task', type: 'REQUEST', reply_required: true, message: 'verify' }
  const original = await send.execute(args, dev)
  assert.equal(original.session_id, qa.agent.id)
  assert.equal((await check.execute({ request_id: 'first' }, dev)).reply_status, 'pending')
  const ack = { group_id: 'handoff', role: 'dev', in_reply_to: 'first', request_id: 'ack', type: 'ACK', message: 'received' }
  const attempts = await Promise.allSettled([send.execute(ack, qa), send.execute({ ...ack, request_id: 'ack2' }, qa)])
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1)
  await assert.rejects(send.execute({ ...ack, role: 'qa', in_reply_to: 'ack', request_id: 'loop' }, dev), /Do not reply/)
  await send.execute({ ...ack, request_id: 'result', type: 'RESULT', message: 'done' }, qa)
  await assert.rejects(send.execute({ ...ack, request_id: 'result2', type: 'RESULT' }, qa), /terminal/)
  const status = await check.execute({ request_id: 'first' }, dev)
  assert.equal(status.reply_status, 'RESULT')
  assert.deepEqual(status.replies.map(x => x.type), ['ACK', 'RESULT'])
  assert.equal(f.sendCount, 3)
})

test('late delivery after cancellation is recovered from the authenticated inbox, including on concurrent status', async t => {
  const f = fixture(t)
  const peer = await tool(f).execute({ request_id: 'to', prompt: 'check' }, f.exec)
  const original = f.ctx.tools.execute
  f.ctx.tools.execute = async packet => { await original(packet); throw new Error('cancelled after insertion') }
  const args = { session_id: peer.sessionId, request_id: 'lost-ack', message: 'hello', type: 'REQUEST', reply_required: true, task_id: 'job' }
  const sent = await tool(f, 'session_send_request').execute(args, f.exec)
  assert.equal(sent.status, 'unknown')
  const query = { session_id: args.session_id, request_id: args.request_id }
  const [retry, status] = await Promise.all([tool(f, 'session_send_request').execute(args, f.exec), tool(f, 'session_message_status').execute(query, f.exec)])
  assert.equal(retry.status, 'accepted')
  assert.equal(status.message_id, 'message-1')
  assert.equal(status.task_id, 'job')
  assert.equal(status.reply_required, true)
  assert.equal(f.sendCount, 1)
})
