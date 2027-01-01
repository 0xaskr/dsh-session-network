import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

// Re-export this module from a temporary overlay to run the checks inside the installed Host.
export const name = 'session-network-host-fixture'
export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'sessionQuery', 'appReady', 'appExit']

const workspaceTitle = 'Session network integration workspace'

export async function apply(ctx) {
  const reload = process.env.HOST_TEST_PHASE === 'reload'
  const exit = ctx.get('appExit')
  ctx.effect(() => ctx.get('appReady').onReady(() => {
    void checkHost(ctx, reload).then(() => exit(0), error => {
      console.error(error)
      exit(1)
    }).finally(() => process.stdin.unref?.())
  }))
}

async function checkHost(ctx, reload) {
  const signal = AbortSignal.timeout(20_000)
  const report = path.join(process.env.DSH_HOME, 'test-result.json')
  const previous = reload ? JSON.parse(await readFile(report, 'utf8')) : undefined
  const target = path.join(process.cwd(), 'actual-directory')
  const workspace = reload
    ? ctx.workspaceRegistry.get(previous.workspace_id)
    : await ctx.workspaceRegistry.create(target, workspaceTitle)
  assert.ok(workspace)
  assert.equal(workspace.title, workspaceTitle)
  assert.equal(ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId), target)

  async function agentFor(sessionId) {
    const result = await ctx.sessionController.resolveAgent(sessionId)
    if (result.error) throw result.error
    return result.agent
  }

  async function invoke(name, args, agent) {
    const caller = agent ?? await agentFor(previous?.owner ?? (await ctx.sessionController.create({ cwd: process.cwd() })).sessionId)
    const batch = await ctx.tools.execute({ agent: caller, signal, calls: [
      { id: `call_${randomUUID()}`, type: 'tool-call', name, arguments: JSON.stringify(args) },
    ] })
    const { result } = batch.results[0]
    assert.equal(result.isError, false, `${name} failed: ${JSON.stringify(result.error)}`)
    return result.value
  }

  async function history(sessionId) {
    const observation = await ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
    try {
      return await observation.data.readEvents(0, observation.data.seq)
    } finally {
      observation[Symbol.dispose]?.()
    }
  }

  const owner = await agentFor(previous?.owner ?? (await ctx.sessionController.create({ cwd: process.cwd() })).sessionId)
  const plain = path.join(process.cwd(), 'unregistered')
  const alias = path.join(process.cwd(), 'alias')
  const openPlain = cwd => invoke('session_open', { request_id: 'plain', cwd }, owner)
  let endpoint
  if (!reload) {
    await mkdir(plain)
    await symlink(plain, alias, 'junction')
    const linked = await openPlain(alias)
    assert.equal(linked.state, 'ready', JSON.stringify(linked))
    assert.equal(linked.title, 'plain')
    assert.equal(linked.cwd, plain)
    assert.equal(linked.workspace_id, undefined)
    assert.equal((await openPlain(plain)).session_id, linked.session_id)
    assert.equal((await openPlain(alias)).reused, true)
    await assert.rejects(openPlain(process.cwd()), /different endpoint placement/)

    const opened = await invoke('session_open', {
      request_id: 'endpoint-one', workspace_id: workspace.id, cwd: '', title: '测试   会话',
    }, owner)
    assert.equal(opened.state, 'ready', JSON.stringify(opened))
    assert.equal(opened.title, '测试 会话')
    assert.equal(opened.reused, false)
    endpoint = opened.session_id
    const blankHistory = await history(endpoint)
    assert.deepEqual(blankHistory.filter(e => e.type === 'session/title').map(e => e.data.title), [opened.title])
    assert.equal(blankHistory.filter(event => event.type === 'user/message').length, 0)
    assert.equal(blankHistory.filter(event => event.type === 'agent/inbox/spliced').length, 0)

    const packet = {
      request_id: 'message-one',
      session_id: endpoint,
      kind: 'probe',
      correlation_id: 'integration-1',
      reply_to: '',
      message: 'opaque integration body',
    }
    const restore = owner.ctx.tools.restrict({ deny: ['session_send_message'] })
    try {
      const disabled = await invoke('session_send', packet, owner)
      assert.equal(disabled.status, 'rejected')
      assert.equal(disabled.code, 'UNKNOWN_TOOL')
      assert.equal(disabled.retryable, true)
    } finally {
      restore()
    }
    const sent = await invoke('session_send', packet, owner)
    assert.equal(sent.status, 'accepted', JSON.stringify(sent))
    assert.ok(sent.message_id)
    const retry = await invoke('session_send', {
      request_id: 'message-one', session_id: endpoint, kind: 'probe',
      correlation_id: 'integration-1', message: 'opaque integration body',
    }, owner)
    assert.equal(retry.message_id, sent.message_id)
    assert.equal(retry.reused, true)
    const delivered = (await history(endpoint)).flatMap(event =>
      event.type === 'agent/inbox/spliced' ? event.data.inserted : event.type === 'user/message' ? [event.data] : [])
      .filter(message => message.source?.kind === 'agent-message')
    assert.equal(delivered.length, 1)
    assert.match(delivered[0].content.map(block => block.text ?? '').join(''), /opaque integration body$/)
    await writeFile(report, JSON.stringify({
      phase: process.env.HOST_TEST_PHASE,
      workspace_id: workspace.id,
      owner: owner.id,
      linked: linked.session_id,
      endpoint,
      message_id: sent.message_id,
    }))
  } else {
    // Only the cold test endpoint can be deleted without an active writer.
    assert.deepEqual(await ctx.workspaceRegistry.deleteSession(previous.linked), [previous.linked])
    const missing = await openPlain(alias)
    assert.equal(missing.session_id, previous.linked)
    assert.equal(missing.state, 'unavailable')

    endpoint = previous.endpoint
    const opened = await invoke('session_open', { request_id: 'endpoint-one', workspace_id: workspace.id }, owner)
    assert.equal(opened.session_id, endpoint)
    assert.equal(opened.reused, true)
    assert.equal(opened.title, '测试 会话')
    assert.equal((await history(endpoint)).filter(e => e.type === 'session/title').length, 1)
    const sent = await invoke('session_send', {
      request_id: 'message-one',
      session_id: endpoint,
      kind: 'probe',
      correlation_id: 'integration-1',
      message: 'opaque integration body',
    }, owner)
    assert.equal(sent.message_id, previous.message_id)
    assert.equal(sent.reused, true)
    const delivered = (await history(endpoint)).flatMap(event =>
      event.type === 'agent/inbox/spliced' ? event.data.inserted : event.type === 'user/message' ? [event.data] : [])
      .filter(message => message.source?.kind === 'agent-message')
    assert.equal(delivered.length, 1)
    await writeFile(report, JSON.stringify({ ...previous, phase: process.env.HOST_TEST_PHASE }))
  }
}

