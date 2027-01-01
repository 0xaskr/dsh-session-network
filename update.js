#!/usr/bin/env node
/** Resolve a Git ref and pin the installed DSH profile to that commit. */
import { execFile as spawnFile, spawn } from 'node:child_process'
import { parseArgs, promisify } from 'node:util'

const execFile = promisify(spawnFile)

export const DEFAULT_SOURCE = 'github:0xaskr/dsh-session-network'
export const DEFAULT_REF = 'main'
export const DEFAULT_PROFILE = process.env.DSH_PROFILE || 'web'

export const usage = `dsh-session-network-update [options]

Resolve a GitHub branch or tag and pin the DSH profile to its full commit.

  --profile NAME  DSH profile to update (default: ${DEFAULT_PROFILE})
  --source SPEC   Git source without credentials or query parameters (default: ${DEFAULT_SOURCE})
  --ref REF       branch, tag, refs/* name, or full commit SHA (default: source #ref or ${DEFAULT_REF})
  --dry-run       print the resolved spec without changing the profile
  --help          show this help`

const options = {
  profile: { type: 'string' },
  source: { type: 'string' },
  ref: { type: 'string' },
  'dry-run': { type: 'boolean' },
}

const simpleRef = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u
const sourceError = () => new TypeError(
  'Use a Git source without embedded credentials, query parameters, or unsafe ref fragments',
)

function checkSource(source) {
  if (typeof source !== 'string' || !source.trim()) throw new TypeError('--source must be nonblank')
  const value = source.trim()
  if (value !== source || value.startsWith('-') || value.includes('?')) throw sourceError()
  const [base, ref, extra] = value.replace(/^git\+/i, '').split('#')
  if (!base || extra !== undefined || (ref !== undefined && !simpleRef.test(ref))) throw sourceError()
  if (/^(?:https?|ssh):/i.test(base)) {
    const url = URL.parse(base)
    const http = /^https?:/i.test(base)
    if (!url?.hostname || url.password || (http && url.username)) throw sourceError()
    return
  }
  if (/^(?:github|gitlab|bitbucket):/i.test(base)
    && !/^(?:github|gitlab|bitbucket):(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+$/u.test(base)) throw sourceError()
  const at = base.indexOf('@')
  if (at > 0 && base.slice(0, at).includes(':')) throw sourceError()
}

function checkRef(ref) {
  if (typeof ref !== 'string' || !ref || /[\s:#?]/u.test(ref)) {
    throw new TypeError('--ref must be a branch, tag, refs/* name, or full commit SHA')
  }
}

export function parseUpdateCommand(argv) {
  const { values, positionals, tokens } = parseArgs({ args: argv, options, allowPositionals: true, tokens: true })
  if (positionals.length) throw new Error('Unexpected positional arguments')
  const seen = new Set()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) throw new Error(`Duplicate option --${token.name}`)
    seen.add(token.name)
  }
  const profile = values.profile ?? DEFAULT_PROFILE
  const source = values.source ?? DEFAULT_SOURCE
  if (typeof profile !== 'string' || !profile.trim()) throw new TypeError('--profile must be nonblank')
  checkSource(source)
  const ref = values.ref ?? source.split('#')[1] ?? DEFAULT_REF
  checkRef(ref)
  return { profile, source, ref, dryRun: values['dry-run'] === true }
}

function remoteUrl(source) {
  const value = source.replace(/#.*$/s, '').replace(/^git\+/i, '')
  if (value.startsWith('github:')) return `https://github.com/${value.slice('github:'.length)}.git`
  if (value.startsWith('gitlab:')) return `https://gitlab.com/${value.slice('gitlab:'.length)}.git`
  if (value.startsWith('bitbucket:')) return `https://bitbucket.org/${value.slice('bitbucket:'.length)}.git`
  return value
}

function refCandidates(ref) {
  if (/^[0-9a-f]{40}$/iu.test(ref)) return []
  if (ref.startsWith('refs/')) {
    if (ref.endsWith('^{}')) return [ref, ref.slice(0, -3)]
    if (ref.startsWith('refs/tags/')) return [`${ref}^{}`, ref]
    return [ref, `${ref}^{}`]
  }
  return [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`]
}

function rows(output) {
  return output.trim().split(/\r?\n/u).filter(Boolean).map(line => {
    const [commit, name] = line.split(/\s+/u)
    return { commit, name }
  })
}

export async function resolveCommit(source, ref, run = execFile) {
  checkSource(source)
  checkRef(ref)
  if (/^[0-9a-f]{40}$/iu.test(ref)) return ref.toLowerCase()
  const candidates = refCandidates(ref)
  let output
  try {
    ({ stdout: output } = await run('git', ['ls-remote', '--exit-code', '--', remoteUrl(source), ...candidates]))
  } catch {
    throw new Error(`Could not resolve Git ref ${ref}`)
  }
  const listed = rows(output)
  const found = candidates.map(candidate => listed.find(row => row.name === candidate)).find(Boolean)
  if (!found || !/^[0-9a-f]{40}$/iu.test(found.commit)) throw new Error(`Git ref ${ref} did not resolve to a full commit SHA`)
  return found.commit.toLowerCase()
}

export function installSpec(source, commit) {
  checkSource(source)
  return `${source.replace(/#.*$/s, '')}#${commit}`
}

async function runDsh(args) {
  await new Promise((resolve, reject) => {
    const child = spawn('dsh', args, { stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`dsh plugin exited with ${signal ?? `code ${code}`}`))
    })
  })
}

export async function updateProfile(input, run = runDsh, resolve = resolveCommit) {
  checkSource(input.source)
  const commit = await resolve(input.source, input.ref)
  const spec = installSpec(input.source, commit)
  if (!input.dryRun) await run(['plugin', '--profile', input.profile, 'add', spec, '--save-exact'])
  return { ...input, commit, spec, applied: !input.dryRun }
}

async function main() {
  const argv = process.argv.slice(2)
  if (!argv.length || argv.includes('--help')) {
    console.log(usage)
    return
  }
  const result = await updateProfile(parseUpdateCommand(argv))
  console.log(JSON.stringify(result))
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
