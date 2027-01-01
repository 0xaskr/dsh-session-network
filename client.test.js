import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

async function loadClient(fetchImpl) {
  const source = `${await readFile(new URL('./client.js', import.meta.url), 'utf8')}
  window.__dshSessionNetworkTest = {
    normalizeRef, semver, compareSemver, inspectGithubRef,
    gitUpdateAvailable, matchesTargetRef, invalidateRequest, en, zh,
  }
`
  let definition
  const browser = {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    fetch: fetchImpl,
  }
  vm.runInNewContext(source, browser, { filename: 'client.js' })
  assert.equal(definition?.id, 'dsh-session-network')
  return {
    module: definition.factory(name => {
      assert.equal(name, 'react')
      return {}
    }),
    helpers: browser.window.__dshSessionNetworkTest,
  }
}

test('client entry registers a Plugins tab with the manager update contract', async () => {
  const { module } = await loadClient()
  assert.deepEqual(Array.from(module.inject), ['slots', 'locale', 'remote'])

  const registrations = []
  const localeRegistrations = []
  const context = {
    effect(callback) {
      callback()
    },
    locale: {
      register(namespace, dictionaries) {
        localeRegistrations.push({ namespace, dictionaries })
        return () => {}
      },
      bind(namespace) {
        assert.equal(namespace, 'dshSessionNetworkGithub')
        return key => key
      },
    },
    slots: {
      inject(name, callback) {
        assert.equal(name, 'plugins.tab')
        callback()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
    remote: {},
  }

  module.apply(context)
  assert.equal(localeRegistrations.length, 1)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].options.id, 'dsh-session-network-github')
  assert.equal(registrations[0].options.name, 'plugins.tab')
  assert.equal(registrations[0].options.locale, 'dshSessionNetworkGithub')
  assert.equal(typeof registrations[0].options.inject, 'function')
  assert.equal(typeof registrations[0].component, 'function')
})

test('client GitHub helpers validate refs and compare large semvers exactly', async () => {
  const commit = 'D6E970C535DA623119724FAB1EB45A0B2A5E6315'
  const calls = []
  const { helpers } = await loadClient(async (url) => {
    calls.push(url)
    return {
      ok: true,
      json: async () => url.includes('/commits/')
        ? { sha: commit }
        : { name: 'dsh-session-network', version: '9007199254740993.0.0' },
    }
  })
  assert.equal(helpers.normalizeRef(' refs/heads/main '), 'refs/heads/main')
  assert.equal(helpers.semver('1.2.3+foo..bar'), undefined)
  assert.equal(helpers.compareSemver('9007199254740993.0.0', '9007199254740992.0.0'), 1)
  const target = await helpers.inspectGithubRef('main')
  assert.equal(target.ref, 'main')
  assert.equal(target.sha, commit.toLowerCase())
  assert.equal(target.version, '9007199254740993.0.0')
  assert.equal(calls.length, 2)
  assert.match(calls[0], /commits\/main$/u)
  assert.match(calls[1], new RegExp(`${commit.toLowerCase()}/package\\.json$`, 'u'))
})

test('client update checks only pinned Git installs and rejects a changed ref', async () => {
  const { helpers } = await loadClient()
  assert.equal(helpers.gitUpdateAvailable({ phase: 'ready', update: 'git' }), true)
  assert.equal(helpers.gitUpdateAvailable({ phase: 'ready', update: 'registry' }), false)
  assert.equal(helpers.gitUpdateAvailable({ phase: 'ready' }), false)
  assert.equal(helpers.gitUpdateAvailable({ phase: 'loading', update: 'git' }), false)
  assert.equal(helpers.matchesTargetRef(' main ', { ref: 'main' }), true)
  assert.equal(helpers.matchesTargetRef('release', { ref: 'main' }), false)
  assert.equal(helpers.matchesTargetRef('', { ref: 'main' }), false)
  assert.match(helpers.en.notGit, /node update\.js.*--ref main/u)
  assert.match(helpers.zh.notGit, /node update\.js.*--ref main/u)
})

test('a delayed main response cannot replace the result for a newly selected release', async () => {
  const late = Promise.withResolvers()
  const release = 'b'.repeat(40)
  const { helpers } = await loadClient(async url => ({
    ok: true,
    json: async () => {
      if (url.endsWith('/commits/main')) return late.promise
      if (url.endsWith('/commits/release')) return { sha: release }
      return { name: 'dsh-session-network', version: '3.3.0' }
    },
  }))
  const request = { controller: new AbortController() }
  const old = helpers.inspectGithubRef('main', request.controller.signal)
  helpers.invalidateRequest(request)
  const current = await helpers.inspectGithubRef('release')
  assert.equal(current.sha, release)
  late.resolve({ sha: 'a'.repeat(40) })
  await assert.rejects(old, { name: 'AbortError' })
})
