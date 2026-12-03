/**
 * dsh-chat-embed — Host half.
 *
 * The feature itself lives in the Client half (`client.js`): the desktop
 * webview, the lease handshake, the panel UI. This half exists for two
 * reasons, and nothing else:
 *
 *   1. the loader row named by `cordis.patch.yml` needs a Node-side export;
 *   2. the optional shell patch needs a **Host-side** answer, because the
 *      patched archive lives on the Host's disk and only the Host can read
 *      and test it. The panel asks over the exposed channel, so the dialog can
 *      name the exact script to run instead of guessing a path;
 *   3. the same switch has to *start* that script, and only a Node process can.
 *      The Host spawns it and nothing else: every byte written to the shell is
 *      written by `tools/shell-patch/shell-patch.mjs`, never by this module.
 *
 * Keep this module inert beyond that probe. It must not import browser
 * globals, and anything it registers must be cleaned up through `ctx.effect`
 * so uninstalling the bundle leaves the Host process exactly as it was.
 * The waiting patcher is the exception. Quitting disposes this plugin, and
 * killing that process then is the moment it is waiting for.
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-chat-embed'

/**
 * Wait for the web server before apply runs.
 *
 * Without this the loader calls apply while the tree is still assembling, the
 * lookup below reads undefined, and the probe route is silently skipped — which
 * is exactly what happened until 0.6.10.
 */
export const inject = ['webServer']

/** Route the panel fetches for the read-only shell probe. */
const PROBE_PATH = '/dsh-chat-embed/patch-check'

/** Route the panel fetches for the size of this plugin's own chat partitions. */
const CACHE_PATH = '/dsh-chat-embed/cache'

/**
 * Route the panel asks to clear that cache.
 *
 * Same constraint as the patch switch: the carrier is GET-only, so the token
 * from the size route is what keeps a stray GET from deleting anything.
 */
const CACHE_CLEAR_PATH = '/dsh-chat-embed/cache-clear'

/**
 * Route the panel asks to actually run the patch script.
 *
 * A GET, not a POST: the carrier behind these routes answers GET and HEAD only
 * and replies 405 to every other method before the handler runs
 * (`@deepseek-ai/dsh-host-webserver`, `serveResource`). What protects the state
 * change is a token instead — minted once per Host process, handed out only
 * inside the probe body, unguessable, and unreadable from another origin
 * because this server sends no CORS headers.
 */
const PATCH_PATH = '/dsh-chat-embed/patch'

/** Query parameters of the action route. */
const ACTION_PARAM = 'action'
const TOKEN_PARAM = 'token'

/** The one token this Host process accepts. */
const PATCH_TOKEN = randomUUID().replace(/-/g, '')

/**
 * The Task Scheduler entry that carries the swap across DSH's exit.
 *
 * The name lets a second click replace the task definition. It does not stop
 * the patcher already waiting: that process was started detached, and the
 * wrapper that the task runs has already exited. The script's lock is what
 * refuses the second writer.
 */
const PATCH_TASK = 'dsh-chat-embed-patch'

/**
 * How long the switch's patcher waits for the user to quit, in minutes.
 *
 * The click happens inside DSH, and the user keeps working there. The script's
 * own default (10 minutes) is shorter than one conversation: it then deletes
 * the staged archive and the task, and the later quit finds nothing waiting.
 * Twelve hours covers a work day. The waiter only polls a pid; it does not
 * hold app.asar open.
 *
 * The panel copy says "12 hours". Change both together.
 */
const PATCH_WAIT_MINUTES = 720

/**
 * The panel's own workspace identities.
 *
 * The shell names a persistent partition `dsh-sidebar-` plus the first 24 hex
 * characters of sha256(workspace). These seven strings are the only identities
 * this plugin asks for (`client.js` `PROVIDERS`). A size or a delete that
 * walked every directory under `Partitions` would take the shell's own sidebar
 * browser with it — one such directory is already on disk and is not ours.
 */
const CHAT_WORKSPACES = Object.freeze([
  'dsh-chat-embed:chat:v1',
  'dsh-chat-embed:doubao:v1',
  'dsh-chat-embed:chatgpt:v1',
  'dsh-chat-embed:minimax:v1',
  'dsh-chat-embed:kimi:v1',
  'dsh-chat-embed:gemini:v1',
  'dsh-chat-embed:grok:v1',
])

/**
 * Chromium directories that are cache, not a login.
 *
 * Cookies live in `Network`, the session in `IndexedDB` and `Local Storage`.
 * None of those names are here. `File System` and `Session Storage` are site
 * data too, so they stay when the patch is on and go only with a full purge.
 */
const CACHE_DIR_NAMES = Object.freeze([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GrShaderCache',
  'ShaderCache',
  'Shared Dictionary',
])

/** Strings that identify the patch in a rebuilt archive. */
const PATCH_MARK = 'persist:dsh-sidebar-'
const CACHE_MARK = '{ cache: false }'

/** Strings that identify an unpatched archive's patch sites. */
const PATCH_SITE_MARK = 'partition = `dsh-sidebar-browser-'
const CACHE_SITE_MARK = 'this.configureSession(session.fromPartition(partition))'

