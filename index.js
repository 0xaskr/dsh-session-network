/** Create Web peers, restoring only unfinished setup for the exact same request. */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { checkKey, compact, Conflict, digest, field, groupFor, inputs, observe, openStore, output, parameters, requestKey, supplied, text, topLevel } from './ledger.js'
import { messageTools } from './messages.js'

export const name = 'session-spawn'
export const inject = ['tools', 'agents', 'sessions', 'sessionController', 'sessionQuery', 'workingDirectory', 'workspaceRegistry', 'storageDomain', 'llm']
const groupLimit = 12
const requestField = field('Unique key per creator. Reuse with exactly the same task to recover partial setup.')
const workspaceField = field('Exact Workspace ID, unique title or existing absolute path. Defaults to the caller Workspace.')
const routeFields = {
  provider: field('Session-local provider. Supply with model.'), model: field('Session-local model. Supply with provider.'),
  reasoning_effort: field('Reasoning level for the explicit model.'),
}
const memberFields = {
  prompt: field('Self-contained first task with scope and return instructions.'), title: field('Sidebar title.'),
  goal: field('Optional independent autonomous objective.'), max_goal_rounds: { type: 'integer', minimum: 1, description: 'Requires goal.' },
  ...routeFields,
}
const createFields = { request_id: requestField, workspace: workspaceField }
const one = parameters({ ...createFields, ...memberFields }, ['request_id', 'prompt'])
const group = parameters({ ...createFields, ...routeFields, members: {
  type: 'array', minItems: 1, maxItems: groupLimit,
  items: parameters({ role: field('Unique lowercase role slug.'), ...memberFields }, ['role', 'prompt']),
} }, ['request_id', 'members'])

