import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// Re-export this module from the temporary overlay to run the checks inside the installed Host.
export const name = 'session-spawn-host-fixture'
export const inject = ['llm', 'tools', 'agents', 'agentDefaultModel', 'goals', 'sessionController',
  'workspaceRegistry', 'sessionQuery', 'sessions', 'appReady', 'appExit']

const defaults = { provider: 'fixture', model: 'default' }
const route = { provider: 'fixture-peer', model: 'peer', reasoningEffort: 'high' }
const workspace = 'Examples / Display title'
const single = { request_id: 'create-one', workspace, title: 'Host integration peer', prompt: 'Perform the first task',
  goal: 'Finish this task', max_goal_rounds: 1, provider: route.provider, model: route.model, reasoning_effort: route.reasoningEffort }
const group = { request_id: 'create-group', workspace, members: [
  { role: 'writer', prompt: 'Prepare the draft' },
  { role: 'reviewer', prompt: 'Review the draft', provider: 'deferred', model: 'review' },
] }
const request = { request_id: 'tracked-request', task_id: 'item-1', type: 'REQUEST', reply_required: true, message: 'Confirm receipt' }
const byRole = members => Object.fromEntries(members.map(member => [member.role, member]))

export async function apply(ctx) {
  const cli = await realpath(process.argv[1])
  const installed = createRequire(cli)
  const { LlmAdapter } = await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-llm')))
  const calls = []
  class Fixture extends LlmAdapter {
    async listModels(provider) {
      return (provider === 'deferred' ? ['review'] : ['default', 'peer']).map(id => ({ provider, id, name: id }))
    }
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
    }
    async *stream({ provider, model, reasoningEffort, sessionId, signal }) {
      signal?.throwIfAborted()
      calls.push({ provider, model, reasoningEffort, sessionId })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Done.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done.' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const reload = process.env.HOST_TEST_PHASE === 'reload'
  const adapter = new Fixture()
  ctx.effect(() => ctx.llm.registerAdapter(reload ? ['fixture', 'deferred', route.provider] : ['fixture'], adapter))
  const exit = ctx.get('appExit')
  ctx.effect(() => ctx.get('appReady').onReady(() => {
    void checkHost(ctx, calls, reload, adapter).then(() => exit(0), error => {
      console.error(error)
      exit(1)
    }).finally(() => process.stdin.unref?.()) // Older SDKs kept stdin alive after appExit.
  }))
}

async function checkHost(ctx, calls, reload, adapter) {
  const signal = AbortSignal.timeout(20_000)
  const report = path.join(process.env.DSH_HOME, 'test-result.json')
  const previous = reload ? JSON.parse(await readFile(report, 'utf8')) : undefined
  const target = path.join(process.cwd(), 'actual-directory')
  const ws = reload ? ctx.workspaceRegistry.get(previous.workspaceId) : await ctx.workspaceRegistry.create(target, workspace)
  assert.equal(ws.title, workspace)
  assert.equal(ctx.workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId), target)
  async function agentFor(sessionId) {
    const result = await ctx.sessionController.resolveAgent(sessionId)
    if (result.error) throw result.error
    return result.agent
  }
  const owner = await agentFor(previous?.owner ?? (await ctx.sessionController.create({ cwd: process.cwd() })).sessionId)
  async function invoke(name, args, agent = owner) {
    const batch = await ctx.tools.execute({ agent, signal, calls: [
      { id: `call_${randomUUID()}`, type: 'tool-call', name, arguments: JSON.stringify(args) },
    ] })
    const { result } = batch.results[0]
    assert.equal(result.isError, false, `${name} failed: ${JSON.stringify(result.error)}`)
    return result.value
  }
  async function history(sessionId) {
    const obs = await ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
    try {
      return await obs.data.readEvents(0, obs.data.seq)
    } finally { obs[Symbol.dispose]() }
  }
  async function verifyTask(sessionId, prompt) {
    const peer = await agentFor(sessionId)
    await peer.whenIdle()
    assert.equal(peer.session.header.cwd, target)
    assert.ok(ws.sessionIds.includes(sessionId))
    const events = await history(sessionId)
    const messages = events.filter(event => event.type === 'user/message' && event.data.source?.rpcId)
    assert.equal(messages.length, 1, `expected one consumed first task for ${sessionId}`)
    assert.ok(messages[0].data.content[0].text.startsWith(prompt))
    assert.ok(events.some(event => event.type === 'assistant/message'))
    return messages[0].data.content[0].text
  }
  async function retryWhileQueued(agent, create) {
    return agent.runMaintenance(async () => {
      const first = await create()
      assert.equal(agent.inbox.nextTurn.length, 1)
      const [queued] = agent.inbox.nextTurn
      const retry = await create()
      assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), [queued.id])
      const events = await history(agent.id)
      assert.ok(!events.some(e => e.type === 'user/message' && e.data.source?.rpcId))
      assert.equal(events.filter(e => e.type === 'agent/inbox/spliced' && e.data.inserted.some(m => m.source?.rpcId)).length, 1)
      return { first, retry }
    })
  }
  let created
  if (!reload) {
    // Start with an unavailable route to obtain a real blank Session for maintenance.
    const blank = await invoke('session_create', single)
    assert.equal(blank.resumed, false)
    assert.equal(blank.promptAccepted, false)
    assert.match(blank.warning, /fixture-peer/)
    ctx.effect(() => ctx.llm.registerAdapter([route.provider], adapter))
    const parked = await agentFor(blank.sessionId)
    const { first, retry } = await retryWhileQueued(parked, () => invoke('session_create', single))
    assert.equal(first.sessionId, parked.id)
    assert.equal(retry.sessionId, parked.id)
    assert.equal(retry.goalId, first.goalId)
    assert.equal(retry.promptAccepted, true, JSON.stringify(retry))
    created = first
  } else {
    created = await invoke('session_create', single)
  }
  assert.equal(created.promptAccepted, true, JSON.stringify(created))
  assert.equal(created.workspaceId, ws.id)
  assert.equal(created.workspace, workspace)
  assert.equal(created.resumed, true)
  assert.ok(created.goalId)
  assert.equal(created.goalMaxRounds, 1)
  assert.equal(created.title, single.title)
  assert.deepEqual(created.modelSelection, route)
  const peer = await agentFor(created.sessionId)
  await verifyTask(peer.id, single.prompt)
  assert.deepEqual(ctx.agentDefaultModel.currentSelection(), defaults)
  if (!reload) {
    assert.ok(calls.some(c => c.sessionId === peer.id && c.provider === route.provider && c.model === route.model && c.reasoningEffort === 'high'))
  } else {
    assert.equal(peer.id, previous.peer)
    assert.equal(created.goalId, previous.goal)
    assert.equal(calls.filter(c => c.sessionId === peer.id).length, 0)
  }
  const recipient = { session_id: peer.id, request_id: request.request_id }
  let sent
  if (!reload) {
    // Maintenance keeps real steering in the inbox while both send and status are retried.
    await peer.runMaintenance(async () => {
      sent = await invoke('session_send_request', { ...request, ...recipient })
      assert.equal(sent.status, 'accepted', JSON.stringify(sent))
      assert.equal(sent.reused, false)
      assert.ok(sent.message_id)
      const retry = await invoke('session_send_request', { ...request, ...recipient })
      assert.equal(retry.message_id, sent.message_id)
      assert.equal(retry.reused, true)
      assert.equal((await invoke('session_message_status', recipient)).reply_status, 'pending')
      assert.deepEqual(peer.inbox.nextStep.map(m => m.id), [sent.message_id])
    })
    await peer.whenIdle()
    const ack = await invoke('session_send_request', { request_id: 'ack-one', session_id: owner.id,
      in_reply_to: request.request_id, type: 'ACK', message: 'Received' }, peer)
    assert.equal(ack.status, 'accepted', JSON.stringify(ack))
    await owner.whenIdle()
  } else {
    sent = await invoke('session_send_request', { ...request, ...recipient })
    assert.equal(sent.message_id, previous.message)
    assert.equal(sent.reused, true)
  }
  const status = await invoke('session_message_status', recipient)
  assert.equal(status.status, 'accepted')
  assert.equal(status.message_id, sent.message_id)
  assert.equal(status.reply_status, 'ACK')
  assert.equal(status.replies.length, 1)
  const deliveries = (await history(peer.id)).filter(e => e.type === 'user/message' && e.data.source?.kind === 'agent-message')
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].data.id, sent.message_id)
  assert.equal(deliveries[0].data.source.senderSessionId, owner.id)
  assert.match(deliveries[0].data.content.map(block => block.text).join(''), /type=REQUEST task=item-1 reply=true .*\nConfirm receipt$/)

  let roles
  if (!reload) {
    // The reviewer provider becomes available only after a clean Host restart.
    const partial = await invoke('session_group_create', group)
    assert.equal(partial.partial, true, JSON.stringify(partial))
    roles = byRole(partial.members)
    assert.equal(roles.writer.promptAccepted, true)
    assert.equal(roles.reviewer.promptAccepted, false)
    assert.match(roles.reviewer.warning, /deferred/)
    assert.ok(roles.reviewer.sessionId)
    const text = await verifyTask(roles.writer.sessionId, group.members[0].prompt)
    assert.ok(text.includes(`reviewer=${roles.reviewer.sessionId}`))
  } else {
    const snapshot = await invoke('session_status', { request_id: group.request_id })
    roles = byRole(snapshot.members)
    assert.equal(roles.writer.sessionId, previous.writer)
    assert.equal(roles.reviewer.sessionId, previous.reviewer)
    assert.equal(roles.writer.setup, 'ready')
    assert.equal(roles.reviewer.setup, 'created')
    assert.equal(ctx.agents.get(previous.writer), undefined)
    assert.equal(ctx.agents.get(previous.reviewer), undefined)
    const reviewer = await agentFor(previous.reviewer)
    const reversed = { ...group, members: group.members.toReversed() }
    const { first, retry } = await retryWhileQueued(reviewer, () => invoke('session_group_create', reversed))
    for (const result of [first, retry]) {
      assert.equal(result.partial, false, JSON.stringify(result))
      const resumed = byRole(result.members)
      for (const role of ['writer', 'reviewer']) {
        assert.equal(resumed[role].sessionId, previous[role])
        assert.equal(resumed[role].promptAccepted, true)
      }
    }
    const text = await verifyTask(reviewer.id, group.members[1].prompt)
    assert.ok(text.includes(`writer=${previous.writer}`))
    await verifyTask(previous.writer, group.members[0].prompt)
    assert.deepEqual(calls.map(c => [c.sessionId, c.provider, c.model]), [[reviewer.id, 'deferred', 'review']])
    const routed = await invoke('session_send_request', { group_id: group.request_id, role: 'reviewer',
      request_id: 'role-handoff', type: 'NOTIFY', message: 'A new draft is ready' }, await agentFor(previous.writer))
    assert.equal(routed.session_id, reviewer.id)
    assert.equal(routed.status, 'accepted')
    await reviewer.whenIdle()
    assert.ok((await history(reviewer.id)).some(e => e.type === 'user/message' && e.data.id === routed.message_id
      && e.data.source.senderSessionId === previous.writer))
  }
  assert.equal(ws.sessionIds.length, 3)
  await writeFile(report, JSON.stringify({ phase: process.env.HOST_TEST_PHASE, workspaceId: ws.id, owner: owner.id,
    peer: peer.id, goal: created.goalId, message: sent.message_id, writer: roles.writer.sessionId, reviewer: roles.reviewer.sessionId }))
}