/**
 * Candidate `resources` directories. `DSH_RESOURCES` wins so a custom install
 * or a non-Windows layout can be pointed at explicitly.
 *
 * @returns {string[]} absolute candidates, most specific first
 */
function resourcesCandidates() {
  const candidates = []
  // Electron hands the running app its own resources directory: the exact
  // answer, and the only one that works for a non-standard install location.
  if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
    candidates.push(process.resourcesPath)
  }
  // A plain Node process started beside the app binary can derive it.
  if (typeof process.execPath === 'string' && process.execPath !== '') {
    candidates.push(join(dirname(process.execPath), 'resources'))
  }
  candidates.push(process.env.DSH_RESOURCES)
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData !== undefined && localAppData !== '') {
      candidates.push(join(localAppData, 'Programs', 'DeepSeek Harness', 'resources'))
    }
    candidates.push('C:\\Program Files\\DeepSeek Harness\\resources')
    candidates.push('C:\\Program Files (x86)\\DeepSeek Harness\\resources')
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/DeepSeek Harness.app/Contents/Resources')
  } else {
    candidates.push('/opt/DeepSeek Harness/resources')
    candidates.push(join(homedir(), 'DeepSeek Harness', 'resources'))
  }
  return candidates.filter((entry) => typeof entry === 'string' && entry !== '')
}

/** @returns {string | undefined} the directory that actually holds app.asar */
function detectResources() {
  for (const candidate of resourcesCandidates()) {
    if (existsReal(join(candidate, 'app.asar'))) return candidate
  }
  return undefined
}

/**
 * Electron's unpatched file system, when this process is running on it.
 *
 * `node:fs` inside Electron treats any `*.asar` path as an archive: the archive
 * file itself reads as ENOENT, `statSync` reports 0 and `existsSync` says false.
 * Every question this half asks about the shell archive has to go through the
 * unpatched binding, or the probe answers "there is no install here" on a
 * machine that has one. A plain Node has no `original-fs` and needs none.
 */
const ORIGINAL_FS = (() => {
  try {
    const original = createRequire(import.meta.url)('original-fs')
    if (original !== undefined && original !== null && typeof original.readFileSync === 'function') return original
  } catch (error) {
    void error
  }
  return undefined
})()

/** @param {string} file @returns {boolean} */
function existsReal(file) {
  try {
    if (ORIGINAL_FS !== undefined && typeof ORIGINAL_FS.existsSync === 'function') {
      return ORIGINAL_FS.existsSync(file) === true
    }
    return existsSync(file)
  } catch (error) {
    void error
    return false
  }
}

/** @param {string} file @returns {boolean} */
function isWritable(file) {
  try {
    if (ORIGINAL_FS !== undefined && typeof ORIGINAL_FS.accessSync === 'function') {
      ORIGINAL_FS.accessSync(file, constants.W_OK)
      return true
    }
    accessSync(file, constants.W_OK)
    return true
  } catch (error) {
    void error
    return false
  }
}

/**
 * Read a file with the real Node implementation.
 *
 * Inside Electron the `node:fs` binding is patched to treat a path ending in
 * `.asar` as a directory, so `readFileSync('<install>/app.asar')` raises ENOENT
 * even though the bytes are all there. `original-fs` is Electron's unpatched
 * copy; outside Electron the ordinary binding is already literal and is used.
 *
 * @param {string} file
 * @returns {Buffer}
 */
function readRealFile(file) {
  if (ORIGINAL_FS !== undefined) return ORIGINAL_FS.readFileSync(file)
  return readFileSync(file)
}

/** @param {string} file @returns {number} the real byte length */
function statRealSize(file) {
  if (ORIGINAL_FS !== undefined && typeof ORIGINAL_FS.statSync === 'function') {
    return ORIGINAL_FS.statSync(file).size
  }
  return statSync(file).size
}

/**
 * Read one entry out of an asar archive.
 *
 * The container is `u32 @0 = 4`, `u32 @4 = headerLen + 8`, `u32 @8 = headerLen + 4`,
 * `u32 @12 = headerLen`, then the JSON header, padding, then the file data.
 *
 * @param {string} file
 * @param {string} entry slash-separated path inside the archive
 * @returns {string | undefined} the entry as UTF-8, or undefined when absent
 */
function readAsarEntry(file, entry) {
  const buffer = readRealFile(file)
  const headerLength = buffer.readUInt32LE(12)
  const header = JSON.parse(buffer.toString('utf8', 16, 16 + headerLength))
  const padding = (4 - (headerLength % 4)) % 4
  const dataStart = 16 + headerLength + padding
  let node = header
  for (const segment of entry.split('/')) {
    if (node === undefined || node.files === undefined) return undefined
    node = node.files[segment]
  }
  if (node === undefined || node.files !== undefined) return undefined
  if (node.unpacked === true) return undefined
  const offset = dataStart + Number(node.offset)
  return buffer.toString('utf8', offset, offset + Number(node.size))
}

/**
 * The command line for one direction of the patch.
 *
 * The launcher is what a user double-clicks: it opens a window that stays open
 * and finds Node by itself. Windows and macOS ship one; every other platform
 * gets the equivalent `node <script>` line, because the script itself is
 * platform-neutral and there is no desktop build to point at.
 *
 * @param {'apply' | 'revert'} action
 * @param {{ launcher?: string, script?: string }} files
 * @param {string} [nodeBinary] path to a Node binary, for the fallback
 * @returns {string | undefined}
 */
