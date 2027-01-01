/** Durable idempotency and send-result records for the Session network layer. */
import { compact, Conflict, digest, requestKey } from './ledger.js'

function optionalString(value) {
  return value === undefined || typeof value === 'string'
}

function table(check) {
  return {
    valueSchema: {
      parse(row) {
        if (!row || typeof row.owner !== 'string' || typeof row.request !== 'string'
          || !/^[a-f0-9]{64}$/.test(row.fingerprint) || !Number.isSafeInteger(row.time) || !check(row)) {
          throw new Error('Invalid Session network record')
        }
        return row
      },
    },
  }
}

const spec = {
  name: 'session_network',
  version: 1,
  layout: 'per-record',
  tables: {
    endpoints: table(row => typeof row.sessionId === 'string'
      && (row.workspaceId === undefined || typeof row.workspaceId === 'string')
      && optionalString(row.workspace)
      && (row.pendingAttach === undefined
        || (row.pendingAttach === true && row.state === 'unknown' && typeof row.workspaceId === 'string'))
      && optionalString(row.pendingTitle)
      && typeof row.cwd === 'string'
      && ['reserved', 'ready', 'unknown', 'archived'].includes(row.state)),
    messages: table(row => typeof row.target === 'string'
      && ['accepted', 'unknown', 'rejected'].includes(row.status)
      && optionalString(row.messageId)
      && optionalString(row.code)
      && optionalString(row.kind)
      && optionalString(row.correlationId)
      && optionalString(row.replyTo)),
  },
}

/** Open the one durable domain owned by the network layer. */
export function openNetworkStore(ctx) {
  const pending = new Map()
  let writes = Promise.resolve()
  let opening

  function ready() {
    opening ??= ctx.storageDomain.open(spec).catch(error => {
      opening = undefined
      throw error
    })
    return opening
  }

  ctx.effect(() => async () => {
    await Promise.allSettled([...pending.values()].map(item => item.promise))
    if (opening) await (await opening).close()
  })

  return {
    async table(name) {
      return (await ready()).table(name)
    },

    async save(name, key, value) {
      const row = spec.tables[name].valueSchema.parse(compact(value))
      await (await ready()).table(name).put(key, row)
      return row
    },

    serialize(operation) {
      const result = writes.then(operation)
      writes = result.catch(() => {})
      return result
    },

    async once(key, fingerprint, operation) {
      const current = pending.get(key)
      if (current) {
        if (current.fingerprint !== fingerprint) {
          throw new Conflict('idempotency key is in use with different content')
        }
        return current.promise
      }
      const promise = Promise.resolve().then(operation)
      pending.set(key, { fingerprint, promise })
      try {
        return await promise
      } finally {
        pending.delete(key)
      }
    },
  }
}

export { digest, requestKey }