async function runHost(root, phase) {
  const install = process.env.DSH_INSTALL_DIR
  const args = ['--profile', 'sdk-preset', '--patch', path.join(root, 'test.yml')]
  if (install) args.unshift(path.join(install, 'lib/bin.js'))
  const child = spawn(install ? process.execPath : 'dsh', args, {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      DSH_HOME: path.join(root, '.dsh'),
      DSH_TELEMETRY_DISABLED: '1',
      DSH_PRIMARY_RUNTIME: '',
      HOST_TEST_PHASE: phase,
    },
  })
  child.stdin.ref()
  let log = ''
  child.stdout.resume()
  child.stderr.on('data', chunk => { log += chunk })
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000)
  try {
    const [code, signal] = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (exitCode, exitSignal) => resolve([exitCode, exitSignal]))
    })
    assert.equal(code, 0, `${phase} Host exited (${signal ?? code})\n${log}`)
    const report = JSON.parse(await readFile(path.join(root, '.dsh/test-result.json'), 'utf8'))
    assert.equal(report.phase, phase, `fixture did not complete\n${log}`)
  } finally {
    clearTimeout(timeout)
  }
}

if (import.meta.main) {
  const { default: test } = await import('node:test')
  test('installed Host persists Session endpoints and exact retries across restart', async t => {
    const parent = await realpath(os.tmpdir())
    const root = await mkdtemp(path.join(parent, 'dsh-session-network-host-it-'))
    t.after(async () => {
      assert.equal(await realpath(root), root)
      assert.equal(path.dirname(root), parent)
      assert.match(path.basename(root), /^dsh-session-network-host-it-[a-zA-Z0-9]+$/)
      await rm(root, { recursive: true })
    })
    await mkdir(path.join(root, 'actual-directory'))
    await writeFile(path.join(root, 'fixture.mjs'), `export * from ${JSON.stringify(import.meta.url)}\n`)
    await writeFile(path.join(root, 'plugin.mjs'), `export * from ${JSON.stringify(new URL('./index.js', import.meta.url).href)}\n`)
    const rows = [
      // The managed runner presents child stdin as an already-ending stream.
      // Keep lifecycle rows disabled and let this fixture own appExit.
      ...['hmr', 'llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai',
        'sdk-app-startup', 'sdk-jsonrpc-server'].map(id => ({ id, disabled: true })),
      { id: 'agent-default-model', config: { provider: 'fixture', model: 'default' } },
      { insert: [
        { id: 'session-controller', name: '@deepseek-ai/dsh-api-session-controller' },
        { id: 'tool-session-control', name: '@deepseek-ai/dsh-tool-session-control' },
        { id: 'session-network', name: './plugin.mjs' },
        { id: 'host-fixture', name: './fixture.mjs' },
      ] },
    ]
    await writeFile(path.join(root, 'test.yml'), JSON.stringify(rows))
    await runHost(root, 'initial')
    await runHost(root, 'reload')
  })
}
