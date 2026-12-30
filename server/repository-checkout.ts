import { execFile } from 'node:child_process'
import { lstat, mkdir, realpath, rename } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { StoreError } from './db.ts'
import type { ResearchStore } from './db.ts'
import { fullCommit } from '../shared/source-review.ts'
import { agentClones, cloneCommands, cloneFolderNames, largeRepositoryFiles, minimumHistory, publicRepository, repositoryKey } from '../shared/source-acquisition.ts'

const execute = promisify(execFile)
export { publicRepository }

async function git(cwd: string, args: string[], signal: AbortSignal, network = false, maxBuffer = 8192) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|temp|tmp|home|userprofile|appdata|localappdata)$/i.test(key)))
  const { stdout } = await execute('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'core.longpaths=true', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'credential.helper=', '-c', 'submodule.recurse=false',
    '-c', 'protocol.allow=never', '-c', `protocol.https.allow=${network ? 'always' : 'never'}`, '-C', cwd, ...args], {
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_LFS_SKIP_SMUDGE: '1' },
    // Local checks on a very large checkout can take tens of seconds; only the network clone is held to two minutes.
    signal, windowsHide: true, timeout: network ? 120_000 : 60_000, maxBuffer,
  })
  return stdout.trim()
}

export async function ownedDirectory(workspace: string, ...parts: string[]) {
  if (!isAbsolute(workspace) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(workspace))) throw new StoreError(409, 'Choose an existing local agent workspace folder in Scope.')
  const root = await realpath(workspace).catch(() => '')
  if (!root || !(await lstat(root)).isDirectory()) throw new StoreError(409, 'The agent workspace folder is unavailable.')
  let current = root
  for (const part of parts) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..') throw new StoreError(409, 'Invalid managed workspace directory.')
    current = join(current, part)
    await mkdir(current, { recursive: false }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
    const info = await lstat(current)
    const resolved = await realpath(current)
    const offset = relative(root, resolved)
    if (info.isSymbolicLink() || !info.isDirectory() || isAbsolute(offset) || offset === '..' || offset.startsWith(`..${sep}`)) {
      throw new StoreError(409, 'A managed workspace directory points elsewhere. Choose another workspace.')
    }
  }
  return current
}