function launcherCommand(action, files, nodeBinary) {
  const quote = (value) => (value.includes(' ') ? '"' + value + '"' : value)
  if (typeof files.launcher === 'string' && files.launcher !== '') return quote(files.launcher) + ' ' + action
  if (typeof files.script !== 'string' || files.script === '') return undefined
  const node =
    typeof nodeBinary === 'string' && nodeBinary !== '' ? quote(nodeBinary) : 'node'
  return node + ' ' + quote(files.script) + ' ' + action
}

/**
 * Locate a Node binary for the non-desktop fallback. The desktop app ships its
 * own runtime under `dsh-runtimes`; a plain install just uses PATH.
 *
 * @param {string} [dshHome] the DSH home, defaulting to `$DSH_HOME` or `~/.dsh`
 * @returns {string | undefined}
 */
function nodeCandidates(dshHome) {
  const candidates = []
  if (typeof process.execPath === 'string' && /node(\.exe)?$/i.test(process.execPath)) candidates.push(process.execPath)
  const home =
    dshHome !== undefined && dshHome !== ''
      ? dshHome
      : process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
        ? process.env.DSH_HOME
        : join(homedir(), '.dsh')
  const runtimes = join(home, 'dsh-runtimes')
  try {
    for (const entry of readdirSync(runtimes)) {
      // Both suffixes: the runtime is `node.exe` on Windows and `node`
      // elsewhere. Asking only for the bare name found nothing on Windows, so
      // the task silently fell back to a system-wide Node — or, on a machine
      // without one, to the shell binary through cmd.
      candidates.push(join(runtimes, entry, 'dependencies', 'node', 'bin', 'node.exe'))
      candidates.push(join(runtimes, entry, 'dependencies', 'node', 'bin', 'node'))
    }
  } catch (error) {
    void error
  }
  if (process.platform === 'win32' && process.env.ProgramFiles !== undefined) {
    candidates.push(join(process.env.ProgramFiles, 'nodejs', 'node.exe'))
  } else {
    candidates.push('/usr/local/bin/node', '/usr/bin/node')
  }
  return candidates
}

/**
 * Locate a Node binary for the non-desktop fallback. The desktop app ships its
 * own runtime under `dsh-runtimes`; a plain install just uses PATH.
 *
 * @param {string} [dshHome] the DSH home, defaulting to `$DSH_HOME` or `~/.dsh`
 * @returns {string | undefined}
 */
function findNodeBinary(dshHome) {
  return nodeCandidates(dshHome).find((candidate) => typeof candidate === 'string' && candidate !== '' && existsSync(candidate))
}

/**
 * Locate the patch entry point inside this package, so what the panel offers
 * points at files that actually exist on the user's disk.
 *
 * @returns {{ script?: string, launcher?: string }}
 */
function findPatchFiles() {
  const here = dirname(fileURLToPath(import.meta.url))
  const dir = join(here, 'tools', 'shell-patch')
  const script = join(dir, 'shell-patch.mjs')
  const launcher =
    process.platform === 'win32'
      ? join(dir, 'shell-patch.cmd')
      : process.platform === 'darwin'
        ? join(dir, 'shell-patch.command')
        : undefined
  return {
    script: existsSync(script) ? script : undefined,
    launcher: launcher !== undefined && existsSync(launcher) ? launcher : undefined,
  }
}

/**
 * Inspect the desktop shell and the optional patch. Read-only: no file here is
 * written, so this is safe to call from a diagnostics button.
 *
 * @param {string} [resources]
 * @returns {object} a report the panel formats and copies
 */
