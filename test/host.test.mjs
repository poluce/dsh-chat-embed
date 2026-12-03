/**
 * Contract tests for the Host half: the shell probe behind "check the patch
 * setup" and the optional HTTP route the panel reads.
 *
 * The probe is the only place the plugin looks at the desktop shell's disk, so
 * every branch that decides "patched / not patched / unknown" is pinned here.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { afterEach } from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply, internals } from '../index.js'

/** Scratch directories created by a test, removed afterwards. */
const scratch = []

afterEach(() => {
  while (scratch.length > 0) {
    const dir = scratch.pop()
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      void error
    }
  }
})

/**
 * Build a minimal asar archive that holds exactly the entries given.
 *
 * The container format is the one the probe reads: `u32 @0 = 4`,
 * `u32 @4 = headerLen + 8`, `u32 @8 = headerLen + 4`, `u32 @12 = headerLen`,
 * the JSON header, padding to a 4-byte boundary, then the concatenated data.
 *
 * @param {Record<string, string>} entries path → UTF-8 content
 * @returns {Buffer}
 */
function buildAsar(entries) {
  const header = { files: {} }
  const chunks = []
  let cursor = 0
  for (const [path, content] of Object.entries(entries)) {
    const buffer = Buffer.from(content, 'utf8')
    const segments = path.split('/')
    let node = header
    for (const segment of segments.slice(0, -1)) {
      node.files[segment] ??= { files: {} }
      node = node.files[segment]
    }
    node.files[segments.at(-1)] = {
      size: buffer.length,
      offset: String(cursor),
      integrity: {
        algorithm: 'SHA256',
        hash: createHash('sha256').update(buffer).digest('hex'),
        blockSize: 4194304,
        blocks: [createHash('sha256').update(buffer).digest('hex')],
      },
    }
    chunks.push(buffer)
    cursor += buffer.length
  }
  const headerBuffer = Buffer.from(JSON.stringify(header), 'utf8')
  const padding = (4 - (headerBuffer.length % 4)) % 4
  const prefix = Buffer.alloc(16)
  prefix.writeUInt32LE(4, 0)
  // Same framing Electron writes: the padding counts towards both sizes.
  prefix.writeUInt32LE(headerBuffer.length + padding + 8, 4)
  prefix.writeUInt32LE(headerBuffer.length + padding + 4, 8)
  prefix.writeUInt32LE(headerBuffer.length, 12)
  return Buffer.concat([prefix, headerBuffer, Buffer.alloc(padding), ...chunks])
}

/** @param {Record<string, string>} entries @returns {string} the resources directory */
function fakeInstall(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'dshce-probe-'))
  scratch.push(dir)
  writeFileSync(join(dir, 'app.asar'), buildAsar(entries))
  return dir
}

const PATCHED_MAIN = [
  'let partition = this.partitions.get(workspace);',
  'if (partition === void 0) {',
  '  partition = `persist:dsh-sidebar-${createHash("sha256").update(workspace).digest("hex").slice(0, 24)}`;',
  '  this.configureSession(session.fromPartition(partition, { cache: false }));',
  '}',
].join('\n')

const UNPATCHED_MAIN = [
  'let partition = this.partitions.get(workspace);',
  'if (partition === void 0) {',
  '  partition = `dsh-sidebar-browser-${randomUUID()}`;',
  '  this.configureSession(session.fromPartition(partition));',
  '}',
].join('\n')

test('the probe reports a patched archive and its install location', () => {
  const resources = fakeInstall({ 'lib/main.js': PATCHED_MAIN })
  const report = internals.inspectShell(resources)

  assert.equal(report.found, true)
  assert.equal(report.resources, resources)
  assert.equal(report.exists, true)
  assert.equal(report.patched, true, 'the persist: mark is found')
  assert.equal(report.cachePatch, true, 'the cache: false mark is found')
  assert.equal(report.patchSite, true)
  assert.equal(report.backup, false, 'no backup was written')
  assert.equal(report.staged, false, 'no staged archive'
  )
  assert.ok(typeof report.asarHash === 'string' && report.asarHash.length === 16, 'a short content hash is reported')
})

