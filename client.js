/** Client half: add a GitHub ref checker to the DSH Web Plugins page. */

const PACKAGE_NAME = 'dsh-session-network'
const GITHUB_OWNER = '0xaskr'
const GITHUB_REPOSITORY = 'dsh-session-network'
const GITHUB_SOURCE = `github:${GITHUB_OWNER}/${GITHUB_REPOSITORY}`
const DEFAULT_REF = 'main'
const LOCALE_NAMESPACE = 'dshSessionNetworkGithub'
let ReactRuntime

const en = {
  title: 'GitHub updates',
  description: 'Check a branch or tag, then let DSH install the exact commit with its native rollback flow.',
  current: 'Installed bundle',
  package: 'Package',
  version: 'Version',
  source: 'Source',
  unavailable: 'The installed bundle is not available to the plugin manager.',
  notGit: 'Web updates require a Git installation pinned to a full commit SHA. From the repository root, run node update.js --profile web --ref main once, then retry here.',
  refLabel: 'GitHub branch, tag, or commit',
  refPlaceholder: 'main or a release tag',
  check: 'Check for update',
  checking: 'Checking GitHub…',
  checkingInstalled: 'Reading installed bundle…',
  remote: 'GitHub target',
  remoteVersion: 'Remote version',
  commit: 'Commit',
  update: 'Open native update',
  updated: 'The native DSH update request was sent. Confirm the dialog if it appears to install this pinned commit.',
  sameVersion: 'GitHub reports version {version}; it is not newer than the installed version.',
  invalidRef: 'Enter a branch, tag, or full 40-character commit SHA.',
  invalidPackage: 'The selected ref does not contain a valid dsh-session-network package.json.',
  networkError: 'GitHub could not be checked: {message}',
  stale: 'The selected ref or installed bundle changed. Check again before updating.',
  retry: 'Retry',
  viewInstalled: 'View installed bundle',
  noSource: 'Not reported',
}

const zh = {
  title: 'GitHub 更新',
  description: '检查分支或 tag，然后交给 DSH 原生更新流程安装固定提交，并保留失败回滚。',
  current: '当前安装',
  package: '包名',
  version: '版本',
  source: '来源',
  unavailable: '插件管理器没有找到当前安装包。',
  notGit: '网页更新需要将 Git 安装源固定到完整提交 SHA。请在本仓库根目录运行一次 node update.js --profile web --ref main，然后重试。',
  refLabel: 'GitHub 分支、tag 或提交',
  refPlaceholder: 'main 或发布标签',
  check: '检查更新',
  checking: '正在检查 GitHub…',
  checkingInstalled: '正在读取已安装包…',
  remote: 'GitHub 目标',
  remoteVersion: '远端版本',
  commit: '提交',
  update: '打开原生更新',
  updated: '已向 DSH 原生更新流程发起请求；如果出现对话框，请在那里确认安装固定提交。',
  sameVersion: 'GitHub 返回的版本 {version} 不高于当前安装版本。',
  invalidRef: '请输入分支、tag 或完整 40 位 commit SHA。',
  invalidPackage: '该 ref 中没有有效的 dsh-session-network package.json。',
  networkError: '无法检查 GitHub：{message}',
  stale: '所选版本或已安装包有变化，请重新检查后再更新。',
  retry: '重试',
  viewInstalled: '查看已安装包',
  noSource: '未报告',
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function textOf(t, key, params) {
  if (typeof t === 'function') return t(key, params)
  let value = (zh[key] ?? en[key] ?? key)
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replaceAll(`{${name}}`, String(replacement))
  }
  return value
}

function normalizeRef(value) {
  const ref = String(value ?? '').trim()
  if (ref.length === 0 || ref.length > 256 || /[\u0000-\u001f\u007f]/u.test(ref)) {
    throw new Error('invalid ref')
  }
  return ref
}

function gitUpdateAvailable(installed) {
  return installed?.phase === 'ready' && installed.update === 'git'
}

function matchesTargetRef(value, target) {
  return value.trim() === target.ref
}

function invalidateRequest(request) {
  request.controller?.abort()
  request.controller = undefined
}

function validSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/iu.test(value)
}

function semver(value) {
  if (typeof value !== 'string') return undefined
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u.exec(value)
  if (!match) return undefined
  const pre = match[4] === undefined ? undefined : match[4].split('.')
  if (pre?.some(item => item.length === 0 || (/^0\d+$/u.test(item)))) return undefined
  return { major: match[1], minor: match[2], patch: match[3], pre }
}

