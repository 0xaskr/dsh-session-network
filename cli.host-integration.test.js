import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const cli = fileURLToPath(new URL('./cli.js', import.meta.url))

test('open, send, read and search against an isolated Web Host', { timeout: 60_000 }, async t => {
  // Exercise a real assistant turn without accessing any external provider.
  const model = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const delta of [{ role: 'assistant', content: '收到测试消息。' }, {}]) {
      const chunk = {
        id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1750000000, model: 'fixture',
        choices: [{ index: 0, delta, finish_reason: delta.content ? null : 'stop' }],
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  t.after(() => model.close())
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-network-web-'))
  const env = {
    PATH: process.env.PATH, HOME: root, DSH_HOME: join(root, '.dsh'),
    DSH_TELEMETRY_DISABLED: '1', DSH_PRIMARY_RUNTIME: '', NO_COLOR: '1',
    DSH_FIXTURE_KEY: 'fixture', NO_PROXY: '127.0.0.1,localhost',
  }
  const rows = [
    ...['hmr', 'llm-deepseek', 'llm-deepseek-account', 'session-title-llm',
      'desktop-product-telemetry', 'product-analytics'].map(id => ({ id, disabled: true })),
    { id: 'llm-pi-ai', config: { providers: { 'test-local': {
      api: 'openai-completions', baseURL: `http://127.0.0.1:${model.address().port}/v1`, apiKeyEnv: 'DSH_FIXTURE_KEY',
      models: [{ id: 'fixture', name: 'fixture', contextWindow: 200000, reasoningEfforts: false }],
    } } } },
    { id: 'agent-default-model', config: { provider: 'test-local', model: 'fixture' } },
  ]
  const patch = join(root, 'test.yml')
  await writeFile(patch, JSON.stringify(rows))
  const args = ['--profile', 'web', '--patch', patch, '--no-open', '--host', '127.0.0.1', '--port', '0']
  const install = process.env.DSH_INSTALL_DIR
  if (install) args.unshift(join(install, 'lib/bin.js'))
  const host = spawn(install ? process.execPath : 'dsh', args, { cwd: root, env })
  const closed = once(host, 'close')
  t.after(async () => {
    host.kill('SIGTERM')
    const timer = setTimeout(() => host.kill('SIGKILL'), 5000)
    await closed
    clearTimeout(timer)
    await rm(root, { recursive: true })
  })
  let output = ''
  host.stdout.on('data', data => { output += data })
  host.stderr.on('data', data => { output += data })
  const entry = /http:\/\/127\.0\.0\.1:\d+\/\?token=[\w.%-]+/
  for (let i = 0; i < 200 && !entry.test(output) && host.exitCode === null; i++) await sleep(100)
  const loginUrl = output.match(entry)?.[0]
  assert.ok(loginUrl, 'DSH Web failed to start on loopback')

  async function run(...args) {
    const { stdout } = await execute(process.execPath, [cli, ...args], {
      env: { ...env, DSH_LOGIN_URL: loginUrl }, cwd: root, timeout: 10_000,
    })
    return JSON.parse(stdout)
  }
  const fallback = await run('open', '--cwd', root)
  assert.ok(fallback.title?.includes(fallback.session_id.slice(-8)))
  const { session_id: target, title } = await run('open', '--cwd', root, '--title', '命令行会话')
  assert.ok(target)
  assert.equal(title, '命令行会话')
  const blank = await run('read', target)
  assert.deepEqual(blank.messages, [])
  const keyword = '外部搜索测试'
  const sent = await run('send', target, keyword, '--from', 'Codex', '--request-id', 'first')
  assert.deepEqual(sent, { request_id: 'first', accepted: true })
  assert.deepEqual(await run('send', target, keyword, '--from', 'Codex', '--request-id', 'first'), sent)
  const page = await run('read', target, '--after', String(blank.cursor), '--wait-ms', '5000')
  assert.equal(page.reason, 'idle')
  assert.equal(page.session_id, target)
  assert.deepEqual(page.messages.map(m => [m.role, m.text]), [
    ['user', `[From: Codex] ${keyword}`], ['assistant', '收到测试消息。'],
  ])
  assert.equal(page.messages[0].request_id, sent.request_id)
  const latest = await run('read', target, '--limit', '1')
  assert.deepEqual(latest.messages, page.messages.slice(-1))
  assert.equal(latest.has_more, true)
  const older = await run('read', target, '--before', String(latest.next_before))
  assert.deepEqual(older.messages, page.messages.slice(0, 1))
  assert.deepEqual((await run('read', target, '--after', String(page.cursor))).messages, [])
  await assert.rejects(run('read', 'session-missing'), /not found/i)
  let search
  for (let i = 0; i < 20; i++) {
    search = await run('search', keyword)
    if (search.items.length) break
    await sleep(200)
  }
  assert.equal(search.items[0]?.session_id, target, JSON.stringify(search))
  assert.equal(search.items[0].title, title)
  assert.match(search.items[0].snippet, /外部搜索测试/)
  assert.equal(typeof search.complete, 'boolean')
  const empty = await run('search', keyword, '--expanded', '--archived', 'only')
  assert.deepEqual(empty.items, [])
  assert.equal(empty.has_more, false)
  await assert.rejects(run('send', 'session-missing', 'test'), /not found/i)
  assert.equal((await run('send', target, 'follow-up', '--mode', 'queue')).accepted, true)
})