test('the probe reports an unpatched archive as a patch site it can still edit', () => {
  const resources = fakeInstall({ 'lib/main.js': UNPATCHED_MAIN })
  const report = internals.inspectShell(resources)

  assert.equal(report.patched, false)
  assert.equal(report.patchSite, true, 'the original partition line is present')
  assert.match(report.detail, /尚未打补丁/)
})

test('the probe calls out a shell whose patch site is gone', () => {
  const resources = fakeInstall({
    'lib/main.js': 'let partition = makeSomethingElse(workspace);',
  })
  const report = internals.inspectShell(resources)

  assert.equal(report.patched, false)
  assert.equal(report.patchSite, false, 'the shape the patch needs is missing')
  assert.match(report.detail, /补丁点不存在/)
})

test('the probe names the script and a command for each direction', () => {
  const resources = fakeInstall({ 'lib/main.js': PATCHED_MAIN })
  const report = internals.inspectShell(resources)

  assert.ok(typeof report.script === 'string' && report.script.endsWith('shell-patch.mjs'), 'the script is located')
  assert.ok(report.applyCommand.includes('apply'), 'the on direction is one command')
  assert.ok(report.revertCommand.includes('revert'), 'the off direction is one command')
  // Windows and macOS get a double-clickable launcher; every other platform
  // points at the script itself, because the desktop build is the only thing
  // that ships one.
  if (process.platform === 'win32' || process.platform === 'darwin') {
    assert.ok(typeof report.launcher === 'string' && report.launcher !== '', 'the launcher ships with the package')
    assert.match(report.launcher, /shell-patch\.(cmd|command)$/, 'the platform launcher is picked')
    assert.ok(report.applyCommand.startsWith('"') || !report.applyCommand.split(' ')[0].includes(' '), 'a spaced path is quoted')
  } else {
    assert.equal(report.launcher, undefined, 'no desktop launcher on this platform')
    assert.match(report.applyCommand, /shell-patch\.mjs apply$/, 'the script is called directly instead')
  }
})

test('a command quotes a path that contains spaces', () => {
  assert.equal(
    internals.launcherCommand('apply', { launcher: 'C:\\Program Files\\shell-patch.cmd' }, undefined),
    '"C:\\Program Files\\shell-patch.cmd" apply',
  )
  assert.equal(
    internals.launcherCommand('revert', { launcher: 'C:\\pkg\\shell-patch.cmd' }, undefined),
    'C:\\pkg\\shell-patch.cmd revert',
  )
})

test('without a launcher the command falls back to node and the script', () => {
  const files = { script: '/opt/dsh/shell-patch.mjs' }
  assert.equal(internals.launcherCommand('apply', files, '/usr/bin/node'), '/usr/bin/node /opt/dsh/shell-patch.mjs apply')
  assert.equal(
    internals.launcherCommand('revert', { script: '/my pkg/shell-patch.mjs' }, '/usr/bin/node'),
    '/usr/bin/node "/my pkg/shell-patch.mjs" revert',
    'a spaced script path is quoted',
  )
  assert.equal(internals.launcherCommand('apply', {}, undefined), undefined, 'nothing to run, no command')
})

test('a launcher wins over the node fallback when both exist', () => {
  const files = { launcher: 'C:\\pkg\\shell-patch.cmd', script: 'C:\\pkg\\shell-patch.mjs' }
  assert.equal(internals.launcherCommand('apply', files, 'C:\\nodejs\\node.exe'), 'C:\\pkg\\shell-patch.cmd apply')
})