export function createRepositoryCheckouts(store: ResearchStore) {
  const active = new Map<string, Promise<ReturnType<ResearchStore['readPanel']>>>()
  const lifetime = new AbortController()
  async function prepare(panelId: string) {
    const panel = store.readPanel(panelId)
    const scope = store.readSourceScope(panelId, panel.scopeVersion)
    // A web application test has no repository to clone.
    if (panel.type === 'web' || scope.repositoryMode !== 'known') return panel
    if(scope.workspacePath && !(await lstat(scope.workspacePath).catch(()=>null))?.isDirectory()){
      throw new StoreError(409,`The saved workspace folder is missing: ${scope.workspacePath}. Open Scope and choose its current location or a new workspace. No agent was started.`)
    }
    if (!panel.checkout && agentClones(scope)) {
      // The agent fetches this source. Kraflr only reserves the folder, and picks up a clone already in it from an earlier scope.
      await ownedDirectory(scope.workspacePath, ...cloneFolderNames(panel, scope.repository))
      if (await lstat(join(scope.sourceFolder, '.git')).then(() => true, () => false)) {
        try { return (await register(panelId)).panel } catch { /* The agent is told what is wrong when it registers. */ }
      }
      return panel
    }
    if (panel.checkout) {
      if(!(await lstat(panel.checkout.path).catch(()=>null))?.isDirectory())throw new StoreError(409,`The pinned source clone is missing: ${panel.checkout.path}. Restore that clone, or update the workspace in Scope to prepare a fresh copy. No agent was started.`)
      const pinned = await git(panel.checkout.path, ['rev-parse', '--verify', '--end-of-options', `${panel.checkout.commit}^{commit}`], lifetime.signal)
      if (pinned !== panel.checkout.commit) throw new StoreError(409, 'The pinned checkout is unavailable. Restore it or save a new scope.')
      const head = await git(panel.checkout.path, ['rev-parse', 'HEAD'], lifetime.signal)
      if (head !== pinned || await git(panel.checkout.path, ['status', '--porcelain', '--untracked-files=normal'], lifetime.signal, false, 1 << 26)) {
        throw new StoreError(409, 'The prepared checkout changed after it was pinned. Restore a clean checkout or save a new scope before researching it.')
      }
      return panel
    }
    const revision = fullCommit.test(scope.revision) ? scope.revision : 'HEAD'
    let path: string
    if (isAbsolute(scope.repository)) {
      path = await realpath(scope.repository).catch(() => '')
      if (!path || (await git(path, ['rev-parse', '--show-prefix'], lifetime.signal))) throw new StoreError(409, 'Choose the root of an existing local Git clone.')
      if (await git(path, ['status', '--porcelain', '--untracked-files=normal'], lifetime.signal)) throw new StoreError(409, 'The selected clone has uncommitted files. Use a clean clone so the recorded source matches what agents inspect.')
    } else {
      const remote = publicRepository(scope.repository)
      if (!remote) throw new StoreError(409, 'Automatic checkout supports public HTTPS repositories on GitHub, GitLab, Codeberg and Bitbucket. For another host, select its existing local clone.')
      const parent = await ownedDirectory(scope.workspacePath, '.kraflr', panelId)
      const destination = join(parent, `source-${scope.version}`)
      const staging = join(parent, `checkout-${randomUUID()}`)
      if (await lstat(destination).then(() => true, () => false)) throw new StoreError(409, 'A source directory already exists without a saved binding. Choose a new workspace or save a new scope.')
      await git(parent, ['clone', '--quiet', '--depth', '1', '--no-recurse-submodules', '--', remote, staging], lifetime.signal, true)
      if (revision !== 'HEAD') {
        await git(staging, ['fetch', '--quiet', '--depth', '1', 'origin', revision], lifetime.signal, true)
        await git(staging, ['checkout', '--quiet', '--detach', revision], lifetime.signal)
      }
      const actual = await realpath(staging)
      if (relative(parent, actual).startsWith('..') || (await lstat(staging)).isSymbolicLink()) throw new StoreError(409, 'The managed clone directory could not be verified.')
      store.readSourceScope(panelId, scope.version)
      await rename(staging, destination)
      path = destination
    }
    const commit = await git(path, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`], lifetime.signal)
    if (!fullCommit.test(commit)) throw new StoreError(409, 'Git did not return a full source revision.')
    if (await git(path, ['rev-parse', 'HEAD'], lifetime.signal) !== commit) {
      throw new StoreError(409, 'The local clone’s checked-out commit differs from the saved revision. Select a clean clone checked out at that revision, or save a new scope to use its current source.')
    }
    return store.saveCheckout({ panelId, scopeVersion: scope.version, repository: scope.repository, path, commit, preparedAt: new Date().toISOString() })
  }
  const bulk = (cwd: string, args: string[]) => git(cwd, args, lifetime.signal, false, 1 << 28)
  /** Checks the clone an agent made and pins it, so evidence, reports and later sessions refer to one exact commit. */
  async function register(panelId: string) {
    const panel = store.readPanel(panelId)
    const scope = store.readSourceScope(panelId, panel.scopeVersion)
    if (!agentClones(scope)) throw new StoreError(409, 'Kraflr already has the source for this panel; there is nothing to register.')
    const folder = scope.sourceFolder, commands = cloneCommands(scope.repository, folder, scope.revision)
    await ownedDirectory(scope.workspacePath, ...cloneFolderNames(panel, scope.repository))
    if (!await lstat(join(folder, '.git')).then(() => true, () => false)) {
      throw new StoreError(409, `There is no clone in ${folder} yet. Run:\n${commands.join('\n')}`)
    }
    const fail = (message: string) => { throw new StoreError(409, message) }
    let origin = '', commit = ''
    try {
      origin = await git(folder, ['config', '--get', 'remote.origin.url'], lifetime.signal)
      commit = await git(folder, ['rev-parse', '--verify', 'HEAD^{commit}'], lifetime.signal)
    } catch { fail(`${folder} is not a complete Git clone. Remove its contents and clone again.`) }
    if (repositoryKey(origin) !== repositoryKey(scope.repository)) fail(`The clone in ${folder} comes from ${origin}, not from the repository in scope, ${scope.repository}.`)
    if (scope.revision && scope.revision !== 'HEAD') {
      const wanted = await git(folder, ['rev-parse', '--verify', '--end-of-options', `${scope.revision}^{commit}`], lifetime.signal).catch(() => '')
      if (wanted !== commit) fail(`The scope asks for revision ${scope.revision}, but the clone is at ${commit.slice(0, 12)}. Check out that revision (\n${commands.slice(0, -2).join('\n')}\n), then register again.`)
    }
    if (panel.checkout && panel.checkout.commit !== commit) fail(`This scope is pinned to ${panel.checkout.commit}. Run git checkout --detach ${panel.checkout.commit} in the clone, then register again.`)
    if (await bulk(folder, ['status', '--porcelain', '--untracked-files=normal'])) fail('The clone has changed or untracked files. Restore it to a clean checkout; write notes and harnesses in your session folder.')
    const entries = (await bulk(folder, ['ls-files', '-t'])).split('\n').filter(Boolean)
    const files = entries.length, checkedOut = entries.filter((line) => !line.startsWith('S ')).length
    if (files > largeRepositoryFiles && checkedOut === files) {
      fail(`This repository has ${files} files and all of them are checked out. Keep only what you are reviewing: git -C "${folder}" sparse-checkout set <folder> [<folder>…], then register again. Nothing needs downloading again.`)
    }
    const saved = store.saveCheckout({ panelId, scopeVersion: scope.version, repository: scope.repository, path: folder, commit, preparedAt: new Date().toISOString() })
    const shallow = await git(folder, ['rev-parse', '--is-shallow-repository'], lifetime.signal) === 'true'
    return { panel: saved, path: folder, commit, files, checkedOut, shallow }
  }
  /** A history review is only accepted when the history was really fetched and the commits it cites are real. */
  async function verifyHistory(panelId: string, commits: string[]) {
    const panel = store.readPanel(panelId)
    const scope = store.readSourceScope(panelId, panel.scopeVersion)
    const path = scope.checkoutPath ?? (isAbsolute(scope.repository) ? scope.repository : '')
    if (!path) throw new StoreError(409, 'Register the source clone first: kraflr agent source register.')
    const depth = Number(await git(path, ['rev-list', '--count', 'HEAD'], lifetime.signal))
    const shallow = await git(path, ['rev-parse', '--is-shallow-repository'], lifetime.signal) === 'true'
    if (shallow && depth < minimumHistory) {
      throw new StoreError(409, `Only ${depth} commit${depth === 1 ? '' : 's'} of history ${depth === 1 ? 'is' : 'are'} fetched. Run git -C "${path}" fetch --deepen=500, review the security fixes, then record the history review.`)
    }
    const resolved: string[] = []
    for (const commit of commits) {
      const full = /^[a-f0-9]{7,64}$/i.test(commit)
        ? await git(path, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}^{commit}`], lifetime.signal).catch(() => '') : ''
      if (!full) throw new StoreError(400, `${commit} is not a commit in this clone. Cite the hashes you read with git show.`)
      resolved.push(full)
    }
    return { commits: resolved, depth }
  }
  return {
    register: (panelId: string) => register(panelId).then(({ panel: _panel, ...summary }) => summary),
    verifyHistory,
    prepare(panelId: string) {
      const key = `${panelId}:${store.readPanel(panelId).scopeVersion}`
      let job = active.get(key)
      if (!job) {
        job = prepare(panelId).catch((error) => {
          if (error instanceof StoreError) throw error
          if((error as NodeJS.ErrnoException).code==='ENOENT')throw new StoreError(503,'Git could not be started. Check that Git is installed and available to Kraflr, then retry. No agent was started.')
          throw new StoreError(422, 'The source checkout could not be prepared. Check the repository, Git installation, network and workspace folder; no research was started.')
        }).finally(() => active.delete(key))
        active.set(key, job)
      }
      return job
    },
    async close() { lifetime.abort(); await Promise.allSettled(active.values()) },
  }
}
