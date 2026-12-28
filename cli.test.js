import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { parseCommand } from './cli.js'
import { runWeb } from './web-client.js'

test('open resolves the local directory or accepts an exact Workspace ID', async () => {
  assert.deepEqual(await parseCommand(['open']), { cwd: process.cwd() })
  assert.deepEqual(await parseCommand(['open', '--cwd', '.']), { cwd: process.cwd() })
  assert.deepEqual(await parseCommand(['open', '--workspace-id', 'w']), { workspace_id: 'w' })
  await assert.rejects(parseCommand(['open', '--cwd', '.', '--workspace-id', 'w']), /Choose/)
})

test('send preserves stdin, labels text only on request and rejects blank messages', async () => {
  const input = Readable.from(['第一行\n', '第二行\n'])
  const args = ['send', 'session-1', '--request-id', 'r', '--mode', 'queue', '--from', 'Codex']
  assert.deepEqual(await parseCommand(args, input), {
    session_id: 'session-1', request_id: 'r', mode: 'queue', message: '[From: Codex] 第一行\n第二行\n',
  })
  const first = await parseCommand(['send', 'session-1', 'hello'])
  assert.equal(first.message, 'hello')
  assert.equal(first.mode, 'steer')
  assert.notEqual((await parseCommand(['send', 'session-1', 'hello'])).request_id, first.request_id)
  await assert.rejects(parseCommand(['send', 'session-1', '  ', '--from', 'Claude']), /blank/)
  await assert.rejects(parseCommand(['send', 'session-1', 'x', '--mode', 'invalid']), /mode/)
})

test('search uses Web defaults and accepts alternate archive and result windows', async () => {
  assert.deepEqual(await parseCommand(['search', 'test case']), {
    query: 'test case', archived: 'exclude', expanded: false,
  })
  await assert.rejects(parseCommand(['search', '  ']), /nonblank/)
  await assert.rejects(parseCommand(['search', 'x', '--archived', 'yes']), /archived/)
  assert.deepEqual(await parseCommand(['search', 'x', '--archived', 'only', '--expanded']), {
    query: 'x', archived: 'only', expanded: true,
  })
  await assert.rejects(parseCommand(['query', 'test']), /dsh-session-network/)
})

test('invalid Web credentials fail locally without echoing the URL', async () => {
  for (const url of ['file:///tmp/not-a-host?token=private', 'http://user:pass@localhost/?token=private']) {
    await assert.rejects(runWeb('open', {}, url), error => {
      assert.match(error.message, /DSH_LOGIN_URL/)
      assert.doesNotMatch(error.message, /private/)
      return true
    })
  }
})