test('a backup that is itself patched is reported as such', () => {
  const resources = fakeInstall({ 'lib/main.js': UNPATCHED_MAIN })
  // A patched copy sitting at app.asar.orig is what a careless re-patch leaves
  // behind, and restoring from it silently does nothing.
  writeFileSync(join(resources, 'app.asar.orig'), buildAsar({ 'lib/main.js': PATCHED_MAIN }))

  const report = internals.inspectShell(resources)
  assert.equal(report.backup, true, 'the file exists')
  assert.equal(report.backupClean, false, 'but it is not a restore point')
})

test('a pristine backup is reported as clean', () => {
  const resources = fakeInstall({ 'lib/main.js': PATCHED_MAIN })
  writeFileSync(join(resources, 'app.asar.orig'), buildAsar({ 'lib/main.js': UNPATCHED_MAIN }))

  const report = internals.inspectShell(resources)
  assert.equal(report.backupClean, true)
})

test('the probe names a missing install instead of failing', () => {
  const report = internals.inspectShell(join(tmpdir(), 'dshce-does-not-exist'))
  assert.equal(report.found, false)
  assert.ok(typeof report.detail === 'string' && report.detail.length > 0)
})

// ---------------------------------------------------------------------------
// The two routes: a read-only probe, and the action the switch asks for
// ---------------------------------------------------------------------------

/** A Context whose webServer records what the plugin registers. @returns {{ mounted: any[], ctx: any }} */
function routeContext() {
  const mounted = []
  return {
    mounted,
    ctx: {
      get: (name) => (name === 'webServer' ? { register: (route) => (mounted.push(route), () => {}) } : undefined),
      effect: (callback) => {
        const dispose = callback()
        return typeof dispose === 'function' ? dispose : () => {}
      },
    },
  }
}

/** @param {any[]} mounted @param {string} path @returns {any} */
function routeAt(mounted, path) {
  return mounted.find((route) => route.path === path)
}

/** @param {string} query @returns {Request} */
function actionRequest(query) {
  return new Request('http://127.0.0.1' + internals.PATCH_PATH + '?' + query, { method: 'GET' })
}

/** A probe report that says "an unpatched shell I could patch". @param {object} [over] */
function patchable(over = {}) {
  return {
    found: true,
    patched: false,
    cachePatch: false,
    patchSite: true,
    writable: true,
    resources: 'C:\\DSH\\resources',
    asar: 'C:\\DSH\\resources\\app.asar',
    script: 'C:\\plugin\\tools\\shell-patch\\shell-patch.mjs',
    launcher: 'C:\\plugin\\tools\\shell-patch\\shell-patch.cmd',
    applyCommand: 'shell-patch.cmd apply',
    revertCommand: 'shell-patch.cmd revert',
    detail: '',
    ...over,
  }
}

/** A child-process stand-in: `unref` is required, `kill` is recorded. @returns {any} */
function fakeChild() {
  return {
    killed: false,
    unref() {},
    kill() {
      this.killed = true
    },
  }
}

test('the probe answers GET and HEAD and nothing else, and writes nothing', () => {
  const resources = fakeInstall({ 'lib/main.js': PATCHED_MAIN })
  const previous = process.env.DSH_RESOURCES
  process.env.DSH_RESOURCES = resources
  try {
    const { mounted, ctx } = routeContext()
    apply(ctx)

    assert.equal(mounted.length, 4, 'the probe, the action, and the two cache routes are registered')
    const route = routeAt(mounted, internals.PROBE_PATH)
    assert.ok(route !== undefined, 'the probe keeps its path')
    assert.equal(route.kind, 'exact')

    const body = route.resource(new Request('http://127.0.0.1' + route.path, { method: 'GET' }), undefined)
    assert.equal(body.status, 200)
    assert.match(body.headers.get('content-type'), /application\/json/)
    assert.equal(body.headers.get('cache-control'), 'no-store')

    const rejected = route.resource(new Request('http://127.0.0.1' + route.path, { method: 'POST' }), undefined)
    assert.equal(rejected.status, 405, 'the probe is read-only')
  } finally {
    if (previous === undefined) delete process.env.DSH_RESOURCES
    else process.env.DSH_RESOURCES = previous
  }
})

