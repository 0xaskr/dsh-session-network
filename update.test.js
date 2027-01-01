import assert from 'node:assert/strict'
import test from 'node:test'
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

test('full commit refs do not need a network lookup', async () => {
  const commit = 'D6E970C535DA623119724FAB1EB45A0B2A5E6315'
  assert.equal(await resolveCommit('github:example/plugin', commit, () => {
    throw new Error('network lookup should not run')
  }), commit.toLowerCase())
  assert.equal(installSpec('github:example/plugin#old', commit.toLowerCase()), `github:example/plugin#${commit.toLowerCase()}`)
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
