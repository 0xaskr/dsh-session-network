/** DSH StorageDomain owns the durable writes. Keep only routing and receipt metadata here. */
import { createHash } from 'node:crypto'

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const requestKey = (caller, key) => digest([caller, key])
export const compact = object => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined))

// Strict tool clients sometimes materialize absent optional arguments as null.
// Only a read-only selector treats blank strings as absent: a blank creation
// workspace must never silently redirect work to the caller's directory.
export function supplied(args, selectors = false) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Expected an argument object')
  return Object.fromEntries(Object.entries(args).filter(([, value]) =>
    value != null && !(selectors && typeof value === 'string' && !value.trim())))
}

export class Conflict extends Error {
  constructor(message) {
    super(message)
    this.name = 'SessionCreationConflict'
    this.code = 'SESSION_CREATE_IDEMPOTENCY_CONFLICT'
  }
}

// A linked Host extension can use the injected service without resolving the Host's npm tree.
function table(check) {
  return { valueSchema: { parse(row) {
    if (!row || typeof row.owner !== 'string' || typeof row.request !== 'string'
      || !/^[a-f0-9]{64}$/.test(row.fingerprint) || !Number.isSafeInteger(row.time) || !check(row)) {
      throw new Error('Invalid Session operation record')
    }
    return row
  } } }
}
const spec = {
  name: 'session_spawn', version: 1, layout: 'per-record',
  tables: {
    operations: table(row => typeof row.path === 'string' && ['single', 'group'].includes(row.kind)
      && Array.isArray(row.members) && row.members.length > 0 && row.members.every(member =>
        typeof member.id === 'string' && typeof member.state === 'string'
        && (row.kind === 'single' || typeof member.role === 'string'))),
    messages: table(row => typeof row.target === 'string' && typeof row.type === 'string'
      && ['accepted', 'unknown', 'rejected'].includes(row.status)),
  },
}

export function openStore(ctx) {
  const pending = new Map()
  let writes = Promise.resolve()
  let opening
  function ready() {
    opening ??= ctx.storageDomain.open(spec).catch(error => { opening = undefined; throw error })
    return opening
  }
  ctx.effect(() => async () => {
    await Promise.allSettled([...pending.values()].map(item => item.promise))
    if (opening) await (await opening).close()
  })
  return {
    async table(name) { return (await ready()).table(name) },
    async save(name, key, value) {
      const row = spec.tables[name].valueSchema.parse(compact(value))
      await (await ready()).table(name).put(key, row)
      return row
    },
    active(key) { return pending.get(key) },
    serialize(operation) {
      const result = writes.then(operation)
      writes = result.catch(() => {})
      return result
    },
    async once(key, fingerprint, operation) {
      const current = pending.get(key)
      if (current) {
        if (current.fingerprint !== fingerprint) throw new Conflict('request_id is in use with different content or target')
        return current.promise
      }
      const promise = Promise.resolve().then(operation)
      pending.set(key, { fingerprint, promise })
      try { return await promise } finally { pending.delete(key) }
    },
  }
}

export function groupFor(table, callerId, groupId) {
  const owned = table.get(requestKey(callerId, groupId))
  if (owned?.kind === 'group') return owned
  const matches = Array.from(table.entries(), ([, row]) => row).filter(row =>
    row.kind === 'group' && row.request === groupId && row.members.some(m => m.id === callerId))
  if (matches.length !== 1) throw new Error('Group unavailable or ambiguous for this caller. Use the exact Session ID.')
  return matches[0]
}

export function topLevel(exec) {
  const agent = exec.agent
  if (!agent || agent.session.header.origin === 'subagent' || (agent.session.header.delegationDepth ?? 0) > 0) {
    throw new Error('This tool requires a top-level Session')
  }
  return agent
}

export function checkKey(value, label = 'request_id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new TypeError(`${label} must be 1–128 ASCII letters, digits, dots, underscores, colons, or hyphens`)
  }
  return value
}
export function text(value, label, max = 12000) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max) {
    throw new TypeError(`${label} must be nonblank and at most ${max} UTF-8 bytes`)
  }
  return value
}
export function inputs(event) {
  if (event.type === 'user/message') return [event.data]
  return event.type === 'agent/inbox/spliced' ? event.data.inserted : []
}
export async function observe(ctx, id, signal, projectionMode = 'none') {
  try { return await ctx.sessionQuery.observeSession(id, { signal, projectionMode }) }
  catch (error) {
    if (error?.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
  }
}
export const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
export const output = { schema: { type: 'object', additionalProperties: true, properties: {} }, render }
export const field = description => ({ type: 'string', description })
export const parameters = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required })