test('the probe hands out the token the action route demands', async () => {
  const { mounted, ctx } = routeContext()
  internals.installHttpRoutes(ctx, { inspect: () => patchable(), platform: 'linux', spawn: () => fakeChild() })
  const probe = routeAt(mounted, internals.PROBE_PATH)
  const body = await probe.resource(new Request('http://127.0.0.1' + internals.PROBE_PATH), undefined).json()
  assert.equal(body.token, internals.PATCH_TOKEN, 'the panel learns the token from the probe')

  const action = routeAt(mounted, internals.PATCH_PATH)
  const refused = action.resource(actionRequest('action=apply'), undefined)
  assert.equal(refused.status, 403, 'no token, no action')
  assert.equal(action.resource(actionRequest('action=apply&token=wrong'), undefined).status, 403)
})

test('the action route refuses a bad action and a non-GET method', () => {
  const { mounted, ctx } = routeContext()
  const spawned = []
  internals.installHttpRoutes(ctx, { inspect: () => patchable(), platform: 'linux', spawn: (...args) => (spawned.push(args), fakeChild()) })
  const action = routeAt(mounted, internals.PATCH_PATH)

  const post = action.resource(
    new Request('http://127.0.0.1' + internals.PATCH_PATH + '?action=apply&token=' + internals.PATCH_TOKEN, {
      method: 'POST',
    }),
    undefined,
  )
  assert.equal(post.status, 405, 'the carrier has no request body to speak of')
  assert.equal(post.headers.get('allow'), 'GET')

  const bad = action.resource(actionRequest('action=reboot&token=' + internals.PATCH_TOKEN), undefined)
  assert.equal(bad.status, 400)
  assert.equal(spawned.length, 0, 'nothing was started')
})

test('an action that cannot run comes back with a reason and a command', async () => {
  const cases = [
    [{ found: false }, 'noapp'],
    [{ patched: true }, 'same'],
    [{ patchSite: false }, 'unsupported'],
    [{ writable: false }, 'denied'],
    [{ script: undefined }, 'failed'],
  ]
  for (const [over, state] of cases) {
    const { mounted, ctx } = routeContext()
    let starts = 0
    internals.installHttpRoutes(ctx, {
      inspect: () => patchable(over),
      spawn: () => {
        starts += 1
        return fakeChild()
      },
    })
    const action = routeAt(mounted, internals.PATCH_PATH)
    const response = action.resource(actionRequest('action=apply&token=' + internals.PATCH_TOKEN), undefined)
    const body = await response.json()
    assert.equal(body.ok, false, state + ' does not claim success')
    assert.equal(body.state, state)
    assert.equal(starts, 0, state + ' starts nothing')
  }
})

test('a started action runs the script with the shell as the process to wait for', async () => {
  const { mounted, ctx } = routeContext()
  const calls = []
  internals.installHttpRoutes(ctx, {
    platform: 'linux',
    inspect: () => patchable(),
    spawn: (...args) => {
      calls.push(args)
      return fakeChild()
    },
  })
  const action = routeAt(mounted, internals.PATCH_PATH)
  const body = await action.resource(actionRequest('action=apply&token=' + internals.PATCH_TOKEN), undefined).json()

  assert.equal(body.ok, true)
  assert.equal(body.state, 'started')
  assert.equal(body.action, 'apply')
  assert.equal(calls.length, 1, 'exactly one child')

  const [file, args, options] = calls[0]
  assert.ok(typeof file === 'string' && file.length > 0, 'something runs the script')
  assert.deepEqual(args.slice(0, 5), [patchable().script, 'apply', '--restart', '--resources', patchable().resources])
  const pidAt = args.indexOf('--pid')
  assert.ok(pidAt !== -1, 'the script waits for the shell, not for a retry loop')
  assert.equal(args[pidAt + 1], String(process.ppid))
  assert.equal(args.indexOf('--exe'), -1, 'a plain Node Host is nothing to relaunch')
  const waitAt = args.indexOf('--wait-minutes')
  assert.equal(
    args[waitAt + 1],
    String(internals.PATCH_WAIT_MINUTES),
    'omitting this selects the 10-minute default, which gives up while the user is still in DSH',
  )

  assert.equal(options.detached, true, 'it must outlive the Host')
  assert.equal(options.stdio, 'ignore')
  assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1', 'the Hosts own runtime runs the script as Node')
})