function compareSemver(left, right) {
  const a = semver(left)
  const b = semver(right)
  if (a === undefined || b === undefined) throw new Error('invalid semver')
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key].length !== b[key].length) return a[key].length > b[key].length ? 1 : -1
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1
  }
  if (a.pre === undefined && b.pre !== undefined) return 1
  if (a.pre !== undefined && b.pre === undefined) return -1
  if (a.pre === undefined) return 0
  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index++) {
    const leftPart = a.pre[index]
    const rightPart = b.pre[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    if (leftPart === rightPart) continue
    const leftNumeric = /^\d+$/u.test(leftPart)
    const rightNumeric = /^\d+$/u.test(rightPart)
    if (leftNumeric && rightNumeric) {
      const leftNumber = leftPart.replace(/^0+/u, '') || '0'
      const rightNumber = rightPart.replace(/^0+/u, '') || '0'
      if (leftNumber.length !== rightNumber.length) return leftNumber.length > rightNumber.length ? 1 : -1
      return leftNumber > rightNumber ? 1 : -1
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    return leftPart > rightPart ? 1 : -1
  }
  return 0
}

async function githubJson(url, signal) {
  const response = await fetch(url, { headers: { Accept: 'application/vnd.github+json' }, signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const value = await response.json()
  signal?.throwIfAborted()
  return value
}

async function inspectGithubRef(input, signal) {
  const ref = normalizeRef(input)
  let sha = ref
  if (!validSha(sha)) {
    const result = await githubJson(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPOSITORY}/commits/${encodeURIComponent(ref)}`,
      signal,
    )
    sha = result?.sha
  }
  if (!validSha(sha)) throw new Error('GitHub returned an invalid commit SHA')
  sha = sha.toLowerCase()
  const packageJson = await githubJson(
    `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPOSITORY}/${sha}/package.json`,
    signal,
  )
  if (packageJson?.name !== PACKAGE_NAME || semver(packageJson?.version) === undefined) {
    throw new Error('invalid package metadata')
  }
  return { ref, sha, version: packageJson.version }
}

async function readInstalledBundle(ctx) {
  const result = await ctx.remote.pluginManager.listBundles({})
  if (!result?.ok) throw new Error(result?.error?.message ?? 'plugin manager request failed')
  const bundle = result.value?.find(item => item.name === PACKAGE_NAME)
  if (bundle === undefined || !bundle.installed || bundle.version === undefined) {
    throw new Error('bundle is not installed')
  }
  return {
    version: bundle.version,
    source: bundle.source,
    update: bundle.update,
  }
}

const styles = {
  root: {
    boxSizing: 'border-box',
    maxWidth: '760px',
    margin: '0 auto',
    padding: '28px 24px 40px',
    color: 'var(--dsw-alias-label-primary)',
    fontFamily: 'inherit',
  },
  title: { margin: '0 0 8px', fontSize: '22px', lineHeight: 1.25, fontWeight: 650 },
  description: { margin: '0 0 24px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 },
  section: {
    padding: '18px',
    marginBottom: '16px',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: '12px',
    background: 'var(--dsw-alias-bg-layer-1)',
  },
  sectionTitle: { margin: '0 0 14px', fontSize: '15px', fontWeight: 650 },
  grid: { display: 'grid', gridTemplateColumns: 'minmax(90px, 120px) 1fr', gap: '9px 16px', lineHeight: 1.4 },
  label: { color: 'var(--dsw-alias-label-secondary)' },
  code: { overflowWrap: 'anywhere', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' },
  form: { display: 'flex', gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap' },
  field: { flex: '1 1 320px', minWidth: '220px' },
  fieldLabel: { display: 'block', marginBottom: '7px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' },
  input: {
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '38px',
    padding: '8px 10px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '8px',
    background: 'var(--dsw-alias-bg-base)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
  },
  button: {
    minHeight: '38px',
    padding: '8px 14px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '8px',
    background: 'var(--dsw-alias-bg-base)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontWeight: 600,
    cursor: 'pointer',
  },
  primary: {
    borderColor: 'var(--dsw-alias-brand-primary)',
    background: 'var(--dsw-alias-brand-primary)',
    color: 'var(--dsw-alias-bg-base)',
  },
  muted: { marginTop: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.45 },
  error: { marginTop: '12px', color: 'var(--dsw-alias-state-error-primary)', lineHeight: 1.45 },
  success: { marginTop: '12px', color: 'var(--dsw-alias-state-success-primary)', lineHeight: 1.45 },
  warning: { marginTop: '12px', color: 'var(--dsw-alias-state-warn-primary)', lineHeight: 1.45 },
  result: { marginTop: '18px', paddingTop: '16px', borderTop: '1px solid var(--dsw-alias-border-l1)' },
  actions: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', marginTop: '16px' },
}

function Button({ children, primary, disabled, onClick, type = 'button' }) {
  return ReactRuntime.createElement('button', {
    type,
    disabled,
    onClick,
    style: { ...styles.button, ...(primary ? styles.primary : {}), ...(disabled ? { opacity: 0.55, cursor: 'default' } : {}) },
  }, children)
}

function GithubUpdateTab({ update, openPackage, githubContext, t }) {
  const [ref, setRef] = ReactRuntime.useState(DEFAULT_REF)
  const [installed, setInstalled] = ReactRuntime.useState({ phase: 'loading' })
  const [result, setResult] = ReactRuntime.useState(null)
  const [reload, setReload] = ReactRuntime.useState(0)
  const request = ReactRuntime.useRef({ controller: undefined })
  const installedRef = ReactRuntime.useRef(installed)
  installedRef.current = installed

  ReactRuntime.useEffect(() => {
    let active = true
    let generation = 0
    const load = async () => {
      const current = ++generation
      if (!active) return
      invalidateRequest(request.current)
      setResult(null)
      setInstalled({ phase: 'loading' })
      try {
        const value = await readInstalledBundle(githubContext)
        if (active && current === generation) setInstalled({ phase: 'ready', ...value })
      } catch (error) {
        if (active && current === generation) setInstalled({ phase: 'error', message: messageOf(error) })
      }
    }
    void load()
    const off = githubContext.remote.$on('plugin-manager/changed', load)
    return () => { active = false; invalidateRequest(request.current); off?.() }
  }, [githubContext, reload])

  const check = async event => {
    event?.preventDefault?.()
    invalidateRequest(request.current)
    if (!gitUpdateAvailable(installedRef.current)) return
    let normalized
    try {
      normalized = normalizeRef(ref)
    } catch (_error) {
      setResult({ phase: 'error', message: textOf(t, 'invalidRef') })
      return
    }
    const controller = new AbortController()
    request.current.controller = controller
    setResult({ phase: 'checking', ref: normalized })
    try {
      const target = await inspectGithubRef(normalized, controller.signal)
      if (controller.signal.aborted) return
      const latest = installedRef.current
      if (!gitUpdateAvailable(latest)) return
      if (compareSemver(target.version, latest.version) <= 0) {
        setResult({ phase: 'same', target })
      } else {
        setResult({ phase: 'ready', target })
      }
    } catch (error) {
      if (controller.signal.aborted) return
      const invalidPackage = messageOf(error) === 'invalid package metadata'
      setResult({ phase: 'error', message: textOf(t, invalidPackage ? 'invalidPackage' : 'networkError', { message: messageOf(error) }) })
    } finally {
      if (request.current.controller === controller) request.current.controller = undefined
    }
  }

  const apply = () => {
    if (result?.phase !== 'ready') return
    const target = result.target
    const current = installedRef.current
    if (!gitUpdateAvailable(current)
      || !matchesTargetRef(ref, target)
      || compareSemver(target.version, current.version) <= 0) {
      setResult({ phase: 'stale', target })
      return
    }
    setResult({ ...result, phase: 'submitted' })
    update({ packageName: PACKAGE_NAME, version: target.version, spec: `${GITHUB_SOURCE}#${target.sha}` })
  }

  const row = (label, value, mono = false) => ReactRuntime.createElement(ReactRuntime.Fragment, { key: label },
    ReactRuntime.createElement('div', { style: styles.label }, label),
    ReactRuntime.createElement('div', { style: mono ? styles.code : undefined }, value),
  )

  const currentContent = installed.phase === 'loading'
    ? ReactRuntime.createElement('div', { style: styles.muted, role: 'status' }, textOf(t, 'checkingInstalled'))
    : installed.phase === 'error'
      ? ReactRuntime.createElement('div', { style: styles.error, role: 'alert' }, textOf(t, 'unavailable'))
      : ReactRuntime.createElement('div', { style: styles.grid },
        row(textOf(t, 'package'), PACKAGE_NAME, true),
        row(textOf(t, 'version'), installed.version, true),
        row(textOf(t, 'source'), installed.source || textOf(t, 'noSource'), true),
      )

  let resultContent = null
  if (result?.phase === 'checking') resultContent = ReactRuntime.createElement('div', { style: styles.muted, role: 'status', 'aria-live': 'polite' }, textOf(t, 'checking'))
  if (result?.phase === 'error') resultContent = ReactRuntime.createElement('div', { style: styles.error, role: 'alert' }, result.message)
  if (result?.phase === 'same') resultContent = ReactRuntime.createElement('div', { style: styles.warning, role: 'status' }, textOf(t, 'sameVersion', { version: result.target.version }))
  if (result?.phase === 'stale') resultContent = ReactRuntime.createElement('div', { style: styles.warning, role: 'alert' }, textOf(t, 'stale'))
  if (result?.phase === 'ready' || result?.phase === 'submitted') {
    resultContent = ReactRuntime.createElement('div', { style: styles.result },
      ReactRuntime.createElement('div', { style: styles.grid },
        row(textOf(t, 'remoteVersion'), result.target.version, true),
        row(textOf(t, 'commit'), result.target.sha, true),
      ),
      ReactRuntime.createElement('div', { style: result.phase === 'submitted' ? styles.success : styles.actions },
        result.phase === 'submitted'
          ? textOf(t, 'updated')
          : ReactRuntime.createElement(Button, { primary: true, onClick: apply }, textOf(t, 'update')),
      ),
    )
  }

  return ReactRuntime.createElement('main', { style: styles.root },
    ReactRuntime.createElement('h1', { style: styles.title }, textOf(t, 'title')),
    ReactRuntime.createElement('p', { style: styles.description }, textOf(t, 'description')),
    ReactRuntime.createElement('section', { style: styles.section },
      ReactRuntime.createElement('h2', { style: styles.sectionTitle }, textOf(t, 'current')),
      currentContent,
      installed.phase === 'ready'
        ? ReactRuntime.createElement('div', { style: styles.actions },
          ReactRuntime.createElement(Button, { onClick: () => openPackage(PACKAGE_NAME) }, textOf(t, 'viewInstalled')),
        )
        : null,
    ),
    ReactRuntime.createElement('section', { style: styles.section },
      ReactRuntime.createElement('form', { style: styles.form, onSubmit: check },
        ReactRuntime.createElement('div', { style: styles.field },
          ReactRuntime.createElement('label', { style: styles.fieldLabel, htmlFor: 'dsh-session-network-github-ref' }, textOf(t, 'refLabel')),
          ReactRuntime.createElement('input', {
            id: 'dsh-session-network-github-ref', type: 'text', value: ref, autoComplete: 'off', spellCheck: false,
            placeholder: textOf(t, 'refPlaceholder'), style: styles.input,
            onChange: event => {
              invalidateRequest(request.current)
              setRef(event.target.value)
              if (result !== null) setResult(null)
            },
          }),
        ),
        ReactRuntime.createElement(Button, { primary: true, type: 'submit', disabled: result?.phase === 'checking' || !gitUpdateAvailable(installed) }, textOf(t, 'check')),
      ),
      installed.phase === 'ready' && !gitUpdateAvailable(installed)
        ? ReactRuntime.createElement('div', { style: styles.warning, role: 'status' }, textOf(t, 'notGit'))
        : null,
      resultContent,
      installed.phase === 'error'
        ? ReactRuntime.createElement('div', { style: styles.actions }, ReactRuntime.createElement(Button, { onClick: () => setReload(value => value + 1) }, textOf(t, 'retry')))
        : null,
    ),
  )
}

window.__ModuleLoader__.load({
  id: PACKAGE_NAME,
  factory(require) {
    const React = require('react')
    ReactRuntime = React
    return {
      inject: ['slots', 'locale', 'remote'],
      apply(ctx) {
        ctx.effect(() => {
          return ctx.locale.register(LOCALE_NAMESPACE, { en, zh })
        }, 'dsh-session-network: client locale')
        const t = ctx.locale.bind(LOCALE_NAMESPACE)
        const injected = { githubContext: ctx, t }
        ctx.slots.inject('plugins.tab', () => ctx.slots.register({
          name: 'plugins.tab', id: 'dsh-session-network-github', order: 100,
          label: () => t('title'), locale: LOCALE_NAMESPACE, inject: () => injected,
        }, GithubUpdateTab))
      },
    }
  },
})