function inspectShell(resources) {
  const explicit = typeof resources === 'string' && resources !== ''
  const resolved = explicit ? resources : detectResources()
  if (resolved === undefined) {
    return {
      found: false,
      platform: process.platform,
      node: process.version,
      detail: '没有找到 DSH 安装目录；用 DSH_RESOURCES 或 --resources 指定',
    }
  }
  const asar = join(resolved, 'app.asar')
  if (!existsReal(asar)) {
    return {
      found: false,
      platform: process.platform,
      node: process.version,
      resources: resolved,
      asar,
      detail: '该目录下没有 app.asar；路径不对，或桌面壳安装不完整',
    }
  }
  const staged = join(resolved, 'app.asar.new')
  const backup = join(resolved, 'app.asar.orig')
  const report = {
    found: true,
    platform: process.platform,
    node: process.version,
    resources: resolved,
    asar,
    exists: true,
    // The swap renames the archive inside its own directory and stages a new
    // one beside it, so the directory is what has to be writable.
    writable: isWritable(resolved),
    backup: existsSync(backup),
    // A backup that is itself patched cannot restore anything, and reporting it
    // as "present" is exactly what made a rollback look available when it was
    // not. Say which kind it is.
    backupClean: undefined,
    staged: existsSync(staged),
    patched: undefined,
    patchSite: undefined,
    detail: '',
  }
  try {
    report.asarBytes = statRealSize(asar)
    report.asarHash = createHash('sha256').update(readRealFile(asar)).digest('hex').slice(0, 16)
  } catch (error) {
    report.detail = '读取 app.asar 失败：' + firstLine(error)
    return report
  }
  try {
    const main = readAsarEntry(asar, 'lib/main.js')
    if (main === undefined) {
      report.detail = 'app.asar 中找不到 lib/main.js；壳结构已变化'
      return report
    }
    report.patched = main.includes(PATCH_MARK)
    report.cachePatch = main.includes(CACHE_MARK)
    if (report.backup === true) {
      try {
        const copy = readAsarEntry(backup, 'lib/main.js')
        report.backupClean = copy !== undefined && !copy.includes(PATCH_MARK)
      } catch (error) {
        void error
        report.backupClean = false
      }
    }
    report.patchSite = main.includes(PATCH_SITE_MARK) || main.includes(PATCH_MARK)
    if (report.patched !== true && report.patchSite === false) {
      report.detail = '补丁点不存在：当前桌面壳版本的分区写法与补丁预期不一致，需要更新补丁'
    } else if (report.patched !== true && report.cachePatch !== true) {
      report.detail = '尚未打补丁'
    }
  } catch (error) {
    report.detail = '解析 app.asar 失败：' + firstLine(error)
  }
  // The patch is one script with one command for each direction. The launcher
  // is what the user double-clicks; it finds Node on its own, so the panel never
  // has to talk about runtimes.
  const files = findPatchFiles()
  const node = findNodeBinary()
  report.script = files.script
  report.launcher = files.launcher
  report.nodeBinary = node
  report.applyCommand = launcherCommand('apply', files, node)
  report.revertCommand = launcherCommand('revert', files, node)
  return report
}

/**
 * Directory name the shell uses for one persistent workspace.
 *
 * @param {string} workspace
 * @returns {string}
 */
function partitionDirName(workspace) {
  return 'dsh-sidebar-' + createHash('sha256').update(workspace).digest('hex').slice(0, 24)
}

/** @returns {string | undefined} the Partitions directory, if one can be named */
function partitionsDir() {
  if (typeof process.env.DSH_PARTITIONS === 'string' && process.env.DSH_PARTITIONS !== '') {
    return process.env.DSH_PARTITIONS
  }
  const appData =
    process.platform === 'win32'
      ? process.env.APPDATA
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME !== undefined && process.env.XDG_CONFIG_HOME !== ''
          ? process.env.XDG_CONFIG_HOME
          : join(homedir(), '.config')
  if (appData === undefined || appData === '') return undefined
  const primary = join(appData, '@deepseek-ai', 'dsh-desktop', 'Partitions')
  if (existsSync(primary)) return primary
  const alternate = join(appData, 'DeepSeek Harness', 'Partitions')
  if (existsSync(alternate)) return alternate
  return primary
}

/** @param {string} dir @returns {number} */
function directoryBytes(dir) {
  let total = 0
  const walk = (path) => {
    let entries
    try {
      entries = readdirSync(path, { withFileTypes: true })
    } catch (error) {
      void error
      return
    }
    for (const entry of entries) {
      const next = join(path, entry.name)
      if (entry.isDirectory()) walk(next)
      else {
        try {
          total += statSync(next).size
        } catch (error) {
          void error
        }
      }
    }
  }
  walk(dir)
  return total
}

/**
 * Bytes the clear button would remove, and which kind of clear that is.
 *
 * `keep` (patch on) sums only {@link CACHE_DIR_NAMES} inside the seven known
 * partitions. `purge` (patch off) sums those partitions whole, because they
 * are leftovers the running in-memory session no longer opens. An unknown
 * sibling is never counted.
 *
 * @param {boolean} patched
 * @param {string} [base] partition root; tests pass their own
 * @returns {{ bytes: number, mode: 'keep' | 'purge', dir: string | undefined }}
 */
function measureChatCache(patched, base) {
  const root = base !== undefined ? base : partitionsDir()
  const mode = patched ? 'keep' : 'purge'
  let bytes = 0
  if (root !== undefined && existsSync(root)) {
    for (const workspace of CHAT_WORKSPACES) {
      const dir = join(root, partitionDirName(workspace))
      if (!existsSync(dir)) continue
      if (mode === 'keep') {
        for (const name of CACHE_DIR_NAMES) bytes += directoryBytes(join(dir, name))
      } else bytes += directoryBytes(dir)
    }
  }
  return { bytes, mode, dir: root }
}

/**
 * Whether the installed shell currently has the persist patch.
 *
 * Reads one archive entry, not a content hash of the whole file: the panel
 * asks for this when the settings menu opens.
 *
 * @param {string} [resources]
 * @returns {boolean | undefined}
 */
function readPatchState(resources) {
  const resolved = typeof resources === 'string' && resources !== '' ? resources : detectResources()
  if (resolved === undefined) return undefined
  const asar = join(resolved, 'app.asar')
  if (!existsReal(asar)) return undefined
  try {
    const main = readAsarEntry(asar, 'lib/main.js')
    if (main === undefined) return undefined
    return main.includes(PATCH_MARK)
  } catch (error) {
    void error
    return undefined
  }
}