test('a second click replaces the waiting patcher instead of piling them up', () => {
  const { mounted, ctx } = routeContext()
  const children = []
  internals.installHttpRoutes(ctx, {
    platform: 'linux',
    inspect: () => patchable(),
    spawn: () => {
      const child = fakeChild()
      children.push(child)
      return child
    },
  })
  const action = routeAt(mounted, internals.PATCH_PATH)
  action.resource(actionRequest('action=apply&token=' + internals.PATCH_TOKEN), undefined)
  action.resource(actionRequest('action=apply&token=' + internals.PATCH_TOKEN), undefined)

  assert.equal(children.length, 2)
  assert.equal(children[0].killed, true, 'the first one is stopped')
  assert.equal(children[1].killed, false)
})

test('a spawn that throws is reported, not swallowed', async () => {
  const { mounted, ctx } = routeContext()
  internals.installHttpRoutes(ctx, {
    platform: 'linux',
    inspect: () => patchable(),
    spawn: () => {
      throw new Error('spawn nope')
    },
  })
  const action = routeAt(mounted, internals.PATCH_PATH)
  const body = await action.resource(actionRequest('action=apply&token=' + internals.PATCH_TOKEN), undefined).json()
  assert.equal(body.ok, false)
  assert.equal(body.state, 'failed')
  assert.match(body.detail, /spawn nope/)
})

test('unloading the bundle leaves a waiting patcher alive', () => {
  // darwin and linux share the non-Windows spawn. Quitting disposes the plugin
  // on both; the patcher has to still be alive then, or the archive stays staged.
  for (const platform of ['linux', 'darwin']) {
    const { mounted, ctx } = routeContext()
    const child = fakeChild()
    const dispose = internals.installHttpRoutes(ctx, { inspect: () => patchable(), platform, spawn: () => child })
    routeAt(mounted, internals.PATCH_PATH).resource(actionRequest('action=apply&token=' + internals.PATCH_TOKEN), undefined)
    assert.equal(child.killed, false, platform)
    dispose()
    assert.equal(child.killed, false, platform + ': unload must not kill the process that waits for the quit')
  }
})

test('the Host half waits for the service it needs', async () => {
  // The loader calls apply while the tree is still assembling. Without a
  // declared inject the lookup reads undefined and the route is skipped without
  // a word — which is how 0.6.9 shipped.
  const module = await import('../index.js')
  assert.deepEqual(module.inject, ['webServer'], 'the one service it needs is declared')
  assert.equal(typeof module.apply, 'function', 'the plugin still exports apply')
})