async function runHost(root, phase) {
  const install = process.env.DSH_INSTALL_DIR
  const args = ['--profile', 'sdk-preset', '--patch', path.join(root, 'test.yml')]
  if (install) args.unshift(path.join(install, 'lib/bin.js'))
  const child = spawn(install ? process.execPath : 'dsh', args, {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root, DSH_HOME: path.join(root, '.dsh'), DSH_TELEMETRY_DISABLED: '1',
      DSH_PRIMARY_RUNTIME: '', HOST_TEST_PHASE: phase },
  })
  child.stdin.ref()
  let log = ''
  child.stdout.resume() // Drain SDK notifications, which include complete model requests.
  child.stderr.on('data', chunk => { log += chunk })
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000)
  try {
    const [code, signal] = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve([code, signal]))
    })
    assert.equal(code, 0, `${phase} Host exited (${signal ?? code})\n${log}`)
    const report = JSON.parse(await readFile(path.join(root, '.dsh/test-result.json'), 'utf8'))
    assert.equal(report.phase, phase, `fixture did not complete\n${log}`)
  } finally { clearTimeout(timeout) }
}

if (import.meta.main) {
  const { default: test } = await import('node:test')
  test('installed SDK Host persists peers, queued retries, group roles and typed receipts across restart', async t => {
    const parent = await realpath(os.tmpdir())
    const root = await mkdtemp(path.join(parent, 'dsh-session-host-it-'))
    t.after(async () => {
      assert.equal(await realpath(root), root)
      assert.equal(path.dirname(root), parent)
      assert.match(path.basename(root), /^dsh-session-host-it-[a-zA-Z0-9]+$/)
      await rm(root, { recursive: true })
    })
    await mkdir(path.join(root, 'actual-directory'))
    await writeFile(path.join(root, 'fixture.mjs'), `export * from ${JSON.stringify(import.meta.url)}\n`)
    await writeFile(path.join(root, 'plugin.mjs'), `export * from ${JSON.stringify(new URL('./index.js', import.meta.url).href)}\n`)
    const rows = [
      // The managed test runner presents child stdin as an already-ending
      // stream. The SDK transport treats that EOF as a normal shutdown before
      // the fixture can inspect the Host, so keep the lifecycle rows out of
      // this in-process Host fixture and let the fixture own appExit.
      ...['hmr', 'llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai',
        'sdk-app-startup', 'sdk-jsonrpc-server'].map(id => ({ id, disabled: true })),
      { id: 'agent-default-model', config: defaults },
      { insert: [
        { id: 'session-controller', name: '@deepseek-ai/dsh-api-session-controller' },
        { id: 'tool-session-control', name: '@deepseek-ai/dsh-tool-session-control' },
        { id: 'session-spawn', name: './plugin.mjs' },
        { id: 'host-fixture', name: './fixture.mjs' },
      ] },
    ]
    await writeFile(path.join(root, 'test.yml'), JSON.stringify(rows))
    await runHost(root, 'initial')
    await runHost(root, 'reload')
  })
}
