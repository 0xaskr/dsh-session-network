import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { parseCommand } from './cli.js'
import { readSession, runWeb } from './web-client.js'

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

test('read rejects invalid IDs, unbounded pages and inconsistent cursors before login', async () => {
  await assert.rejects(parseCommand(['read']), /SESSION_ID/)
  await assert.rejects(parseCommand(['read', '../invalid']), /session_id/)
  await assert.rejects(parseCommand(['read', 's', '--limit=0', '--limit', '2']), /Duplicate option --limit/)
  await assert.rejects(
    parseCommand(['send', 's', 'hello', '--request-id', 'first', '--request-id=second']),
    /Duplicate option --request-id/,
  )
  for (const args of [
    ['--limit', '0'], ['--limit', '201'], ['--before', '1.5'], ['--after', '9007199254740992'],
    ['--wait-ms', '120001'], ['--before', '5', '--after', '5'], ['--before', '3', '--wait-ms', '5'],
  ]) await assert.rejects(parseCommand(['read', 's', ...args]), /--/)
})

test('read only exposes the original conversation text and sender, including across empty pages', async () => {
  const content = [{ type: 'text', text: ' 你好\n' }, { type: 'reasoning', text: 'private' },
    { type: 'tool-call', arguments: 'private' }, { type: 'text', text: '世界 ' }]
  const inbound = { source: { kind: 'agent-message', senderSessionId: 'peer' }, content }
  const records = [
    ['system/message', { content }], ['user/message', { source: { kind: 'time-context' }, content }],
    ['user/message', inbound], ['user/message', inbound, { op: 'replace' }],
    ['assistant/message', { message: { content }, stream: ['private'] }], ['tool/result', { content }],
  ].map(([type, data, surfaceOp = 'append'], n) => ({ type: 'event', event: { type, data, surfaceOp, seq: n + 1 } }))
  const rpc = async () => ({ records, cursor: 6, hasMore: true })
  const page = await readSession(rpc, { session_id: 's', limit: 10 })
  assert.deepEqual(page.messages, [
    { seq: 3, role: 'user', text: ' 你好\n世界 ', sender_session_id: 'peer' },
    { seq: 5, role: 'assistant', text: ' 你好\n世界 ' },
  ])
  const empty = await readSession(async () => ({ records: records.slice(-1), cursor: 6, hasMore: true }),
    { session_id: 's', limit: 1 })
  assert.deepEqual(empty.messages, [])
  assert.equal(empty.next_before, 6)
  assert.equal((await readSession(rpc, { session_id: 's', limit: 10, after: 5 })).has_more, false)
})

test('read stops at the wait snapshot and distinguishes input or timeout from completion', async () => {
  for (const reason of ['input-required', 'timeout']) {
    const rpc = async (method, request) => {
      if (method === 'session/wait') return { reason, state: { cursor: 12, queue: ['private'] } }
      assert.equal(method, 'session/events')
      assert.equal(request.throughSeq, 12)
      return { cursor: 12, records: [], hasMore: false }
    }
    assert.deepEqual(await readSession(rpc, { session_id: 's', wait_ms: 25, limit: 1 }), {
      session_id: 's', reason, cursor: 12, messages: [], has_more: false,
    })
  }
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