test('a Host without a tool registry still loads', () => {
  const ctx = {
    get: () => undefined,
    effect: (callback) => {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
  assert.doesNotThrow(() => apply(ctx))
})

test('the probe stays optional when the composition has no webserver', () => {
  const ctx = {
    get: () => undefined,
    effect: (callback) => {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
  assert.doesNotThrow(() => apply(ctx), 'a Host without a webserver still loads')
})

test('the bundled DSH runtime is found on Windows too', () => {
  // The runtime is `node.exe` there, and asking only for the bare `node` found
  // nothing — so the task fell back to a system-wide Node, or to running the
  // shell binary through cmd on a machine that has none. The runtime DSH ships
  // must be offered before any system path.
  const home = mkdtempSync(join(tmpdir(), 'dshce-runtime-'))
  scratch.push(home)
  const bin = join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin')
  mkdirSync(bin, { recursive: true })
  const name = process.platform === 'win32' ? 'node.exe' : 'node'
  writeFileSync(join(bin, name), '')

  const list = internals.nodeCandidates(home)
  const shipped = list.indexOf(join(bin, name))
  assert.ok(shipped !== -1, 'the shipped runtime is a candidate at all: ' + JSON.stringify(list))
  // The system fallback is appended last; execPath may well be the same file
  // (the test runner is a Node), so compare against the tail, not the first hit.
  const fallback =
    process.platform === 'win32'
      ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe')
      : '/usr/local/bin/node'
  const systemAt = list.lastIndexOf(fallback)
  assert.ok(
    systemAt === -1 || shipped < systemAt,
    'the shipped runtime is offered before the system fallback: ' + JSON.stringify(list),
  )
})

test('the probe survives a malformed host context', () => {
  assert.doesNotThrow(() => apply(undefined))
  assert.doesNotThrow(() => apply({}))
})

test('the patch task is registered the way Task Scheduler expects', () => {
  // DSH keeps every process it spawns in a job object that dies with it, so a
  // plain child patcher is killed exactly while it waits for the quit. The task
  // is the only thing that outlives that, and it must be a real registration:
  // Execute and Argument are action fields, not a command line.
  const command = internals.patchTaskCommand('dsh-chat-embed-patch', 'C:\\node.exe', 'a.mjs apply --x 1')
  assert.match(command, /New-ScheduledTaskAction -Execute 'C:\\node\.exe'/)
  assert.match(command, /-Argument 'a\.mjs apply --x 1'/)
  assert.match(command, /Register-ScheduledTask -TaskName 'dsh-chat-embed-patch'/)
  assert.match(command, /Start-ScheduledTask -TaskName 'dsh-chat-embed-patch'/)
  assert.match(command, /-Force/, 'a second click replaces the first task, not queue behind it')
})

test('the payload gets a console of its own', () => {
  // A task inherits the console DSH runs under, and Windows delivers CTRL_CLOSE
  // to everything attached to it when DSH quits — the patcher died with
  // 0xC000013A right where it was waiting. Start-Process without -NoNewWindow
  // hands the child a fresh console, and the wrapper exits at once.
  const wrapped = internals.detachedPayload('C:\\node.exe', 'a.mjs apply --x "C:\\a b\\c.exe"')
  assert.equal(wrapped.execute, 'powershell.exe')
  assert.match(wrapped.argument, /-EncodedCommand /, 'the payload travels base64, so no layer re-escapes it')

  const encoded = wrapped.argument.split(' ').pop()
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le')
  assert.match(decoded, /^Start-Process -FilePath 'C:\\node\.exe'/, 'it starts the real program')
  assert.match(decoded, /-WindowStyle Hidden/, 'no window pops up')
  assert.doesNotMatch(decoded, /-NoNewWindow/, 'a shared console is exactly what killed it')
  assert.ok(decoded.includes(`'a.mjs apply --x "C:\\a b\\c.exe"'`), 'the argument line survives verbatim')

  // And the task target actually goes through it: testing the wrapper alone
  // would stay green while patchTaskTarget handed the task a bare node.
  const target = internals.patchTaskTarget('apply', { script: 's.mjs', resources: 'C:\\r\\resources' })
  assert.equal(target.execute, 'powershell.exe', 'the registered task runs the wrapper, not node directly')
  assert.match(target.argument, /-EncodedCommand /)
})

test('the switch wait outlasts one conversation, and the panel says the same number', () => {
  // 2026-11-16: the click at 16:23 used the script's 10-minute default. The user
  // quit at 16:42. The patcher had already deleted the staged archive and the
  // task, so the restart found an untouched app.asar and no explanation.
  const hours = internals.PATCH_WAIT_MINUTES / 60
  assert.equal(hours, 12, 'the panel copy is written against this number')
  const command = internals.patchTaskCommand('t', 'C:\\node.exe', 'a.mjs apply')
  const limit = command.match(/-ExecutionTimeLimit \(New-TimeSpan -Minutes (\d+)\)/)
  assert.ok(limit !== null, 'the task has a limit: ' + command)
  assert.ok(
    Number(limit[1]) >= internals.PATCH_WAIT_MINUTES,
    'if the child fails to break away, the task limit must not cut the wait short',
  )
  const client = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
  assert.match(client, new RegExp(String(hours) + ' hours'), 'the English hint names the same budget')
  assert.match(client, new RegExp(String(hours) + ' 小时'), 'the Chinese hint names the same budget')
})

test('the patch task never fires on its own', () => {  // The task exists to be started now. A near-future trigger would run a second
  // copy if the first one ended without deleting its task (a fast failure does
  // exactly that), and two patchers renaming one archive is data loss.
  const command = internals.patchTaskCommand('t', 'C:\\node.exe', 'a.mjs apply')
  assert.doesNotMatch(command, /AddMinutes/, 'the trigger is not a minute away')
  assert.match(command, /-Once -At \(Get-Date\)\.AddDays\(30\)/, 'it sits far enough out to never fire')
  assert.match(command, /-MultipleInstances IgnoreNew/, 'and a second copy is refused anyway')
})

test('a value with a quote cannot break out of the task command', () => {
  // Paths land inside single-quoted PowerShell strings, where the only escape is
  // doubling. An apostrophe in a path is unusual, not impossible, and silently
  // producing a syntax error would look exactly like "the button does nothing".
  const command = internals.patchTaskCommand('t', "C:\\it's\\node.exe", "it's a path")
  assert.match(command, /-Execute 'C:\\it''s\\node\.exe'/)
  assert.match(command, /-Argument 'it''s a path'/)
  assert.doesNotMatch(command, /-Execute 'C:\\it's/)
})

test('a registered task is how the patcher gets started on Windows', () => {
  const calls = []
  const run = (program, args) => {
    calls.push({ program, args })
    return { status: 0 }
  }
  const task = internals.startPatchTask(
    'apply',
    { script: 'C:\\r\\shell-patch.mjs', resources: 'C:\\r\\resources' },
    run,
  )
  assert.ok(task !== undefined, 'the task path is taken when registration succeeds')
  assert.equal(calls.length, 1, 'one PowerShell call does register plus start')
  assert.equal(calls[0].program, 'powershell.exe')
  assert.match(calls[0].args.join(' '), /Register-ScheduledTask/)

  task.kill()
  assert.deepEqual(
    calls.slice(1).map((call) => call.args[0]),
    ['/end', '/delete'],
    'a replaced patcher is stopped and then removed, not left to fire again',
  )
})

test('a task that will not register falls back instead of failing the click', () => {
  const run = () => ({ status: 1, stderr: 'Access is denied.' })
  assert.equal(
    internals.startPatchTask('apply', { script: 's.mjs', resources: 'C:\\r\\resources' }, run),
    undefined,
    'the caller can still try the plain spawn path',
  )
})

test('on Windows the click goes to Task Scheduler, not to a doomed child process', async () => {
  // The regression this pins: `detached: true` reads like "outlives the parent",
  // and on this platform it is not. DSH puts everything it spawns into a job
  // with KILL_ON_JOB_CLOSE, so the child died with the shell and the archive was
  // never swapped. If this test goes green while startPatchTask is skipped, the
  // switch is silently broken again.
  const { mounted, ctx } = routeContext()
  const spawned = []
  const runs = []
  internals.installHttpRoutes(ctx, {
    platform: 'win32',
    inspect: () => patchable(),
    run: (program, args) => {
      runs.push({ program, args })
      return { status: 0 }
    },
    spawn: (...args) => {
      spawned.push(args)
      return fakeChild()
    },
  })
  const action = routeAt(mounted, internals.PATCH_PATH)
  const body = await action.resource(actionRequest('action=apply&token=' + internals.PATCH_TOKEN), undefined).json()

  assert.equal(body.ok, true)
  assert.equal(body.state, 'started')
  assert.equal(spawned.length, 0, 'no plain child: that one does not survive the quit')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].program, 'powershell.exe')
})

test('chat cache measurement stays inside the seven workspaces', () => {
  const base = mkdtempSync(join(tmpdir(), 'dshce-parts-'))
  scratch.push(base)
  const ours = join(base, internals.partitionDirName('dsh-chat-embed:chat:v1'))
  mkdirSync(join(ours, 'Cache'), { recursive: true })
  writeFileSync(join(ours, 'Cache', 'a'), '12345')
  mkdirSync(join(ours, 'IndexedDB'), { recursive: true })
  writeFileSync(join(ours, 'IndexedDB', 'login'), 'secret-login')
  const other = join(base, 'dsh-sidebar-60fc2da7e0a91f7e53854114', 'Cache')
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, 'x'), '99999')

  const keep = internals.measureChatCache(true, base)
  assert.equal(keep.mode, 'keep')
  assert.equal(keep.bytes, 5, 'only the disposable cache is counted while the patch is on')
  const purge = internals.measureChatCache(false, base)
  assert.equal(purge.mode, 'purge')
  assert.equal(purge.bytes, 5 + 'secret-login'.length, 'a purge counts the whole known partition, not the sibling')
})

