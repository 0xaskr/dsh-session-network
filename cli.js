#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { text as readText } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { checkKey, text } from './ledger.js'
import { runWeb } from './web-client.js'

const usage = `dsh-session-network <command>  (requires DSH_LOGIN_URL from the running DSH Web Host)

  open [--cwd PATH | --workspace-id ID] [--title TITLE]
  send SESSION_ID [MESSAGE] [--mode steer|queue] [--from LABEL] [--request-id ID]
  search QUERY [--expanded] [--archived exclude|include|only]

open defaults to the current directory. send reads stdin when MESSAGE is omitted.
search uses the Web sidebar index across workspaces.
Results are JSON on stdout. Errors go to stderr with a nonzero exit status.`

const string = { type: 'string' }
const options = {
  open: { cwd: string, 'workspace-id': string, title: string },
  send: { mode: string, from: string, 'request-id': string },
  search: { expanded: { type: 'boolean' }, archived: string },
}

export async function parseCommand(argv, stdin = process.stdin) {
  const [command, ...args] = argv
  if (!Object.hasOwn(options, command)) throw new Error(usage)
  const { values, positionals } = parseArgs({ args, options: options[command], allowPositionals: true })
  const [first, second] = positionals
  const count = positionals.length
  switch (command) {
    case 'open': {
      if (count || (values.cwd !== undefined && values['workspace-id'] !== undefined)) {
        throw new Error('Choose --cwd or --workspace-id')
      }
      const placement = values['workspace-id'] === undefined
        ? { cwd: resolve(text(values.cwd ?? process.cwd(), 'cwd', 4096)) }
        : { workspace_id: text(values['workspace-id'], 'workspace-id', 256) }
      if (values.title?.trim()) placement.title = text(values.title.trim(), 'title')
      return placement
    }
    case 'send': {
      if (count < 1 || count > 2) throw new Error('Expected SESSION_ID and an optional MESSAGE')
      const mode = values.mode ?? 'steer'
      if (!['steer', 'queue'].includes(mode)) throw new Error('Expected --mode steer or queue')
      const session_id = checkKey(first, 'session_id')
      const request_id = checkKey(values['request-id'] ?? randomUUID())
      const prefix = values.from === undefined ? '' : `[From: ${checkKey(values.from, 'from')}] `
      if (second === undefined && stdin.isTTY) throw new Error('Provide MESSAGE or pipe text on stdin')
      const body = second ?? await readText(stdin)
      if (!body.trim()) throw new Error('Message cannot be blank')
      return { session_id, request_id, mode, message: prefix + body }
    }
    case 'search': {
      if (count !== 1) throw new Error('Expected one search query')
      const archived = values.archived ?? 'exclude'
      if (!['exclude', 'include', 'only'].includes(archived)) throw new Error('Invalid --archived value')
      return { query: text(first, 'query'), archived, expanded: values.expanded ?? false }
    }
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  if (!argv.length || argv[0] === '--help' || argv[1] === '--help') {
    console.log(usage)
  } else {
    try {
      const input = await parseCommand(argv)
      console.log(JSON.stringify(await runWeb(argv[0], input, process.env.DSH_LOGIN_URL)))
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  }
}
