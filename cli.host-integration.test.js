import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const cli = fileURLToPath(new URL('./cli.js', import.meta.url))

test('open, send and search against a Web Host without extra plugins', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-network-web-'))
  const env = {
    PATH: process.env.PATH, HOME: root, DSH_HOME: join(root, '.dsh'),
    DSH_TELEMETRY_DISABLED: '1', DSH_PRIMARY_RUNTIME: '', NO_COLOR: '1',
  }
  const rows = [
    ...['hmr', 'llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai',
      'desktop-product-telemetry', 'product-analytics'].map(id => ({ id, disabled: true })),
    { id: 'agent-default-model', config: { provider: 'fixture', model: 'default' } },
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
  const keyword = '外部搜索测试'
  const sent = await run('send', target, keyword, '--from', 'Codex', '--request-id', 'first')
  assert.deepEqual(sent, { request_id: 'first', accepted: true })
  assert.deepEqual(await run('send', target, keyword, '--from', 'Codex', '--request-id', 'first'), sent)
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
