import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PROFILE, installSpec, parseUpdateCommand, resolveCommit, updateProfile } from './update.js'

test('update command defaults to the web profile and main branch', () => {
  assert.deepEqual(parseUpdateCommand([]), {
    profile: DEFAULT_PROFILE, source: 'github:0xaskr/dsh-session-network', ref: 'main', dryRun: false,
  })
})

test('update command accepts a release ref and dry-run', () => {
  assert.deepEqual(parseUpdateCommand([
    '--profile', 'work', '--source', 'github:example/plugin', '--ref', 'v3.1.0', '--dry-run',
  ]), {
    profile: 'work', source: 'github:example/plugin', ref: 'v3.1.0', dryRun: true,
  })
})

test('a pinned source stays pinned unless an explicit ref overrides it', async () => {
  const commit = '1'.repeat(40)
  const source = `github:example/plugin#${commit}`
  const pinned = parseUpdateCommand(['--source', source, '--dry-run'])
  assert.equal(pinned.ref, commit)
  assert.equal((await updateProfile(pinned)).spec, source)
  const tag = 'github:example/plugin#v1.0.0'
  assert.equal(parseUpdateCommand(['--source', tag]).ref, 'v1.0.0')
  assert.equal(parseUpdateCommand(['--source', tag, '--ref', 'main']).ref, 'main')
})

test('rejects ambiguous update targets before invoking Git or DSH', () => {
  for (const args of [
    ['--profile', 'web', '--profile=test'],
    ['--source=github:example/a', '--source', 'github:example/b'],
    ['--ref', 'v1.0.0', '--ref', 'main'],
  ]) assert.throws(() => parseUpdateCommand(args), /Duplicate option/)
  assert.throws(() => parseUpdateCommand(['--source=--unexpected']), /Git source/)
  assert.throws(() => parseUpdateCommand(['--ref', 'https://example.invalid/repo']), /--ref/)
})

test('rejects credentials, query parameters and unsafe source fragments before resolving or installing', async t => {
  const commit = 'a'.repeat(40)
  const run = t.mock.fn()
  const safeError = error => {
    assert.match(error.message, /without embedded credentials/)
    assert.doesNotMatch(error.message, /private|example\.invalid|access_token/)
    return true
  }
  for (const source of [
    'http://private@example.invalid/repo', 'https://:private@example.invalid/repo',
    'git+https://user:private@example.invalid/repo', ' Git+HTTP://private@example.invalid/repo ',
    'git+ssh://git:private@example.invalid/repo', 'https://example.invalid/repo#access_token=private',
    'github:example/plugin#main#private',
    'https://example.invalid/repo?access_token=private', 'github:example/plugin?access_token=private',
    'git+ssh://git@example.invalid/repo#release?access_token=private',
  ]) {
    assert.throws(() => parseUpdateCommand(['--source', source]), safeError)
    await assert.rejects(resolveCommit(source, 'main', run), safeError)
    await assert.rejects(resolveCommit(source, commit, run), safeError)
    assert.throws(() => installSpec(source, commit), safeError)
    await assert.rejects(updateProfile({ source, ref: 'main', dryRun: false }, run, run), safeError)
  }
  assert.equal(run.mock.callCount(), 0)
})

test('dry-run and ref errors never echo source credentials or Git stderr', async t => {
  for (const source of [
    'git+https://user:private@example.invalid/repo', 'https://example.invalid/repo?access_token=private',
  ]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./update.js', import.meta.url)),
      '--source', source, '--ref', 'a'.repeat(40), '--dry-run',
    ], { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /without embedded credentials/)
    assert.doesNotMatch(result.stderr, /private|example\.invalid/)
  }

  const run = t.mock.fn(async () => {
    throw Object.assign(new Error('fatal: access_token=private'), { stderr: 'fatal: access_token=private' })
  })
  await assert.rejects(resolveCommit('https://example.invalid/repo', 'main', run), error => {
    assert.equal(error.message, 'Could not resolve Git ref main')
    assert.doesNotMatch(error.message, /private|example\.invalid/)
    return true
  })
  assert.equal(run.mock.callCount(), 1)
})

test('still accepts uncredentialed HTTPS and SSH Git sources', async () => {
  const ref = 'a'.repeat(40)
  for (const source of ['git+https://example.invalid/repo.git', 'git+ssh://git@example.invalid/repo.git', 'git@example.invalid:repo.git']) {
    const input = parseUpdateCommand(['--source', source, '--ref', ref, '--dry-run'])
    assert.equal((await updateProfile(input)).spec, `${source}#${ref}`)
  }
})

test('full commit refs do not need a network lookup', async () => {
  const commit = 'D6E970C535DA623119724FAB1EB45A0B2A5E6315'
  assert.equal(await resolveCommit('github:example/plugin', commit, () => {
    throw new Error('network lookup should not run')
  }), commit.toLowerCase())
  assert.equal(installSpec('github:example/plugin#old', commit.toLowerCase()), `github:example/plugin#${commit.toLowerCase()}`)
})

test('legacy source fragments remain compatible when they are simple refs', () => {
  const input = parseUpdateCommand(['--source', 'github:example/plugin#old', '--ref', 'main', '--dry-run'])
  assert.equal(input.source, 'github:example/plugin#old')
  assert.equal(installSpec(input.source, 'a'.repeat(40)), `github:example/plugin#${'a'.repeat(40)}`)
})

test('branch resolution prefers the exact branch row', async () => {
  const commit = 'd6e970c535da623119724fab1eb45a0b2a5e6315'
  const run = async (_command, args) => {
    assert.deepEqual(args.slice(0, 3), ['ls-remote', '--exit-code', '--'])
    return { stdout: `${commit}\trefs/tags/main\n${commit}\trefs/heads/main\n` }
  }
  assert.equal(await resolveCommit('github:example/plugin', 'main', run), commit)
})

test('annotated tag refs prefer the peeled commit row', async () => {
  const tagObject = '1111111111111111111111111111111111111111'
  const commit = 'd6e970c535da623119724fab1eb45a0b2a5e6315'
  const run = async (_command, args) => {
    assert.deepEqual(args.slice(0, 3), ['ls-remote', '--exit-code', '--'])
    return { stdout: `${tagObject}\trefs/tags/v3.1.0\n${commit}\trefs/tags/v3.1.0^{}\n` }
  }
  assert.equal(await resolveCommit('github:example/plugin', 'refs/tags/v3.1.0', run), commit)
})

test('dry-run resolves a pinned spec without invoking dsh', async () => {
  const commit = 'd6e970c535da623119724fab1eb45a0b2a5e6315'
  const result = await updateProfile(
    { profile: 'web', source: 'github:example/plugin', ref: 'main', dryRun: true },
    () => { throw new Error('dsh should not run') },
    async () => commit,
  )
  assert.deepEqual(result, {
    profile: 'web', source: 'github:example/plugin', ref: 'main', dryRun: true, commit,
    spec: `github:example/plugin#${commit}`, applied: false,
  })
})

test('a real update forwards the pinned spec to dsh plugin', async () => {
  const commit = 'd6e970c535da623119724fab1eb45a0b2a5e6315'
  let args
  const result = await updateProfile(
    { profile: 'work', source: 'github:example/plugin', ref: 'main', dryRun: false },
    async value => { args = value },
    async () => commit,
  )
  assert.deepEqual(args, [
    'plugin', '--profile', 'work', 'add', `github:example/plugin#${commit}`, '--save-exact',
  ])
  assert.equal(result.applied, true)
})