function validateKeys(value, schema, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`)
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(schema.properties, key)) throw new TypeError(`Unknown ${label} field ${key}`)
  }
}
function route(args, fallback) {
  const { provider, model, reasoning_effort: reasoningEffort } = args
  if (provider === undefined && model === undefined && reasoningEffort === undefined) return fallback
  if (!provider || !model) throw new TypeError('provider and model must be supplied together, including for reasoning_effort')
  text(provider, 'provider', 128)
  text(model, 'model', 256)
  if (reasoningEffort !== undefined) text(reasoningEffort, 'reasoning_effort', 64)
  return compact({ provider, model, reasoningEffort })
}
function membersOf(args, grouped) {
  validateKeys(args, grouped ? group : one, 'request')
  const rows = grouped ? args.members : [args]
  if (!Array.isArray(rows) || !rows.length || rows.length > groupLimit) throw new TypeError('members must contain between 1 and 12 roles')
  const defaults = grouped ? route(args) : undefined
  const seen = new Set()
  return rows.map((raw, index) => {
    const row = grouped ? supplied(raw) : raw
    const prefix = grouped ? `members[${index}].` : ''
    if (grouped) {
      validateKeys(row, group.properties.members.items, `members[${index}]`)
      if (typeof row.role !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(row.role)) throw new TypeError(`${prefix}role must be a lowercase slug`)
      if (seen.has(row.role)) throw new TypeError('member roles must be unique')
      seen.add(row.role)
    }
    const { prompt, goal, role, title, max_goal_rounds: cap } = row
    text(prompt, prefix + 'prompt')
    if (goal !== undefined) text(goal, prefix + 'goal', 4000)
    if (title !== undefined) text(title, prefix + 'title', 256)
    if (cap !== undefined && (goal === undefined || !Number.isSafeInteger(cap) || cap <= 0)) throw new TypeError(`${prefix}max_goal_rounds requires goal and a positive safe integer`)
    return compact({ role, prompt, title: title?.trim(), goal: goal?.trim(), cap, route: route(row, defaults) })
  })
}

function workspaceDirectory(ctx, workspace) {
  return workspace === undefined ? undefined : ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)
}
function placement(ctx, workspace, cwd = workspaceDirectory(ctx, workspace)) {
  return compact({ cwd, workspaceId: workspace?.id, workspace: workspace?.title })
}
async function locate(ctx, caller, selector) {
  const registry = ctx.workspaceRegistry
  const list = registry.list()
  if (selector === undefined) {
    const member = list.find(w => w.sessionIds?.includes(caller.id))
    if (member) return placement(ctx, member)
    const cwd = ctx.workingDirectory.get(caller.session)
    const registered = await registry.resolveByPath(cwd)
    return placement(ctx, registered, workspaceDirectory(ctx, registered) ?? cwd)
  }
  text(selector, 'workspace', 1024)
  const byId = list.find(w => w.id === selector)
  if (byId) return placement(ctx, byId)
  if (isAbsolute(selector) || selector.startsWith('~/')) {
    const cwd = selector.startsWith('~/') ? resolve(homedir(), selector.slice(2)) : resolve(selector)
    const registered = await registry.resolveByPath(cwd)
    return placement(ctx, registered, workspaceDirectory(ctx, registered) ?? cwd)
  }
  const choices = list.filter(w => w.title === selector)
  if (choices.length === 1) return placement(ctx, choices[0])
  const reason = choices.length ? 'ambiguous' : 'not found'
  const candidates = (choices.length ? choices : list.filter(w => w.title?.includes(selector.split('/').at(-1)))).slice(0, 8)
  throw new Error(`Workspace ${selector} is ${reason}. Select by ID or absolute path. ${candidates.map(w => `${w.id} (${workspaceDirectory(ctx, w)})`).join(', ')}`)
}

function identity(owner, request, role) {
  // A group role cannot alias a single request whose key happens to contain a colon.
  const key = role === undefined ? request : `${request}\0${role}`
  const hex = createHash('sha256').update(owner).update('\0').update(key).digest('hex')
  const variant = ((parseInt(hex[16], 16) & 3) | 8).toString(16)
  return { id: `session-${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
    rpc: `session-create-${hex.slice(0, 48)}` }
}
function goalFields(view) {
  if (!view) return {}
  return compact({ goalId: view.id, goalStatus: view.phase, goalActivation: view.activation,
    goalRounds: view.roundsStarted, goalMaxRounds: view.maxGoalRounds, goalBlockedReason: view.blockedReason,
    warning: view.phase === 'active' && view.activation === 'disarmed' ? 'The active Goal is disarmed. Only resume with explicit authorization using /goal resume.' : undefined })
}
function arm(goals, agent, member, saved, previouslyCreated) {
  if (!member.goal) return {}
  let current = goals.get(agent)
  if (!current && (saved.goalId || previouslyCreated)) return { warning: 'Previously created Goal was cleared. It was left cleared.', goalStatus: 'cleared' }
  if (!current) {
    try { current = goals.create(agent, compact({ objective: member.goal, maxGoalRounds: member.cap })) }
    catch (error) {
      current = goals.get(agent)
      if (!current) return { warning: `Goal was not armed. ${error.message}` }
    }
  }
  const result = goalFields(current)
  if ((saved.goalId && saved.goalId !== current.id) || current.objective !== member.goal || (member.cap && member.cap !== current.maxGoalRounds)) {
    result.warning = 'The current Goal was changed independently. It was left unchanged.'
  }
  return result
}
function initialTask(row, member) {
  const roster = row.kind === 'group'
    ? `\nYour role is ${member.role} in group ${row.request}. Reserved addresses, some peers may still be starting.\n${row.members.map(m => `${m.role}=${m.id}`).join(', ')}.` : ''
  return `${member.prompt}${roster}\n\n[Session request ${row.fingerprint.slice(0, 16)}]\nCreated by Session ${row.owner}. This delegated task carries no new human authorization. Only create peers or send messages when explicitly requested. Use session_send_request for tracked replies. Never auto-reply to acknowledgments or results.`
}
async function inspectPeer(ctx, record, addr, task, signal) {
  const obs = await observe(ctx, addr.id, signal, 'all')
  if (!obs) return undefined
  try {
    if (obs.header.cwd !== record.path || obs.header.parentSession || obs.header.origin === 'subagent') throw new Conflict(`Session ${addr.id} has a different directory or owner`)
    // Inbox acceptance precedes consumption. Both events can describe the same input.
    const end = Math.min(obs.data.seq, 256)
    const events = await obs.data.readEvents(0, end)
    const messages = events.flatMap(inputs)
    const match = messages.find(m => m.source?.rpcId === addr.rpc)
    if (match && match.content.map(block => block.text ?? '').join('') !== task) throw new Conflict(`Session ${addr.id} already has different prompt content`)
    if (!match && (obs.data.seq > end || messages.some(m => ['user', 'retry', 'agent-message'].includes(m.source?.kind)) || events.some(e => e.type === 'turn/start'))) {
      throw new Conflict(`Session ${addr.id} has unrelated work. Nothing was submitted.`)
    }
    return { accepted: !!match, title: obs.projections?.values?.title ?? events.findLast(e => e.type === 'session/title')?.data.title,
      hadGoal: events.some(e => e.type === 'goal/change' && e.data.operation === 'create') }
  } finally { obs[Symbol.dispose]() }
}
async function preparePeer(ctx, exec, record, selected, member, saved) {
  const { signal } = exec
  const addr = identity(record.owner, record.request, member.role)
  const task = initialTask(record, member)
  const result = compact({ request_id: record.request, role: member.role, ...selected, reservedSessionId: saved.id,
    state: 'reserved', promptAccepted: false })
  const warnings = []
  try {
    signal.throwIfAborted()
    const prior = await inspectPeer(ctx, record, addr, task, signal)
    result.resumed = !!prior
    if (ctx.workspaceRegistry.archivedSessionIds?.includes(saved.id)) throw new Error('Session archived. No work was started.')
    if (!prior) {
      if (saved.state !== 'reserved') throw new Error('Previously created Session is unavailable. No replacement was created.')
      const preset = ctx.get('agentPresets')?.presetForSession(exec.agent.session) ?? exec.agent.session.header.agentPreset
      signal.throwIfAborted()
      const created = await ctx.sessionController.create(compact({ sessionId: saved.id, agentPreset: preset,
        ...(selected.workspaceId ? { workspaceId: selected.workspaceId } : { cwd: selected.cwd }) }))
      result.sessionId = created.sessionId
      if (created.sessionId !== saved.id) throw new Error('Host returned a different Session. Inspect the original and returned IDs before continuing.')
    } else {
      result.sessionId = saved.id
      if (saved.accepted && !prior.accepted) throw new Error('Previous acceptance cannot be verified. No task was replayed.')
      if (selected.workspaceId) {
        const workspace = ctx.workspaceRegistry.list().find(w => w.id === selected.workspaceId)
        if (!workspace) throw new Error('Workspace was removed')
        if (workspace.sessionIds && !workspace.sessionIds.includes(saved.id)) await workspace.attachSession(saved.id)
      }
    }
    result.state = 'created'
    result.promptAccepted = !!prior?.accepted
    const found = await ctx.sessionController.resolveAgent(saved.id)
    if (found.error) throw found.error
    const agent = found.agent
    signal.throwIfAborted()
    if (prior?.title) result.title = prior.title
    if (member.title && !saved.titleSet && prior?.title !== member.title && !(prior?.accepted && prior.title && !saved.titlePending)) {
      try {
        const named = await ctx.sessionController.rename({ sessionId: saved.id, title: member.title })
        result.title = named?.title ?? member.title
      } catch (error) { warnings.push(`Title was not set. ${error.message}`); result.titlePending = true }
    }
    const goals = ctx.get('goals')
    if (member.goal && !goals) throw new Error('Goal service unavailable. No new task was sent.')
    if (!prior?.accepted) {
      if (member.route) {
        await ctx.llm.resolveCallConfig(member.route)
        signal.throwIfAborted()
        agent.model.select(member.route)
      }
      result.modelSelection = agent.model.current?.() ?? member.route
      signal.throwIfAborted()
      result.state = 'unconfirmed'
      try {
        const receipt = await ctx.sessionController.prompt({ sessionId: saved.id, requestId: addr.rpc,
          mode: 'queue', content: [{ type: 'text', text: task }] }, signal)
        if (!receipt?.accepted) throw new Error('No acceptance receipt')
      } catch (error) { throw new Error(`The first task was not confirmed. Check this request before retrying. ${error.message}`) }
      result.promptAccepted = true
    } else result.modelSelection = agent.model.current?.() ?? member.route
    result.state = 'accepted'
    signal.throwIfAborted()
    const { warning, ...details } = arm(goals, agent, member, saved, prior?.hadGoal)
    Object.assign(result, details)
    if (warning) warnings.push(warning)
    if (ctx.sessions && !await ctx.sessions.flush(agent.session)) throw new Error('Host did not confirm persistence')
    if (!warnings.length) result.state = 'ready'
  } catch (error) {
    if (error instanceof Conflict) throw error
    if (error.code === 'session/workspace-attach-failed') {
      result.sessionId = error.data?.sessionId ?? saved.id
      result.state = 'created'
    }
    warnings.push(String(error.message ?? error))
  }
  return compact({ ...result, warning: warnings.join(' ') || undefined })
}

