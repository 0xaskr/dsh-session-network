/** Shared validation and passive Session-history helpers. */
import { createHash } from 'node:crypto'

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const requestKey = (caller, key) => digest([caller, key])
export const compact = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined))

// Some tool clients fill missing strings with null or blanks. Preserve nonblank
// values verbatim; checkKey and text still reject missing required fields.
export function supplied(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Expected an argument object')
  return Object.fromEntries(Object.entries(args).filter(([, value]) =>
    value != null && (typeof value !== 'string' || value.trim() !== '')))
}

export class Conflict extends Error {
  constructor(message) {
    super(message)
    this.name = 'SessionNetworkConflict'
    this.code = 'SESSION_NETWORK_IDEMPOTENCY_CONFLICT'
  }
}

export function topLevel(exec) {
  const agent = exec?.agent
  const header = agent?.session?.header
  if (!agent || header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0) {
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

// Creation has already succeeded. Keep the address even if the separate rename fails.
export async function nameSession(rename, sessionId, title) {
  try {
    const accepted = await rename({ sessionId, title })
    return { title: text(accepted.title, 'title') }
  } catch (error) {
    return { warning: `Session title not confirmed: ${error?.message ?? error}` }
  }
}

/** Observe an exact Session without activating an Agent. */
export async function observe(ctx, id, signal, projectionMode = 'none') {
  try {
    return await ctx.sessionQuery.observeSession(id, { signal, projectionMode })
  } catch (error) {
    if (error?.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
  }
}

export function releaseObservation(observation) {
  observation?.[Symbol.dispose]?.()
}

export const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
export const output = { schema: { type: 'object', additionalProperties: true, properties: {} }, render }
export const field = description => ({ type: 'string', description })
export const parameters = (properties, required = []) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
})