test('the measured workspaces are exactly the panel providers', () => {
  const client = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
  const found = [...client.matchAll(/workspace: '([^']+)'/g)].map((match) => match[1])
  assert.deepEqual(found, [...internals.CHAT_WORKSPACES])
  const script = readFileSync(fileURLToPath(new URL('../tools/shell-patch/shell-patch.mjs', import.meta.url)), 'utf8')
  for (const workspace of internals.CHAT_WORKSPACES) {
    assert.ok(script.includes("'" + workspace + "'"), 'the script deletes the same identity: ' + workspace)
  }
})

test('clearing cache is a script the Host starts, and a bare GET cannot', async () => {
  const { mounted, ctx } = routeContext()
  const calls = []
  internals.installHttpRoutes(ctx, {
    cache: () => ({
      ok: true,
      patched: false,
      mode: 'purge',
      bytes: 40,
      resources: 'C:\\r\\resources',
      script: 'C:\\r\\shell-patch.mjs',
      detail: '',
    }),
    measure: () => ({ bytes: 0, mode: 'purge' }),
    run: (program, args) => {
      calls.push({ program, args })
      return { status: 0, stdout: '', stderr: '' }
    },
  })
  const size = routeAt(mounted, internals.CACHE_PATH)
  const clear = routeAt(mounted, internals.CACHE_CLEAR_PATH)
  assert.ok(size !== undefined && clear !== undefined)

  const listed = await size.resource(new Request('http://127.0.0.1' + size.path), undefined).json()
  assert.equal(listed.bytes, 40)
  assert.equal(listed.mode, 'purge')
  assert.equal(typeof listed.token, 'string')

  const refused = await clear
    .resource(new Request('http://127.0.0.1' + clear.path), undefined)
    .json()
  assert.equal(refused.ok, false)
  assert.equal(calls.length, 0, 'no token, no delete')

  const done = await clear
    .resource(new Request('http://127.0.0.1' + clear.path + '?token=' + listed.token), undefined)
    .json()
  assert.equal(done.ok, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args.slice(1), ['cache', '--resources', 'C:\\r\\resources'])
})