/**
 * Facts the cache row renders. Read-only.
 *
 * @param {string} [resources]
 * @param {(patched: boolean, base?: string) => { bytes: number, mode: string, dir: string | undefined }} [measure]
 * @returns {object}
 */
function cacheReport(resources, measure = measureChatCache) {
  const resolved = typeof resources === 'string' && resources !== '' ? resources : detectResources()
  const files = findPatchFiles()
  const patched = resolved === undefined ? undefined : readPatchState(resolved)
  if (patched !== true && patched !== false) {
    return {
      ok: false,
      patched,
      mode: 'unknown',
      bytes: 0,
      resources: resolved,
      script: files.script,
      detail: '无法判断补丁状态，没有测量缓存',
    }
  }
  const measured = measure(patched)
  return {
    ok: true,
    patched,
    mode: measured.mode,
    bytes: measured.bytes,
    resources: resolved,
    script: files.script,
    detail: '',
  }
}

/**
 * Ask the script to clear this plugin's partitions. This module does not delete.
 *
 * The script re-reads the archive and chooses keep-or-purge itself, so a stale
 * panel cannot turn a cache clear into a login wipe.
 *
 * @param {object} report
 * @param {typeof spawnSync} [run]
 * @param {(patched: boolean) => { bytes: number, mode: string }} [measure]
 * @returns {object}
 */
function clearChatCache(report, run = spawnSync, measure = measureChatCache) {
  if (report === undefined || report === null || (report.patched !== true && report.patched !== false)) {
    return { ok: false, state: 'failed', detail: '无法判断补丁状态，没有删除任何文件', bytes: 0, mode: 'unknown', freed: 0 }
  }
  if (typeof report.script !== 'string' || report.script === '') {
    return { ok: false, state: 'failed', detail: '找不到补丁脚本（tools/shell-patch）', bytes: 0, mode: 'unknown', freed: 0 }
  }
  if (typeof report.resources !== 'string' || report.resources === '') {
    return { ok: false, state: 'noapp', detail: '没有找到 DSH 安装目录', bytes: 0, mode: 'unknown', freed: 0 }
  }
  const before = measure(report.patched === true)
  const node = findNodeBinary()
  const exec = node ?? process.execPath
  const env = { ...process.env }
  if (node === undefined) env.ELECTRON_RUN_AS_NODE = '1'
  let result
  try {
    result = run(exec, [report.script, 'cache', '--resources', report.resources], {
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
      env,
    })
  } catch (error) {
    return {
      ok: false,
      state: 'failed',
      detail: firstLine(error),
      bytes: before.bytes,
      mode: before.mode,
      freed: 0,
    }
  }
  const after = measure(report.patched === true)
  const output = result !== undefined && result !== null && typeof result.stdout === 'string' ? result.stdout : ''
  const err = result !== undefined && result !== null && typeof result.stderr === 'string' ? result.stderr : ''
  const ok = result !== undefined && result !== null && result.status === 0
  return {
    ok,
    state: ok ? 'cleared' : 'failed',
    mode: before.mode,
    bytes: after.bytes,
    freed: Math.max(0, before.bytes - after.bytes),
    detail: ok ? '' : firstLine((err + '\n' + output).trim() || '清理没有完成'),
  }
}

/** @param {unknown} error @returns {string} */
function firstLine(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.split('\n')[0].slice(0, 200)
}

/** @param {unknown} body @param {number} [status] @returns {Response} */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * What the switch asked for, and whether it can happen without the user falling
 * back to the copyable command.
 *
 * Pure: it reads the probe report and decides. Nothing here writes anything —
 * the script is the only thing in this package that ever does.
 *
 * @param {string} action 'apply' or 'revert'
 * @param {object} report the probe's answer
 * @returns {{ state: string, detail: string, command: string }}
 */
function planPatchAction(action, report) {
  const wantsOn = action === 'apply'
  if (report === undefined || report === null || report.found !== true) {
    return { state: 'noapp', detail: '没有找到 DSH 安装目录；Web 端没有桌面壳可以打补丁', command: '' }
  }
  const command = (wantsOn ? report.applyCommand : report.revertCommand) ?? ''
  if (report.patched !== true && report.patched !== false) {
    return { state: 'failed', detail: report.detail === '' ? '无法判断 app.asar 的当前状态' : report.detail, command }
  }
  if (report.patched === wantsOn) {
    return { state: 'same', detail: wantsOn ? 'app.asar 已经是补丁版' : 'app.asar 已经是原版', command }
  }
  if (report.patchSite === false) {
    return { state: 'unsupported', detail: '当前桌面壳的分区写法与补丁不一致，脚本也需要更新', command }
  }
  if (report.writable !== true) {
    return { state: 'denied', detail: '安装目录不可写，需要管理员权限', command }
  }
  if (typeof report.script !== 'string' || report.script === '') {
    return { state: 'failed', detail: '找不到补丁脚本（tools/shell-patch）', command }
  }
  return { state: 'started', detail: '', command }
}