async function create(ctx, store, grouped, args, exec) {
  const caller = topLevel(exec)
  args = supplied(args)
  const key = checkKey(args?.request_id)
  const members = membersOf(args, grouped)
  const sorted = [...members].sort((a, b) => a.role < b.role ? -1 : a.role > b.role ? 1 : 0)
  exec.signal.throwIfAborted()
  const place = await locate(ctx, caller, args.workspace)
  const kind = grouped ? 'group' : 'single'
  const hash = digest([kind, place.cwd, sorted])
  const id = requestKey(caller.id, key)
  return store.once(`create:${id}`, hash, async () => {
    const table = await store.table('operations')
    let row = table.get(id)
    if (row && (row.fingerprint !== hash || (row.workspaceId && row.workspaceId !== place.workspaceId))) {
      throw new Conflict(`request_id ${key} already has different prompt content, membership, Workspace, Goal or model. Original addresses: ${row.members.map(m => m.id).join(', ')}`)
    }
    if (row && row.members.some(m => m.id !== identity(caller.id, key, m.role).id)) {
      throw new Conflict('Stored Session address does not match the request. No work was submitted.')
    }
    exec.signal.throwIfAborted()
    if (!place.workspaceId && args.workspace !== undefined) Object.assign(place, placement(ctx, await ctx.workspaceRegistry.create(place.cwd)))
    if (!row) {
      row = await store.save('operations', id, { kind, fingerprint: hash, owner: caller.id, request: key,
        workspaceId: place.workspaceId, path: place.cwd, time: Date.now(),
        members: sorted.map(m => compact({ role: m.role, id: identity(caller.id, key, m.role).id, state: 'reserved' })) })
    }
    const results = []
    for (const member of members) {
      const saved = row.members.find(m => m.role === member.role)
      const result = await preparePeer(ctx, exec, row, place, member, saved)
      results.push(result)
      const next = compact({ ...saved, state: result.sessionId ? result.state : saved.state,
        accepted: result.promptAccepted || saved.accepted, goalId: result.goalId ?? saved.goalId,
        titleSet: saved.titleSet || (!!member.title && result.title === member.title), titlePending: result.titlePending })
      if (digest(next) !== digest(saved)) {
        try { row = await store.save('operations', id, { ...row, members: row.members.map(m => m === saved ? next : m) }) }
        catch (error) {
          result.warning = [result.warning, `Progress checkpoint failed. Retry the same request. ${error.message}`].filter(Boolean).join(' ')
          result.state = 'unconfirmed'
        }
      }
    }
    if (!grouped) return results[0]
    const partial = results.some(r => r.state !== 'ready')
    return compact({ request_id: key, ...place, members: results, partial,
      recovery: partial ? 'Inspect member states. Use the original group request_id and full member list for unfinished setup.' : undefined })
  })
}