/**
 * The program to run the script with, and to start DSH again with afterwards.
 *
 * In the desktop app the Host is a child of the shell launched from the shell's
 * own Electron binary in Node mode, so `process.execPath` is
 * `DeepSeek Harness.exe`: the exact runtime the script wants, and the exact
 * program to relaunch. A plain Node Host is nothing to relaunch, so it yields
 * undefined and the script only asks the user to reopen DSH.
 *
 * @returns {string | undefined}
 */
function selfExecutable() {
  const exec = process.execPath
  if (typeof exec !== 'string' || exec === '') return undefined
  return /^node(\.exe)?$/i.test(basename(exec)) ? undefined : exec
}

/**
 * @param {string} action 'apply' or 'revert'
 * @param {object} report the probe's answer
 * @returns {string[]} the script's arguments
 */
function launchArgs(action, report) {
  const args = [report.script, action, '--restart', '--resources', String(report.resources)]
  // The shell itself: the swap needs it closed, and the script starts it again.
  const pid = Number(process.ppid)
  if (Number.isInteger(pid) && pid > 0) args.push('--pid', String(pid))
  const exe = selfExecutable()
  if (exe !== undefined) args.push('--exe', exe)
  // Passed explicitly: omitting it selects the script's 10-minute default,
  // which gives up while the user is still in this conversation.
  args.push('--wait-minutes', String(PATCH_WAIT_MINUTES))
  return args
}

/**
 * Quote one argument for a Windows command line.
 *
 * @param {string} value
 * @returns {string}
 */