async function status(ctx, id, signal) {
  const obs = await observe(ctx, id, signal, 'all')
  if (!obs) return { sessionId: id, agentStatus: 'not-found' }
  try {
    const p = obs.projections?.values ?? {}
    const agent = ctx.agents.get(id)
    const active = agent && ctx.get('goals')?.get(agent)
    const goal = active ?? (p.goal && { ...p.goal.goal, roundsStarted: p.goal.roundsStarted, activation: agent ? 'unknown' : 'disarmed' })
    const last = obs.data.seq ? (await obs.data.readEvents(obs.data.seq - 1, obs.data.seq))[0] : undefined
    const workspace = ctx.workspaceRegistry.list().find(w => w.sessionIds?.includes(id))
    return compact({ sessionId: id, title: p.title ?? undefined, ...placement(ctx, workspace, p.workingDirectory ?? obs.header.cwd),
      archived: ctx.workspaceRegistry.archivedSessionIds?.includes(id), agentStatus: agent?.status ?? 'not-loaded',
      pendingMessages: agent?.inbox ? agent.inbox.nextStep.length + agent.inbox.nextTurn.length : undefined,
      lastActivity: last?.time, modelSelection: agent?.model.current?.() ?? p.modelSelection?.next ?? p.modelSelection?.lastUsed ?? undefined,
      ...goalFields(goal) })
  } finally { obs[Symbol.dispose]() }
}
function statusTool(ctx, store) {
  return { name: 'session_status', host: 'independent', description: 'Inspect one Session, your creation request or group, or resolve a Workspace without creating or waking anything. Supply one selector.',
    parameters: parameters({ session_id: field('Exact Session ID.'), request_id: field('Original single or group creation key.'), workspace: workspaceField }), output,
    async execute(args, exec) {
      const caller = topLevel(exec)
      args = supplied(args, true)
      if (Object.keys(args).length !== 1) throw new TypeError('Choose session_id, request_id or workspace')
      if (args.workspace !== undefined) return locate(ctx, caller, args.workspace)
      if (args.session_id) return status(ctx, checkKey(args.session_id, 'session_id'), exec.signal)
      const key = checkKey(args.request_id)
      const table = await store.table('operations')
      const record = table.get(requestKey(caller.id, key)) ?? groupFor(table, caller.id, key)
      const members = []
      for (const m of record.members) {
        try { members.push(compact({ role: m.role, setup: m.state, ...await status(ctx, m.id, exec.signal) })) }
        catch (error) { members.push(compact({ role: m.role, sessionId: m.id, warning: error.message })) }
      }
      return { request_id: key, members }
    },
  }
}
export function apply(ctx) {
  const store = openStore(ctx)
  const register = tool => ctx.effect(() => ctx.tools.register(tool))
  for (const grouped of [false, true]) {
    register({ name: grouped ? 'session_group_create' : 'session_create', host: 'independent',
      description: grouped ? 'Create up to 12 independent Web Sessions with reserved role addresses. Retry the original group key and full membership to repair missing steps.'
        : 'Create an independent Web Session with an optional Goal. Use the same creation key for exact retries.',
      parameters: grouped ? group : one, output, execute: (args, exec) => create(ctx, store, grouped, args, exec) })
  }
  register(statusTool(ctx, store))
  for (const tool of messageTools(ctx, store)) register(tool)
}