function winQuote(value) {
  return /[\s"]/.test(value) ? '"' + value.replace(/"/g, '\\"') + '"' : value
}

/**
 * Build the PowerShell that registers and starts the patch task.
 *
 * A plain child process cannot do this job on Windows. The desktop shell puts
 * itself and everything it spawns into a job object carrying
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, and without breakaway, so `detached`
 * buys nothing: the patcher is destroyed at the very moment it is waiting for,
 * leaving `app.asar.new` staged and `app.asar` untouched. Measured twice — once
 * through `spawn`, once through WMI, which came back with a console-close
 * interrupt in its log.
 *
 * A task started by Task Scheduler is created by `svchost` instead: outside the
 * job, but still in the interactive session, so the window the script reopens
 * lands on the user's desktop rather than nowhere.
 *
 * @param {string} taskName
 * @param {string} execute the program the task runs
 * @param {string} argument its command line
 * @returns {string} one PowerShell script
 */
function patchTaskCommand(taskName, execute, argument) {
  const quote = (value) => "'" + String(value).replace(/'/g, "''") + "'"
  return [
    "$ErrorActionPreference = 'Stop'",
    `$action = New-ScheduledTaskAction -Execute ${quote(execute)} -Argument ${quote(argument)}`,
    // The trigger is a formality: Task Scheduler will not register a task
    // without one, but this task is started explicitly and must never fire on
    // its own. A near-future trigger would — a patcher that failed fast and did
    // not get to delete its task would be re-run a minute later, and two
    // patchers racing over one archive is how an install gets corrupted.
    '$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddDays(30)',
    // Belt and braces for the same reason: never run a second copy while one is
    // still waiting for DSH to close.
    // The registered action is a wrapper that exits in a second; the patcher is
    // a Start-Process child and is not covered by this limit (measured: the
    // task was Ready while that child was still running). If a build fails to
    // break the child away, the limit becomes the wait's ceiling, so it has to
    // outlast PATCH_WAIT_MINUTES.
    '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes ' +
      String(PATCH_WAIT_MINUTES + 60) +
      ')',
    `Register-ScheduledTask -TaskName ${quote(taskName)} -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${quote(taskName)}`,
  ].join('; ')
}

/**
 * Wrap a command so the process the task runs gets a console of its own.
 *
 * A task started from the panel inherits the console DSH is running under, and
 * that console dies with DSH. Windows then delivers CTRL_CLOSE to everything
 * attached to it, so the patcher is killed at the exact moment it is waiting
 * for — measured as Last Result 0xC000013A (STATUS_CONTROL_C_EXIT), with the
 * staged archive left behind and app.asar untouched.
 *
 * `Start-Process` (without `-NoNewWindow`) gives the child a fresh console, and
 * the PowerShell wrapper itself exits within a second, so nothing that matters
 * is attached to DSH's console any more. `-EncodedCommand` keeps the nested
 * quoting out of this: the payload is base64 of UTF-16LE, so no layer has to
 * re-escape the arguments.
 *
 * @param {string} execute
 * @param {string} argument
 * @returns {{ execute: string, argument: string }}
 */
function detachedPayload(execute, argument) {
  const quote = (value) => "'" + String(value).replace(/'/g, "''") + "'"
  const script =
    `Start-Process -FilePath ${quote(execute)} -ArgumentList ${quote(argument)} -WindowStyle Hidden | Out-Null`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return {
    execute: 'powershell.exe',
    argument: '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + encoded,
  }
}

/**
 * The command the task runs, and the runtime that runs it.
 *
 * The DSH runtime ships a real Node, which is preferable to the shell binary in
 * Node mode: no `ELECTRON_RUN_AS_NODE` to smuggle through a task definition, and
 * its `fs` reads `app.asar` literally, which is all the script needs.
 *
 * Either way the payload is wrapped, because the console it would otherwise
 * inherit is the one that closes when DSH quits.
 *
 * @param {string} action
 * @param {object} report
 * @returns {{ execute: string, argument: string } | undefined}
 */
function patchTaskTarget(action, report) {
  const args = [...launchArgs(action, report), '--task', PATCH_TASK]
  const node = findNodeBinary()
  if (node !== undefined) return detachedPayload(node, args.map(winQuote).join(' '))
  // No Node anywhere: the shell binary in Node mode, which needs the variable
  // set for it — cmd is the only place to put it in a task definition.
  const exe = selfExecutable()
  if (exe === undefined) return undefined
  return detachedPayload('cmd.exe', '/c set "ELECTRON_RUN_AS_NODE=1" && ' + [exe, ...args].map(winQuote).join(' '))
}

/**
 * Hand the patch to Task Scheduler.
 *
 * @param {string} action
 * @param {object} report
 * @param {typeof spawnSync} run
 * @returns {{ kill: () => void } | undefined} undefined when the task would not register
 */
function startPatchTask(action, report, run) {
  const target = patchTaskTarget(action, report)
  if (target === undefined) return undefined
  const command = patchTaskCommand(PATCH_TASK, target.execute, target.argument)
  const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 30000,
  })
  if (result.status !== 0) return undefined
  return {
    kill() {
      run('schtasks.exe', ['/end', '/tn', PATCH_TASK], { stdio: 'ignore', windowsHide: true, timeout: 15000 })
      run('schtasks.exe', ['/delete', '/tn', PATCH_TASK, '/f'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 15000,
      })
    },
  }
}

/**
 * Start the patch script so that it outlives this process.
 *
 * It has to: the swap waits for DSH to exit, and that exit takes this Host with
 * it. On Windows that means Task Scheduler (see {@link patchTaskCommand}),
 * because the shell's job object kills every process it spawned. On macOS and
 * Linux a `detached` child is a new session, so the parent exiting does not
 * take it along — as long as the route disposer does not kill it. That
 * disposer runs on quit, which is the moment the child is waiting for.
 *
 * @param {string} action 'apply' or 'revert'
 * @param {object} report the probe's answer
 * @param {typeof spawn} spawnProcess
 * @param {typeof spawnSync} [run] the seam the task path uses
 * @param {string} [platform] the seam the tests use to reach both paths
 * @returns {import('node:child_process').ChildProcess | { kill: () => void } | undefined}
 */
function spawnPatcher(action, report, spawnProcess, run = spawnSync, platform = process.platform) {
  if (platform === 'win32') {
    const task = startPatchTask(action, report, run)
    if (task !== undefined) return task
    // Fall through: a shell without Task Scheduler still deserves the attempt,
    // even though the patcher will not survive the quit on this platform.
  }
  const child = spawnProcess(selfExecutable() ?? process.execPath, launchArgs(action, report), {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  if (child !== null && child !== undefined && typeof child.unref === 'function') child.unref()
  return child
}

/**
 * Serve the probe and the switch action over the Web GUI's HTTP carrier, so the
 * panel can use plain relative `fetch` — no Remote RPC endpoint, no shell
 * bridge, and the same code path in the desktop app and the Web GUI.
 *
 * The probe is read-only and reports where the shell is and what the archive
 * contains. The action route starts the patch script, which waits for DSH to
 * exit and then does the swap and the relaunch; this half never writes a byte.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ inspect?: () => object, spawn?: typeof spawn, run?: typeof spawnSync, measure?: typeof measureChatCache, cache?: () => object }} [deps] test seams
 * @returns {(() => void) | undefined} a disposer, or undefined without a webserver
 */
function installHttpRoutes(ctx, deps = {}) {
  const server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  if (server === undefined || server === null || typeof server.register !== 'function') return undefined
  const read = typeof deps.inspect === 'function' ? deps.inspect : inspectShell
  const spawnProcess = typeof deps.spawn === 'function' ? deps.spawn : spawn
  const run = typeof deps.run === 'function' ? deps.run : spawnSync
  const platform = typeof deps.platform === 'string' ? deps.platform : process.platform
  const measure = typeof deps.measure === 'function' ? deps.measure : measureChatCache
  const describeCache = typeof deps.cache === 'function' ? deps.cache : () => cacheReport(undefined, measure)
  /** The patcher this panel started, so a second click replaces it. */
  let waiting
  /** A clear already in flight; a second click must not start another delete. */
  let clearing = false

  const stopWaiting = () => {
    if (waiting === undefined) return
    try {
      waiting.kill()
    } catch (error) {
      void error
    }
    waiting = undefined
  }

  const probe = {
    kind: 'exact',
    path: PROBE_PATH,
    resource(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
      }
      let body
      try {
        body = JSON.stringify({ ...read(), token: PATCH_TOKEN })
      } catch (error) {
        body = JSON.stringify({ found: false, detail: firstLine(error), token: PATCH_TOKEN })
      }
      return new Response(request.method === 'HEAD' ? null : body, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    },
  }

  const action = {
    kind: 'exact',
    path: PATCH_PATH,
    resource(request) {
      // GET only: a HEAD here would perform the action without returning a body.
      if (request.method !== 'GET') {
        return new Response('method not allowed', { status: 405, headers: { allow: 'GET' } })
      }
      let url
      try {
        url = new URL(request.url)
      } catch (error) {
        return jsonResponse({ ok: false, state: 'bad-request', detail: firstLine(error) }, 400)
      }
      if (url.searchParams.get(TOKEN_PARAM) !== PATCH_TOKEN) {
        return jsonResponse({ ok: false, state: 'forbidden', detail: '缺少或不匹配的 token' }, 403)
      }
      const which = url.searchParams.get(ACTION_PARAM)
      if (which !== 'apply' && which !== 'revert') {
        return jsonResponse({ ok: false, state: 'bad-request', detail: 'action 只能是 apply 或 revert' }, 400)
      }
      let report
      try {
        report = read()
      } catch (error) {
        return jsonResponse({ ok: false, state: 'failed', detail: firstLine(error), command: '' })
      }
      const plan = planPatchAction(which, report)
      if (plan.state !== 'started') {
        return jsonResponse({ ok: false, state: plan.state, detail: plan.detail, command: plan.command })
      }
      stopWaiting()
      try {
        waiting = spawnPatcher(which, report, spawnProcess, run, platform)
      } catch (error) {
        return jsonResponse({ ok: false, state: 'failed', detail: firstLine(error), command: plan.command })
      }
      return jsonResponse({ ok: true, state: 'started', action: which, command: launchArgs(which, report).join(' ') })
    },
  }

  const cache = {
    kind: 'exact',
    path: CACHE_PATH,
    resource(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
      }
      let body
      try {
        body = JSON.stringify({ ...describeCache(), token: PATCH_TOKEN })
      } catch (error) {
        body = JSON.stringify({ ok: false, mode: 'unknown', bytes: 0, detail: firstLine(error), token: PATCH_TOKEN })
      }
      return new Response(request.method === 'HEAD' ? null : body, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    },
  }

  const cacheClear = {
    kind: 'exact',
    path: CACHE_CLEAR_PATH,
    resource(request) {
      if (request.method !== 'GET') {
        return new Response('method not allowed', { status: 405, headers: { allow: 'GET' } })
      }
      let url
      try {
        url = new URL(request.url)
      } catch (error) {
        return jsonResponse({ ok: false, state: 'bad-request', detail: firstLine(error) }, 400)
      }
      if (url.searchParams.get(TOKEN_PARAM) !== PATCH_TOKEN) {
        return jsonResponse({ ok: false, state: 'forbidden', detail: '缺少或不匹配的 token' }, 403)
      }
      if (clearing) return jsonResponse({ ok: false, state: 'busy', detail: '正在清理', bytes: 0, mode: 'unknown', freed: 0 })
      clearing = true
      try {
        const described = describeCache()
        return jsonResponse(clearChatCache(described, run, measure))
      } catch (error) {
        return jsonResponse({ ok: false, state: 'failed', detail: firstLine(error), bytes: 0, mode: 'unknown', freed: 0 })
      } finally {
        clearing = false
      }
    },
  }

  const disposers = []
  try {
    for (const route of [probe, action, cache, cacheClear]) {
      const dispose = server.register(route)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  } catch (error) {
    // Another composition already claimed a path, or the carrier rejected the
    // shape. Both routes are optional: the panel still reports local state and
    // still offers the copyable command.
    for (const dispose of disposers) {
      try {
        dispose()
      } catch (ignored) {
        void ignored
      }
    }
    void error
    return undefined
  }
  return () => {
    // Leave the patcher running. Quitting DSH disposes plugins first, and on
    // macOS and Linux `waiting` is the live child whose job is to survive that
    // quit and swap app.asar afterwards. Killing it here left the archive
    // staged and the switch off after every restart. A new switch click still
    // replaces the previous waiter through stopWaiting() above. On Windows the
    // patcher is a scheduled task; kill() only ends that task and cannot reach
    // the already-detached process, so skipping it changes nothing there.
    for (const dispose of disposers) {
      try {
        dispose()
      } catch (error) {
        void error
      }
    }
  }
}

/**
 * Register the Host-side probe and the action route behind the panel switch.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  if (ctx === undefined || ctx === null || typeof ctx.effect !== 'function') return
  ctx.effect(() => installHttpRoutes(ctx), 'dsh-chat-embed: shell patch routes')
}

/** Exposed for tests and for the patch checker to reuse without a Context. */
export const internals = {
  inspectShell,
  detectResources,
  readAsarEntry,
  readRealFile,
  resourcesCandidates,
  launcherCommand,
  findNodeBinary,
  nodeCandidates,
  findPatchFiles,
  installHttpRoutes,
  planPatchAction,
  launchArgs,
  selfExecutable,
  spawnPatcher,
  patchTaskCommand,
  patchTaskTarget,
  detachedPayload,
  startPatchTask,
  PATCH_TASK,
  PATCH_WAIT_MINUTES,
  CHAT_WORKSPACES,
  CACHE_DIR_NAMES,
  partitionDirName,
  measureChatCache,
  cacheReport,
  clearChatCache,
  PROBE_PATH,
  CACHE_PATH,
  CACHE_CLEAR_PATH,
  PATCH_PATH,
  PATCH_TOKEN,
}
