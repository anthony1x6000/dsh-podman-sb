// ponytail: the smallest check that fails if the naming, TTL, safety, or
// packaging rules break. Run: `node --experimental-strip-types selfcheck.ts`.
import assert from 'node:assert'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import semver from 'semver'
import {
  BUILD_CACHE_PRUNE_ARGS,
  CATALOG,
  DEFAULT_DISK_EVICT_PERCENT,
  DEFAULT_DISK_NUKE_PERCENT,
  DEFAULT_DISK_PRUNE_PERCENT,
  DEFAULT_DISK_TARGET_PERCENT,
  DEFAULT_DISK_WARN_PERCENT,
  DEFAULT_TTL_MINUTES,
  FORCE_RM_ARGS,
  HARDENED_PIDS_LIMIT,
  HARDENED_TMPFS,
  IMAGE_PRUNE_ARGS,
  LABEL_MANAGED,
  MAX_TTL_MINUTES,
  PREFIX,
  SANDBOX_HINT,
  apply,
  applyHardenedPreset,
  buildBuildArgs,
  buildRunArgs,
  clampMemorySwapMb,
  clampPidsLimit,
  clampExpiry,
  containerName,
  diskReclaimTier,
  diskUsedPercent,
  effectiveExpiresAt,
  formatDiskPurgeBanner,
  formatImageInventory,
  formatSystemdOnActive,
  guideText,
  humanBytes,
  inject,
  isAllowedImageRouteRequest,
  isPodmanSandboxFailure,
  isValidImageId,
  loadRecipe,
  labelNumber,
  name,
  normalizeImageId,
  normalizePsName,
  nukeIfDiskFull,
  ownsRow,
  parseContainerSpec,
  parseImageTags,
  parseRwSizeBytes,
  pruneLedger,
  parseMeminfo,
  portSpec,
  reclaimIfDiskHigh,
  recipeIndex,
  recordImageUsedInState,
  remainingMs,
  resolveConfig,
  resolveImage,
  resolveImageLastUsedAt,
  resolveSessionCwd,
  safeCopyDest,
  safeMount,
  shouldNukeDisk,
  sortEvictionCandidates,
  timerUnitBase,
  ttlText,
  validateNetwork,
  validateTmpfs,
  validateUserns,
  validateWorkdir,
} from './index.ts'

// ── plugin identity ─────────────────────────────────────────────────────────
assert.strictEqual(name, 'podman-sb')
assert.deepStrictEqual(inject, ['tools', 'systemPrompt'])

// ── catalog: defaults and full refs ─────────────────────────────────────────
assert.ok(CATALOG.alpine.image.startsWith('docker.io/library/alpine'), 'alpine is the cli default')
assert.strictEqual(CATALOG.debian.image, 'docker.io/library/debian:bookworm-slim')
assert.ok(CATALOG.debian.desktop, 'debian is the desktop default')
assert.ok(!CATALOG.alpine.desktop, 'alpine is not a desktop base')
for (const entry of Object.values(CATALOG)) {
  assert.ok(entry.image.includes('/'), `catalog image must be fully qualified: ${entry.image}`)
  assert.ok(entry.tagline.length > 0, `catalog entry needs a tagline: ${entry.image}`)
}
assert.ok(Object.keys(CATALOG).length >= 5, 'catalog keeps a go-to list')

// any registry passes through, catalog aliases resolve, junk fails
assert.strictEqual(resolveImage('alpine'), CATALOG.alpine.image)
assert.strictEqual(resolveImage('ghcr.io/foo/bar:1.2'), 'ghcr.io/foo/bar:1.2')
assert.throws(() => resolveImage('not a thing!'))
assert.throws(() => resolveImage(''))

// ── naming: every managed container carries the prefix ─────────────────────
assert.ok(containerName('box').startsWith(PREFIX))
assert.throws(() => containerName('Bad Name!'))
assert.throws(() => containerName('../escape'))
assert.ok(/^[a-z0-9][a-z0-9-]*$/.test(containerName('box').slice(PREFIX.length)))
const autoA = containerName(), autoB = containerName()
assert.notStrictEqual(autoA, autoB, 'auto names are unique')
assert.ok(autoA.length <= 63, 'container names stay under podman/systemd limits')
assert.ok(!autoA.startsWith(`${PREFIX}sb-`), `auto name must not double sb prefix: ${autoA}`)
assert.match(autoA, /^dsh-sb-[0-9a-f]{8}$/u)

// ── TTL: default 30m, hard cap 24h from creation ────────────────────────────
assert.strictEqual(DEFAULT_TTL_MINUTES, 30)
assert.strictEqual(MAX_TTL_MINUTES, 1440)
const now = 1_000_000_000_000
assert.strictEqual(clampExpiry(now, DEFAULT_TTL_MINUTES).ttlMinutes, 30)
assert.strictEqual(clampExpiry(now, 0).ttlMinutes, 30, 'missing TTL becomes the default')
assert.strictEqual(clampExpiry(now, -5).ttlMinutes, 30)
assert.strictEqual(clampExpiry(now, 99999).ttlMinutes, MAX_TTL_MINUTES, 'TTL caps at 24h')
// extend: total life from creation never exceeds the cap
const created = now - 23 * 60 * 60 * 1000
assert.strictEqual(
  clampExpiry(now, 120, created).expiresAt,
  created + MAX_TTL_MINUTES * 60_000,
  'extend clamps to creation+24h',
)
assert.strictEqual(clampExpiry(now, 30, created).expiresAt, now + 30 * 60_000)

assert.strictEqual(remainingMs(now + 60_000, now), 60_000)
assert.strictEqual(ttlText(90_000), '1m')
assert.ok(ttlText(23 * 60 * 60 * 1000).includes('23h'))

// ── rootless-safe rules ─────────────────────────────────────────────────────
// safeMount is realpath-based: fixtures must exist on disk (audit run-1).
import { mkdtempSync, rmSync, symlinkSync, mkdirSync } from 'node:fs'
const home = homedir() // realpath-backed safeMount needs a real root
const cwd = process.cwd()
const fixture = mkdtempSync(join(import.meta.dirname, '.selfcheck-tmp-'))
mkdirSync(join(fixture, 'data'))
  symlinkSync('/etc', join(fixture, 'etc-link'))
  symlinkSync(join(fixture, 'missing'), join(fixture, 'dangling'))
  assert.strictEqual(safeMount(join(fixture, 'data'), home, fixture), join(fixture, 'data'))
  assert.strictEqual(safeMount(join(fixture, 'etc-link'), home, fixture), null, 'symlink escaping the roots is rejected')
  assert.strictEqual(safeMount(join(fixture, 'dangling'), home, fixture), null, 'dangling symlink is rejected')
  assert.strictEqual(safeMount(join(fixture, 'etc-link/passwd'), home, fixture), null)
assert.strictEqual(safeMount('/etc/passwd', home, fixture), null)
assert.strictEqual(safeMount('/var/run/docker.sock', home, fixture), null)
assert.strictEqual(safeMount('/home/other/secret', home, fixture), null)
assert.strictEqual(safeMount(home, home, fixture), null, 'the home root itself is not mountable')
assert.strictEqual(safeMount(join(home, '.ssh'), home, fixture), null, 'credential subtrees are denied')
assert.strictEqual(safeMount(join(home, '.config/gh/hosts.yml'), home, fixture), null)
assert.strictEqual(safeMount(join(home, '.gnupg'), home, fixture), null)
assert.strictEqual(safeMount('/srv/data', home, '/srv'), null, 'cwd root outside $HOME is not allowed')
assert.strictEqual(safeMount('data', home, fixture), join(fixture, 'data'), 'relative host paths resolve against session cwd')

// safeCopyDest allows nonexistent leaf paths under allowed roots while keeping all safety rules.
assert.strictEqual(safeCopyDest(join(fixture, 'data/new-out.txt'), home, fixture), join(fixture, 'data/new-out.txt'))
assert.strictEqual(safeCopyDest('data/nested/new-out.txt', home, fixture), join(fixture, 'data/nested/new-out.txt'))
assert.strictEqual(safeCopyDest(join(fixture, 'data'), home, fixture), join(fixture, 'data'))
if (process.platform !== 'win32') {
  assert.strictEqual(safeCopyDest(join(fixture, 'dangling'), home, fixture), null, 'dangling symlink destination is rejected')
  assert.strictEqual(safeCopyDest(join(fixture, 'etc-link/new.txt'), home, fixture), null, 'symlink escape destination is rejected')
}
assert.strictEqual(safeCopyDest(join(home, '.ssh/new_key'), home, fixture), null, 'credential subtree destination is rejected')
assert.strictEqual(safeCopyDest('/tmp/dsh-sb-outside-new.txt', home, fixture), null, 'destination outside $HOME is rejected')
assert.strictEqual(safeCopyDest(home, home, fixture), null, 'home root itself is rejected')

assert.strictEqual(portSpec(5901, 5901), '127.0.0.1:5901:5901')

// buildRunArgs: labels, limits, mounts, ports — and never privilege
const base = buildRunArgs({
  container: 'dsh-sb-box',
  image: CATALOG.alpine.image,
  expiresAt: now + 30 * 60_000,
  createdAt: now,
  desktop: false,
  cpus: 2,
  memoryMb: 2048,
  env: { FOO: 'bar' },
  mounts: [`${join(fixture, 'data')}:/data`],
  ports: [portSpec(5901, 5901)],
}, home, cwd)
assert.ok(base.includes('--name'), 'run args name the container')
assert.ok(base.includes(`--label=${LABEL_MANAGED}=1`), 'run args mark ownership')
assert.ok(base.includes('--cpus=2') && base.includes('--memory=2048m'))
assert.ok(base.includes('--env=FOO=bar'))
assert.ok(base.includes(`--volume=${join(fixture, 'data')}:/data`))
assert.ok(base.includes('--publish=127.0.0.1:5901:5901'))
assert.ok(!base.includes('--privileged'), 'never privileged')
assert.ok(!base.some((a) => a.includes('docker.sock')), 'never the host docker socket')



// mount specs: container side is a plain absolute path; only ':ro' may follow
assert.throws(() => buildRunArgs({ container: 'dsh-sb-box', image: CATALOG.alpine.image, expiresAt: now + 30 * 60_000, createdAt: now, desktop: false, mounts: [`${join(fixture, 'data')}:/data:U`] }, home, cwd))
assert.throws(() => buildRunArgs({ container: 'dsh-sb-box', image: CATALOG.alpine.image, expiresAt: now + 30 * 60_000, createdAt: now, desktop: false, mounts: [`${join(fixture, 'data')}:relative`] }, home, cwd))
const roMount = buildRunArgs({ container: 'dsh-sb-box', image: CATALOG.alpine.image, expiresAt: now + 30 * 60_000, createdAt: now, desktop: false, mounts: [`${join(fixture, 'data')}:/data:ro`] }, home, cwd)
assert.ok(roMount.includes(`--volume=${join(fixture, 'data')}:/data:ro`))
const rwMount = buildRunArgs({ container: 'dsh-sb-box', image: CATALOG.alpine.image, expiresAt: now + 30 * 60_000, createdAt: now, desktop: false, mounts: ['data:/out:rw'] }, home, fixture)
assert.ok(rwMount.includes(`--volume=${join(fixture, 'data')}:/out:rw`))

// hardened isolation preset, tmpfs, workdir, swap, pids, build args
const hardenedIso = applyHardenedPreset({}, true)
assert.strictEqual(hardenedIso.network, 'none')
assert.strictEqual(hardenedIso.readOnly, true)
assert.strictEqual(hardenedIso.capDropAll, true)
assert.strictEqual(hardenedIso.noNewPrivileges, true)
assert.strictEqual(hardenedIso.userns, 'keep-id')
assert.strictEqual(hardenedIso.pidsLimit, HARDENED_PIDS_LIMIT)
assert.deepStrictEqual(hardenedIso.tmpfs, [...HARDENED_TMPFS])
assert.strictEqual(applyHardenedPreset({ pidsLimit: 256 }, true).pidsLimit, 256)
assert.deepStrictEqual(applyHardenedPreset({}, false), {})

const hardenedArgs = buildRunArgs({
  container: 'dsh-sb-audit',
  image: 'localhost/retro-audit',
  expiresAt: now + 30 * 60_000,
  createdAt: now,
  desktop: false,
  token: 'tok',
  cpus: 2,
  memoryMb: 1100,
  memorySwapMb: clampMemorySwapMb(2200, 1100),
  workdir: '/out',
  ...hardenedIso,
}, home, fixture)
for (const expected of [
  '--network=none',
  '--read-only',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--userns=keep-id',
  `--pids-limit=${HARDENED_PIDS_LIMIT}`,
  '--memory-swap=2200m',
  `--tmpfs=${HARDENED_TMPFS[0]}`,
  `--tmpfs=${HARDENED_TMPFS[1]}`,
]) {
  assert.ok(hardenedArgs.includes(expected), `hardened args missing ${expected}`)
}
assert.ok(hardenedArgs.includes('-w') && hardenedArgs[hardenedArgs.indexOf('-w') + 1] === '/out')
assert.throws(() => buildRunArgs({ container: 'dsh-sb-audit', image: CATALOG.alpine.image, expiresAt: now + 30 * 60_000, createdAt: now, desktop: false, token: 'tok', network: 'none', ports: ['127.0.0.1:8080:80'] }, home, fixture))
assert.throws(() => validateNetwork('host'))
assert.throws(() => validateUserns('host'))
assert.throws(() => validateWorkdir('../etc'))
assert.throws(() => validateTmpfs('/tmp:exec,suid'))
assert.throws(() => validateTmpfs('/../tmp'))
assert.strictEqual(validateTmpfs('/tmp:size=2g,mode=1777'), '/tmp:size=2g,mode=1777')
assert.strictEqual(clampMemorySwapMb(500, 1100), 1100)
assert.strictEqual(clampMemorySwapMb(99999, 1100), 4400)
assert.strictEqual(clampPidsLimit(5), 16)
assert.strictEqual(clampPidsLimit(99999), 4096)

const buildArgs = buildBuildArgs({
  tag: 'localhost/retro-audit',
  context: 'data',
  network: 'none',
  buildArgs: { FOO: 'bar' },
}, home, fixture)
assert.ok(buildArgs.includes('-t') && buildArgs[buildArgs.indexOf('-t') + 1] === 'localhost/retro-audit')
assert.ok(buildArgs.includes('--network=none'))
assert.ok(buildArgs.includes('--build-arg=FOO=bar'))
assert.strictEqual(buildArgs[buildArgs.indexOf('--') + 1], join(fixture, 'data'))
assert.throws(() => buildBuildArgs({ tag: 'localhost/bad', context: '/etc' }, home, fixture))
assert.throws(() => buildBuildArgs({ tag: '-evil', context: 'data' }, home, fixture))

// sandbox failure detection and session cwd resolution
assert.strictEqual(
  isPodmanSandboxFailure('podman images', 'Failed to obtain podman configuration: set sticky bit on: chmod /run/user/1000/libpod: read-only file system'),
  true,
)
assert.strictEqual(isPodmanSandboxFailure('ls -la', 'read-only file system'), false)
assert.strictEqual(isPodmanSandboxFailure('podman inspect nope', 'Error: no such container: nope'), false)
assert.strictEqual(
  await resolveSessionCwd(
    { get: (k: string) => k === 'workingDirectory' ? { ensure: async () => '/tmp/from-ensure' } : undefined },
    { agent: { session: {} } },
    '/tmp/fallback',
  ),
  '/tmp/from-ensure',
)
assert.strictEqual(
  await resolveSessionCwd(
    { get: (k: string) => k === 'workingDirectory' ? { get: () => '/tmp/from-get' } : undefined },
    { agent: { session: {} } },
    '/tmp/fallback',
  ),
  '/tmp/from-get',
)
assert.strictEqual(await resolveSessionCwd({}, undefined, '/tmp/fallback'), '/tmp/fallback')

// apply() registers podman_run, podman_build, systemPrompt guidance, and post-execute hint
const registered = new Map<string, unknown>()
const promptSections: string[] = []
const listeners = new Map<string, (exec: unknown, result: unknown, next: () => Promise<unknown>) => Promise<unknown>>()
const disposers: Array<() => void> = []
apply({
  tools: { register: (def: { name: string }) => registered.set(def.name, def) },
  systemPrompt: { section: (s: { text: string }) => promptSections.push(s.text) },
  effect: (fn: () => () => void) => disposers.push(fn()),
  on: (event: string, fn: (exec: unknown, result: unknown, next: () => Promise<unknown>) => Promise<unknown>) => {
    listeners.set(event, fn)
    return () => listeners.delete(event)
  },
} as never, { warmPull: false, containerCLI: '/nonexistent/podman-selfcheck', dataDir: join(fixture, 'state') })
assert.ok(registered.has('podman_run'), 'podman_run must be registered')
assert.ok(registered.has('podman_build'), 'podman_build must be registered')
assert.ok(promptSections.some((t) => t.includes('workspace-write') && t.includes('podman_run')))
const postExec = listeners.get('tools/post-execute')
assert.ok(postExec, 'tools/post-execute hint listener must be registered')
const hinted = await postExec(
  { name: 'bash', arguments: { command: 'podman ps' } },
  { isError: true, content: [{ type: 'text', text: 'chmod /run/user/1000/libpod: read-only file system' }] },
  async () => ({ kind: 'accept' }),
) as { kind: string; content: Array<{ text: string }> }
assert.ok(hinted.content.some((block) => block.text === SANDBOX_HINT))
for (const d of disposers) d()

// image refs: never flag-shaped
assert.throws(() => resolveImage('-secret/x:y'))
assert.throws(() => resolveImage('--volume=/etc:/etc'))
assert.ok(resolveImage('ghcr.io/a/b:c1').length > 0)
// the image operand is guarded by '--' in the run argv
const guarded = buildRunArgs({ container: 'dsh-sb-box', image: CATALOG.alpine.image, expiresAt: now + 30 * 60_000, createdAt: now, desktop: false }, home, cwd)
assert.strictEqual(guarded[guarded.indexOf('--') + 1], CATALOG.alpine.image)

// cp specs: the embedded container name is normalized and must match
assert.deepStrictEqual(parseContainerSpec('box:/tmp/x'), { name: 'dsh-sb-box', path: '/tmp/x' })
assert.deepStrictEqual(parseContainerSpec('dsh-sb-box:/tmp/x'), { name: 'dsh-sb-box', path: '/tmp/x' })
// foreign names are prefix-normalized: the rebuilt argv can only ever address the dsh-sb-* namespace
assert.deepStrictEqual(parseContainerSpec('prod-db:/etc/secrets'), { name: 'dsh-sb-prod-db', path: '/etc/secrets' })
assert.strictEqual(parseContainerSpec('box:relative'), null)
assert.strictEqual(parseContainerSpec('-box:/x'), null)
assert.strictEqual(parseContainerSpec('box:'), null)


// ── security: TTL enforcement and ownership (audit run-1) ───────────────────
// podman ps Names shape: podman >=4 emits an array, docker-style emits a string
assert.strictEqual(normalizePsName('dsh-sb-box'), 'dsh-sb-box')
assert.strictEqual(normalizePsName(['dsh-sb-box', 'other']), 'dsh-sb-box')
assert.strictEqual(normalizePsName([]), undefined)
assert.strictEqual(normalizePsName(undefined), undefined)
assert.strictEqual(normalizePsName({ weird: true }), undefined)
// label numbers are finite or fall back to 0 (NaN can no longer sneak past guards)
assert.strictEqual(labelNumber('12345'), 12345)
assert.strictEqual(labelNumber('junk'), 0)
assert.strictEqual(labelNumber(undefined), 0)
// ownership requires the plugin token; forged labels alone are not enough
assert.strictEqual(ownsRow({ 'dsh-podman-sb.managed': '1', 'dsh-podman-sb.token': 'tok' }, 'tok'), true)
assert.strictEqual(ownsRow({ 'dsh-podman-sb.managed': '1', 'dsh-podman-sb.token': 'tok' }, 'other'), false)
assert.strictEqual(ownsRow({ 'dsh-podman-sb.managed': '1' }, 'tok'), false)
assert.strictEqual(ownsRow({}, 'tok'), false)
// ledger GC: entries past creation + cap + grace go, live ones stay
const gcNow = 10_000_000_000_000
const kept = pruneLedger({ containers: {
  live: { createdAt: gcNow - 60_000, expiresAt: gcNow + 60_000 },
  stale: { createdAt: gcNow - MAX_TTL_MINUTES * 60_000 - 7_200_000, expiresAt: gcNow - 60_000 },
} }, gcNow)
assert.deepStrictEqual(Object.keys(kept.containers).sort(), ['live'])
// timer units carry a name hash: deterministic, injective, collision-free
assert.strictEqual(timerUnitBase('dsh-sb-box'), timerUnitBase('dsh-sb-box'))
assert.notStrictEqual(timerUnitBase('dsh-sb-box'), timerUnitBase('dsh-sb-box2'))
assert.ok(/^dsh-sb-kill-[A-Za-z0-9_.:-]+-[0-9a-f]{8}$/.test(timerUnitBase('dsh-sb-box')), timerUnitBase('dsh-sb-box'))

// ── systemd kill-timer unit names stay valid ────────────────────────────────
for (const container of ['dsh-sb-box', 'dsh-sb-a b', 'dsh-sb-x'.repeat(80), 'dsh-sb-ümlaut']) {
  assert(
    /^dsh-sb-kill-[A-Za-z0-9_.:-]+$/u.test(timerUnitBase(container)),
    `timer unit must stay valid for ${JSON.stringify(container)}`,
  )
}

// ── host snapshot math ──────────────────────────────────────────────────────
const mem = parseMeminfo([
  'MemTotal:       8000000 kB',
  'MemFree:         100000 kB',
  'MemAvailable:  4000000 kB',
  'SwapTotal:      2000000 kB',
  'SwapFree:       1500000 kB',
].join('\n'))
assert.strictEqual(mem.memTotalBytes, 8000000 * 1024)
assert.strictEqual(mem.memAvailableBytes, 4000000 * 1024)
assert.strictEqual(mem.swapTotalBytes, 2000000 * 1024)
assert.strictEqual(mem.swapFreeBytes, 1500000 * 1024)
assert.strictEqual(humanBytes(1024), '1.0 KiB')
assert.strictEqual(humanBytes(3 * 1024 ** 3), '3.0 GiB')

// ── storage policy: no container ceiling, hard 24h cap, tiered reclaim ────
assert.strictEqual(DEFAULT_DISK_WARN_PERCENT, 80)
assert.strictEqual(DEFAULT_DISK_TARGET_PERCENT, 82)
assert.strictEqual(DEFAULT_DISK_PRUNE_PERCENT, 85)
assert.strictEqual(DEFAULT_DISK_EVICT_PERCENT, 90)
assert.strictEqual(DEFAULT_DISK_NUKE_PERCENT, 95)
const defaultCfg = resolveConfig()
assert.strictEqual(defaultCfg.diskWarnPercent, 80)
assert.strictEqual(defaultCfg.diskTargetPercent, 82)
assert.strictEqual(defaultCfg.diskPrunePercent, 85)
assert.strictEqual(defaultCfg.diskEvictPercent, 90)
assert.strictEqual(defaultCfg.diskNukePercent, 95)
const loweredNuke = resolveConfig({ diskNukePercent: 80 })
assert.strictEqual(loweredNuke.diskNukePercent, 80)
assert.strictEqual(loweredNuke.diskEvictPercent, 80, 'thresholds stay ordered when nuke is lowered')
assert.strictEqual(loweredNuke.diskPrunePercent, 80)
assert.strictEqual(loweredNuke.diskTargetPercent, 80)
assert.strictEqual(loweredNuke.diskWarnPercent, 80)
const targetAbovePrune = resolveConfig({ diskPrunePercent: 85, diskEvictPercent: 90, diskTargetPercent: 88 })
assert.strictEqual(targetAbovePrune.diskTargetPercent, 85, 'diskTargetPercent must not exceed diskPrunePercent')
assert.strictEqual(resolveConfig({ diskNukePercent: 0 }).diskNukePercent, 95, 'zero disables nothing; falls back to 95')
assert.strictEqual(resolveConfig({ diskNukePercent: 150 }).diskNukePercent, 95)
assert.strictEqual(diskUsedPercent(1000, 100), 90)
assert.strictEqual(diskUsedPercent(1000, 101), 89.9)
assert.strictEqual(diskUsedPercent(1000, 0), 100)
assert.strictEqual(diskUsedPercent(1000, 1500), 0)
assert.strictEqual(diskUsedPercent(0, 0), 0)
assert.strictEqual(shouldNukeDisk(94.9, 95), false)
assert.strictEqual(shouldNukeDisk(95, 95), true)
assert.strictEqual(shouldNukeDisk(97.4, 95), true)
assert.strictEqual(diskReclaimTier(84.9, defaultCfg), 'none')
assert.strictEqual(diskReclaimTier(85, defaultCfg), 'prune')
assert.strictEqual(diskReclaimTier(89.9, defaultCfg), 'prune')
assert.strictEqual(diskReclaimTier(90, defaultCfg), 'evict')
assert.strictEqual(diskReclaimTier(94.9, defaultCfg), 'evict')
assert.strictEqual(diskReclaimTier(95, defaultCfg), 'nuke')

// ps -s writable size parsing and eviction ordering (largest rwSize, then oldest createdAt)
assert.strictEqual(parseRwSizeBytes({ Size: { rootFsSize: 500, rwSize: 1234 } }), 1234)
assert.strictEqual(parseRwSizeBytes({ SizeRw: 4321 }), 4321)
assert.strictEqual(parseRwSizeBytes({ Size: { rwSize: -1 } }), 0)
assert.strictEqual(parseRwSizeBytes({}), 0)
const sorted = sortEvictionCandidates([
  { name: 'dsh-sb-small-old', state: 'running', createdAt: now - 10_000, expiresAt: now + 60_000, rwSizeBytes: 100 },
  { name: 'dsh-sb-big-new', state: 'running', createdAt: now - 1_000, expiresAt: now + 60_000, rwSizeBytes: 900 },
  { name: 'dsh-sb-big-old', state: 'running', createdAt: now - 20_000, expiresAt: now + 60_000, rwSizeBytes: 900 },
  { name: 'dsh-sb-small-new', state: 'running', createdAt: now - 500, expiresAt: now + 60_000, rwSizeBytes: 100 },
])
assert.deepStrictEqual(
  sorted.map((r) => r.name),
  ['dsh-sb-big-old', 'dsh-sb-big-new', 'dsh-sb-small-old', 'dsh-sb-small-new'],
  'eviction sorts largest rwSize first, then oldest createdAt',
)

// no --storage-opt ceiling in run/build args
assert.ok(!base.some((a) => a.includes('--storage-opt')), 'run args impose no storage quota ceiling')
assert.ok(!buildArgs.some((a) => a.includes('--storage-opt')), 'build args impose no storage quota ceiling')
assert.ok(!readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8').includes('PODMAN_SB_DISK_FLOOR'), '5 GiB disk floor must be removed')

// hard 24h cap applies even when expires-at is missing or pushed past creation+24h
const capCreated = now - 25 * 60 * 60 * 1000
assert.strictEqual(
  effectiveExpiresAt(capCreated, now + 60 * 60_000, capCreated, now + 60 * 60_000),
  capCreated + MAX_TTL_MINUTES * 60_000,
  'effectiveExpiresAt caps to creation+24h even if expires-at was extended',
)
assert.strictEqual(
  effectiveExpiresAt(undefined, undefined, capCreated, undefined),
  capCreated + MAX_TTL_MINUTES * 60_000,
  'effectiveExpiresAt enforces creation+24h when expires-at label is missing',
)
assert.strictEqual(
  effectiveExpiresAt(now, now + 30 * 60_000, now, now + 20 * 60_000),
  now + 20 * 60_000,
  'earlier of ledger and label wins',
)

// tiered reclaim: silent below 85%
let reclaimCalls = 0
const belowResult = await reclaimIfDiskHigh(
  resolveConfig({ dataDir: join(fixture, 'reclaim-below') }),
  undefined,
  {
    getDiskUsedPercent: () => 84.9,
    list: async () => { reclaimCalls += 1; return [] },
    remove: async () => { reclaimCalls += 1; return true },
    pruneImages: async () => { reclaimCalls += 1; return true },
    pruneBuildCache: async () => { reclaimCalls += 1; return true },
  },
)
assert.strictEqual(belowResult.triggered, false)
assert.strictEqual(belowResult.tier, 'none')
assert.strictEqual(reclaimCalls, 0, 'below prune threshold does not call podman')

// Tier 1 (85..89.9%): removes stopped/expired + prunes dangling images & build cache, spares live containers
const pruneRemoved: string[] = []
let imgPruned = false
let cachePruned = false
const prunePcts = [86.5, 79.0]
let pruneIdx = 0
const pruneResult = await reclaimIfDiskHigh(
  resolveConfig({ dataDir: join(fixture, 'reclaim-prune') }),
  undefined,
  {
    getDiskUsedPercent: () => prunePcts[Math.min(pruneIdx++, prunePcts.length - 1)],
    list: async () => [
      { name: 'dsh-sb-live', state: 'running', createdAt: now, expiresAt: now + 60_000, rwSizeBytes: 5000 },
      { name: 'dsh-sb-stopped', state: 'exited', createdAt: now, expiresAt: now + 60_000, rwSizeBytes: 100 },
      { name: 'dsh-sb-expired', state: 'running', createdAt: now - 10_000, expiresAt: now - 1000, rwSizeBytes: 100 },
    ],
    remove: async (container) => { pruneRemoved.push(container); return true },
    pruneImages: async () => { imgPruned = true; return true },
    pruneBuildCache: async () => { cachePruned = true; return true },
    now: () => now,
  },
)
assert.strictEqual(pruneResult.triggered, true)
assert.strictEqual(pruneResult.tier, 'prune')
assert.deepStrictEqual(pruneRemoved, ['dsh-sb-stopped', 'dsh-sb-expired'])
assert.deepStrictEqual(pruneResult.prunedStopped, ['dsh-sb-stopped', 'dsh-sb-expired'])
assert.strictEqual(imgPruned, true)
assert.strictEqual(cachePruned, true)
assert.strictEqual(pruneResult.prunedImages, true)
assert.strictEqual(pruneResult.prunedBuildCache, true)
assert.strictEqual(pruneResult.afterUsedPercent, 79.0)

// Tier 2 (90..94.9%): prunes first, then evicts largest/oldest one at a time until < 82% target
const evictRemoved: string[] = []
const evictPcts = [92.0, 91.0, 81.5]
let evictIdx = 0
const evictResult = await reclaimIfDiskHigh(
  resolveConfig({ dataDir: join(fixture, 'reclaim-evict') }),
  undefined,
  {
    getDiskUsedPercent: () => evictPcts[Math.min(evictIdx++, evictPcts.length - 1)],
    list: async () => [
      { name: 'dsh-sb-small', state: 'running', createdAt: now - 5_000, expiresAt: now + 60_000, rwSizeBytes: 50 },
      { name: 'dsh-sb-huge', state: 'running', createdAt: now - 1_000, expiresAt: now + 60_000, rwSizeBytes: 50_000 },
      { name: 'dsh-sb-dead', state: 'exited', createdAt: now - 1_000, expiresAt: now + 60_000, rwSizeBytes: 10 },
    ],
    remove: async (container) => { evictRemoved.push(container); return true },
    pruneImages: async () => true,
    pruneBuildCache: async () => true,
    now: () => now,
  },
)
assert.strictEqual(evictResult.triggered, true)
assert.strictEqual(evictResult.tier, 'evict')
assert.deepStrictEqual(evictResult.prunedStopped, ['dsh-sb-dead'])
assert.deepStrictEqual(evictRemoved, ['dsh-sb-dead', 'dsh-sb-huge'], 'spares dsh-sb-small once below target')
assert.strictEqual(evictResult.afterUsedPercent, 81.5)
const evictBanner = formatDiskPurgeBanner(evictResult)
assert.ok(evictBanner.includes('92.0%') && evictBanner.includes('dsh-sb-huge') && evictBanner.includes('81.5%'))

// Tier 2 when Tier 1 prune alone drops below target: spares all live containers
const sparedRemoved: string[] = []
const sparedPcts = [91.5, 80.2]
let sparedIdx = 0
const sparedResult = await reclaimIfDiskHigh(
  resolveConfig({ dataDir: join(fixture, 'reclaim-spared') }),
  undefined,
  {
    getDiskUsedPercent: () => sparedPcts[Math.min(sparedIdx++, sparedPcts.length - 1)],
    list: async () => [
      { name: 'dsh-sb-live', state: 'running', createdAt: now, expiresAt: now + 60_000, rwSizeBytes: 50_000 },
    ],
    remove: async (container) => { sparedRemoved.push(container); return true },
    pruneImages: async () => true,
    pruneBuildCache: async () => true,
    now: () => now,
  },
)
assert.strictEqual(sparedResult.tier, 'evict')
assert.deepStrictEqual(sparedRemoved, [], 'zero live containers evicted when prune drops below target')
assert.strictEqual(sparedResult.afterUsedPercent, 80.2)

// Tier 3 (>= 95%): nuclear purge removes all managed containers even when one fails
const removedNames: string[] = []
const overPcts = [96.3, 61.5]
let pctIdx = 0
const overResult = await nukeIfDiskFull(
  resolveConfig({ dataDir: join(fixture, 'nuke-over') }),
  undefined,
  {
    getDiskUsedPercent: () => overPcts[Math.min(pctIdx++, overPcts.length - 1)],
    list: async () => [
      { name: 'dsh-sb-one', state: 'running', createdAt: now, expiresAt: now + 60_000 },
      { name: 'dsh-sb-two', state: 'running', createdAt: now, expiresAt: now + 60_000 },
    ],
    remove: async (container) => {
      if (container === 'dsh-sb-two') throw new Error('busy lock')
      removedNames.push(container)
      return true
    },
    pruneImages: async () => true,
    pruneBuildCache: async () => true,
    now: () => now,
  },
)
assert.strictEqual(overResult.triggered, true)
assert.strictEqual(overResult.tier, 'nuke')
assert.strictEqual(overResult.usedPercent, 96.3)
assert.strictEqual(overResult.afterUsedPercent, 61.5)
assert.deepStrictEqual(removedNames, ['dsh-sb-one'])
assert.deepStrictEqual(overResult.removed, ['dsh-sb-one'])
assert.strictEqual(overResult.failed.length, 1)
assert.strictEqual(overResult.failed[0].container, 'dsh-sb-two')
const banner = formatDiskPurgeBanner(overResult)
assert.ok(banner.includes('96.3%') && banner.includes('dsh-sb-one') && banner.includes('dsh-sb-two') && banner.includes('61.5%'))
const guide = guideText(30)
assert.ok(guide.includes('85%') && guide.includes('90%') && guide.includes('95%'), 'guide documents tiered reclaim')

// reclaim must re-read state.json before persisting removals so concurrent creates are not lost
const raceDir = join(fixture, 'reclaim-race')
mkdirSync(raceDir, { recursive: true })
const raceStatePath = join(raceDir, 'state.json')
const raceNow = Date.now()
writeFileSync(raceStatePath, JSON.stringify({
  containers: {
    'dsh-sb-victim': { createdAt: raceNow, expiresAt: raceNow + 60_000, memoryMb: 512 },
  },
}))
await reclaimIfDiskHigh(
  resolveConfig({ dataDir: raceDir }),
  undefined,
  {
    getDiskUsedPercent: () => 96.0,
    list: async () => [{ name: 'dsh-sb-victim', state: 'running', createdAt: raceNow, expiresAt: raceNow + 60_000 }],
    remove: async () => {
      // Simulate another tool call creating a container while removal is in flight.
      writeFileSync(raceStatePath, JSON.stringify({
        containers: {
          'dsh-sb-victim': { createdAt: raceNow, expiresAt: raceNow + 60_000, memoryMb: 512 },
          'dsh-sb-newcomer': { createdAt: raceNow, expiresAt: raceNow + 60_000, memoryMb: 256 },
        },
      }))
      return true
    },
    pruneImages: async () => true,
    pruneBuildCache: async () => true,
    now: () => raceNow,
  },
)
const raceAfter = JSON.parse(readFileSync(raceStatePath, 'utf8')) as { containers: Record<string, unknown> }
assert.strictEqual('dsh-sb-victim' in raceAfter.containers, false, 'removed container is deleted from state')
assert.strictEqual('dsh-sb-newcomer' in raceAfter.containers, true, 'concurrently created container survives reclaim state write')

// Tier 1 must spare paused/restarting/created/unknown/omitted states (only exited/stopped/dead are stopped).
const unknownStateRemoved: string[] = []
await reclaimIfDiskHigh(
  resolveConfig({ dataDir: join(fixture, 'reclaim-states') }),
  undefined,
  {
    getDiskUsedPercent: () => 86.0,
    list: async () => [
      { name: 'dsh-sb-paused', state: 'paused', createdAt: now, expiresAt: now + 60_000 },
      { name: 'dsh-sb-restarting', state: 'restarting', createdAt: now, expiresAt: now + 60_000 },
      { name: 'dsh-sb-created', state: 'created', createdAt: now, expiresAt: now + 60_000 },
      { name: 'dsh-sb-empty', state: '', createdAt: now, expiresAt: now + 60_000 },
      { name: 'dsh-sb-omitted', createdAt: now, expiresAt: now + 60_000 },
      { name: 'dsh-sb-exited', state: 'exited', createdAt: now, expiresAt: now + 60_000 },
      { name: 'dsh-sb-stopped', state: 'stopped', createdAt: now, expiresAt: now + 60_000 },
    ],
    remove: async (container) => { unknownStateRemoved.push(container); return true },
    pruneImages: async () => false,
    pruneBuildCache: async () => false,
    now: () => now,
  },
)
assert.deepStrictEqual(unknownStateRemoved, ['dsh-sb-exited', 'dsh-sb-stopped'])

// list() failure during reclaim must be surfaced in result.failed, never silently ignored.
const listFailResult = await reclaimIfDiskHigh(
  resolveConfig({ dataDir: join(fixture, 'reclaim-list-fail') }),
  undefined,
  {
    getDiskUsedPercent: () => 96.0,
    list: async () => { throw new Error('storage lock busy') },
    pruneImages: async () => false,
    pruneBuildCache: async () => false,
  },
)
assert.strictEqual(listFailResult.failed.length, 1)
assert.ok(listFailResult.failed[0].error.includes('storage lock busy'))

// statfs error must not crash reclaim.
const statfsFailResult = await reclaimIfDiskHigh(
  resolveConfig({ dataDir: join(fixture, 'reclaim-statfs-fail') }),
  undefined,
  {
    getDiskUsedPercent: () => { throw new Error('ENOENT') },
  },
)
assert.strictEqual(statfsFailResult.triggered, false)
assert.strictEqual(statfsFailResult.tier, 'none')

// Banner handles nuke of stopped-only containers and writesBlocked messaging.
const stoppedOnlyNukeBanner = formatDiskPurgeBanner({
  triggered: true,
  tier: 'nuke',
  usedPercent: 95.5,
  afterUsedPercent: 93.0,
  thresholdPercent: 95,
  prunedStopped: ['dsh-sb-old'],
  prunedImages: false,
  prunedBuildCache: false,
  removed: ['dsh-sb-old'],
  failed: [],
  writesBlocked: true,
  text: '',
})
assert.ok(stoppedOnlyNukeBanner.includes('No live managed containers remained'), 'nuke banner clarifies stopped-only removal')
assert.ok(stoppedOnlyNukeBanner.includes('Writes remain blocked'), 'banner warns when writes remain blocked')

// ── indefinite image retention, Podman 5.7 tags, and auto last-used tracking ─
assert.ok(!IMAGE_PRUNE_ARGS.includes('-a') && !IMAGE_PRUNE_ARGS.includes('--all'), 'image prune must keep tagged images indefinitely')
assert.ok(!BUILD_CACHE_PRUNE_ARGS.includes('-a') && !BUILD_CACHE_PRUNE_ARGS.includes('--all'), 'build-cache prune must keep tagged images indefinitely')
assert.deepStrictEqual([...FORCE_RM_ARGS], ['rm', '-f', '-t', '0'], 'Podman 5.x requires separate -f and -t <sec> flags (not -tf)')
assert.strictEqual(formatSystemdOnActive(1_800_000), '1800s', '30m TTL formats as 1800s, not 1800000 seconds')
assert.strictEqual(formatSystemdOnActive(0), '1s')
assert.strictEqual(formatSystemdOnActive(1500), '2s')

assert.deepStrictEqual(
  parseImageTags({ RepoTags: null, Names: ['docker.io/library/debian:bookworm-slim'] }),
  ['docker.io/library/debian:bookworm-slim'],
  'falls back to Names when Podman 5.7 sets RepoTags to null',
)
assert.deepStrictEqual(
  parseImageTags({
    RepoTags: ['localhost/audit:1', '<none>:<none>'],
    Names: ['localhost/audit:1', 'localhost/audit:latest', ''],
  }),
  ['localhost/audit:1', 'localhost/audit:latest'],
  'deduplicates tags and strips empty / <none>:<none> entries',
)
assert.deepStrictEqual(parseImageTags({ RepoTags: null, Names: null }), [])

const fullId = 'e50d940e9d2c4d81e5b3506b2ed87bfc7e91267b36ff016eb4b4cb21c39a3331'
assert.strictEqual(normalizeImageId(`sha256:${fullId.toUpperCase()}`), fullId)
assert.strictEqual(normalizeImageId('e50d940e9d2c'), 'e50d940e9d2c')
assert.strictEqual(normalizeImageId('--all'), undefined)
assert.strictEqual(normalizeImageId('alpine:3.21'), undefined)
assert.strictEqual(isValidImageId(`sha256:${fullId}`), true)
assert.strictEqual(isValidImageId('e50d940e9d2c'), true)
assert.strictEqual(isValidImageId('-f'), false)
assert.strictEqual(isValidImageId('all'), false)
assert.strictEqual(isValidImageId('abc123'), false)

let imgState = recordImageUsedInState({ containers: {} }, `sha256:${fullId}`, ['docker.io/library/alpine:3.21'], 1_700_000_000_000)
assert.strictEqual(resolveImageLastUsedAt(imgState, fullId, []), 1_700_000_000_000)
assert.strictEqual(resolveImageLastUsedAt(imgState, undefined, ['docker.io/library/alpine:3.21']), 1_700_000_000_000)
assert.strictEqual(resolveImageLastUsedAt(imgState, '000000000000', ['docker.io/library/unknown:latest']), null)
// Older timestamp never overwrites a newer lastUsedAt.
imgState = recordImageUsedInState(imgState, fullId, ['alpine:3.21'], 1_600_000_000_000)
assert.strictEqual(resolveImageLastUsedAt(imgState, fullId, []), 1_700_000_000_000)
// Newer timestamp advances and preserves prior refs.
imgState = recordImageUsedInState(imgState, fullId, ['docker.io/library/alpine:latest'], 1_800_000_000_000)
assert.strictEqual(resolveImageLastUsedAt(imgState, fullId, []), 1_800_000_000_000)
assert.strictEqual(resolveImageLastUsedAt(imgState, undefined, ['docker.io/library/alpine:3.21']), 1_800_000_000_000)

// pruneLedger keeps image history indefinitely even when old containers are dropped.
const prunedWithImages = pruneLedger(
  {
    containers: {
      'dsh-sb-ancient': { createdAt: 1_000, expiresAt: 2_000, memoryMb: 256 },
    },
    images: imgState.images,
  },
  Date.now(),
)
assert.deepStrictEqual(prunedWithImages.containers, {})
assert.strictEqual(resolveImageLastUsedAt(prunedWithImages, fullId, []), 1_800_000_000_000)

const inventory = formatImageInventory([
  { Id: '1111111111111111111111111111111111111111111111111111111111111111', RepoTags: null, Names: ['docker.io/library/debian:bookworm-slim'], Size: 77_900_000, Containers: 0, Created: 1_797_552_000 },
  { Id: fullId, RepoTags: null, Names: ['docker.io/library/alpine:3.21'], Size: 8_090_000, Containers: 1, Created: 1_793_901_643 },
], prunedWithImages)
assert.strictEqual(inventory.length, 2)
assert.strictEqual(inventory[0].shortId, fullId.slice(0, 12), 'most recently used image sorts first')
assert.strictEqual(inventory[0].primaryRef, 'docker.io/library/alpine:3.21')
assert.strictEqual(inventory[0].lastUsedAt, 1_800_000_000_000)
assert.strictEqual(inventory[0].containers, 1)
assert.strictEqual(inventory[1].primaryRef, 'docker.io/library/debian:bookworm-slim')
assert.strictEqual(inventory[1].lastUsedAt, null)

// Settings API defense-in-depth same-origin checks.
assert.strictEqual(isAllowedImageRouteRequest({ method: 'GET', headers: { host: '127.0.0.1:3080' } }), true)
assert.strictEqual(isAllowedImageRouteRequest({ method: 'GET', headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' } }), false)
assert.strictEqual(isAllowedImageRouteRequest({ method: 'POST', headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' } }), true)
assert.strictEqual(isAllowedImageRouteRequest({ method: 'POST', headers: { host: '127.0.0.1:3080', origin: 'https://evil.example' } }), false)

// apply() keeps periodic sweep timer alive until effect disposal runs.
const origSetInterval = globalThis.setInterval
const origClearInterval = globalThis.clearInterval
let clearedOnBoot = 0
const fakeTimer = { unref() {} } as unknown as ReturnType<typeof setInterval>
globalThis.setInterval = (() => fakeTimer) as unknown as typeof setInterval
globalThis.clearInterval = (() => { clearedOnBoot += 1 }) as unknown as typeof clearInterval
try {
  apply(
    {
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {} },
      effect: (fn: () => (() => void) | void) => fn(),
    } as unknown as Parameters<typeof apply>[0],
    { warmPull: false, containerCLI: '/nonexistent/podman-selfcheck', dataDir: join(fixture, 'sweep-effect') },
  )
  assert.strictEqual(clearedOnBoot, 0, 'periodic sweep interval must not be cleared immediately during apply()')
} finally {
  globalThis.setInterval = origSetInterval
  globalThis.clearInterval = origClearInterval
}


// ── security: resource caps and output bounds (audit run-1) ─────────────────
import { clampResources, truncateIo } from './index.ts'
assert.deepStrictEqual(clampResources({}, 8, 16 * 1024 ** 3), { cpus: 2, memoryMb: 2048 })
assert.deepStrictEqual(clampResources({ cpus: 64, memoryMb: 999999 }, 4, 4 * 1024 ** 3), { cpus: 4, memoryMb: 2048 })
assert.deepStrictEqual(clampResources({ cpus: 1, memoryMb: 1024 }, 8, 64 * 1024 ** 3), { cpus: 1, memoryMb: 1024 })
const small = 'abc'
assert.strictEqual(truncateIo(small), small)
const huge = 'x'.repeat(20_000)
const cut = truncateIo(huge)
assert.ok(cut.length < 6_000 && cut.includes('…truncated'), 'oversized output is head/tail cut with a marker')
assert.ok(cut.startsWith('x'.repeat(4096).slice(0, 100)))

// ── recipes: shipped, listed, caveman, and safe ─────────────────────────────
const mandated = ['kde-plasma', 'node-pnpm', 'flatpak-flathub', 'dev-basics', 'python-uv', 'rust', 'go', 'browsers', 'sshd', 'tmux-sessions']
const index = recipeIndex()
for (const recipe of mandated) {
  const text = loadRecipe(recipe)
  assert.ok(typeof text === 'string' && text.length > 200, `recipe ${recipe} must exist`)
  const entry = index.find((r) => r.id === recipe)
  assert.ok(entry !== undefined, `recipe ${recipe} must appear in the index`)
  assert.notStrictEqual(entry.title, recipe, `recipe ${recipe} index title must be more descriptive than bare id`)
  assert.ok(text.includes('# '), `recipe ${recipe} needs section headers`)
  assert.ok(text.includes('```'), `recipe ${recipe} needs command blocks`)
  assert.ok(!text.includes('--privileged') && !text.includes('docker.sock'), `recipe ${recipe} stays rootless-safe`)
}
const recipeDir = join(import.meta.dirname, 'recipes')
for (const file of readdirSync(recipeDir)) {
  assert.ok(file.endsWith('.md'), `recipes dir holds only markdown: ${file}`)
  assert.ok(index.some((r) => r.id === file.replace(/\.md$/u, '')), `recipe file ${file} is indexed`)
}
assert.ok(typeof loadRecipe('nope') === 'undefined')

// ── packaging: what `dsh plugin add` mounts ─────────────────────────────────
const manifest = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8')) as {
  name: string
  files: string[]
  dependencies: Record<string, string>
  peerDependencies?: Record<string, string>
  exports?: Record<string, unknown>
  dsh?: { bundle?: { patch?: string }; client?: { platform?: string; inject?: string[] } }
}
assert.strictEqual(manifest.name, 'dsh-podman-sb', 'package name is the module row reference')
const patchRel = manifest.dsh?.bundle?.patch
assert(typeof patchRel === 'string' && patchRel.length > 0, 'package.json must declare dsh.bundle.patch')
const patch = readFileSync(join(import.meta.dirname, patchRel), 'utf8')
for (const shipped of [patchRel.replace(/^\.\//u, ''), 'lib/index.js', 'client.js', 'recipes', 'README.md', 'LICENSE']) {
  assert((manifest.files as string[]).includes(shipped), `files must ship ${shipped}`)
}
assert.strictEqual(manifest.exports?.['./client'], './client.js', 'exports must expose ./client')
assert.strictEqual(manifest.dsh?.client?.platform, 'web', 'dsh.client.platform must be web')
assert.ok(manifest.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-settings'), 'dsh.client injects ui-settings')
assert.ok(manifest.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-slots'), 'dsh.client injects ui-slots')

// ── browser client module registers settings.section and cleans up styles ───
const clientSource = readFileSync(join(import.meta.dirname, 'client.js'), 'utf8')
let loadedClient: { id: string; factory: (req: (id: string) => unknown) => { inject: string[]; apply: (ctx: unknown) => void } } | undefined
const appendedTags: Array<{ dataset: Record<string, string>; textContent: string; removed: boolean; remove(): void }> = []
runInNewContext(clientSource, {
  window: {
    __ModuleLoader__: {
      load(entry: typeof loadedClient) { loadedClient = entry },
    },
  },
  document: {
    createElement() {
      const tag = { dataset: {} as Record<string, string>, textContent: '', removed: false, remove() { tag.removed = true } }
      return tag
    },
    head: {
      appendChild(tag: (typeof appendedTags)[number]) { appendedTags.push(tag) },
    },
  },
  fetch: async () => ({ ok: true, json: async () => ({ images: [], disk: { usedPercent: 0, totalBytes: 0, freeBytes: 0, thresholds: {} }, now: 0 }) }),
  Date,
  Math,
  Intl,
  Object,
  Array,
  String,
  Number,
  Error,
  JSON,
})
assert.ok(loadedClient !== undefined, 'client.js registers through window.__ModuleLoader__.load')
assert.strictEqual(loadedClient.id, 'dsh-podman-sb')
const clientMod = loadedClient.factory((id) => {
  assert.strictEqual(id, 'react')
  return {
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
    useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn: unknown) => fn,
  }
})
assert.deepStrictEqual([...clientMod.inject], ['slots'])
const clientCleanups: Array<() => void> = []
const slotRegs: Array<{ name: string; id: string; order: number; label: string }> = []
clientMod.apply({
  effect(fn: () => (() => void) | void) {
    const dispose = fn()
    if (typeof dispose === 'function') clientCleanups.push(dispose)
  },
  slots: {
    inject(name: string, fn: () => unknown) {
      assert.strictEqual(name, 'settings.section')
      fn()
    },
    register(opts: (typeof slotRegs)[number], render: () => unknown) {
      slotRegs.push(opts)
      const tree = render()
      assert.ok(tree !== null && tree !== undefined, 'settings component renders initial state')
    },
  },
})
assert.strictEqual(slotRegs.length, 1)
assert.strictEqual(slotRegs[0].name, 'settings.section')
assert.strictEqual(slotRegs[0].id, 'podman-sb')
assert.strictEqual(appendedTags.length, 1)
assert.strictEqual(appendedTags[0].dataset.plugin, 'dsh-podman-sb')
for (const cleanup of clientCleanups) cleanup()
assert.strictEqual(appendedTags[0].removed, true, 'disposing client plugin removes its style element')
assert(patch.includes(`name: '${manifest.name}'`), 'bundle layer must reference the module by package name')
assert(!patch.includes('./index.ts'), 'bundle layer must not reference source paths')
const DSH_RUNTIME = '0.3.0-rc.2'
for (const dep of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools', '@deepseek-ai/cordis', '@deepseek-ai/dsh-util-values']) {
  assert.ok(manifest.dependencies[dep], `runtime import ${dep} must be a dependency`)
  assert.ok(!/[~^]/u.test(manifest.dependencies[dep]), `dependency ${dep} must be exact-pinned (no drift for git installs)`)
  assert.ok((manifest.peerDependencies ?? {})[dep], `peer declaration ${dep} engages the dsh compatibility gate`)
}
for (const dep of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-util-values']) {
  assert.strictEqual(manifest.dependencies[dep], DSH_RUNTIME, `dependency ${dep} tracks the supported DSH runtime`)
  assert.ok(
    semver.satisfies(DSH_RUNTIME, manifest.peerDependencies![dep], { includePrerelease: true }),
    `peer ${dep} ${manifest.peerDependencies![dep]} must accept DSH ${DSH_RUNTIME}`,
  )
}

// ── README opens with the install one-liner ─────────────────────────────────
const readmeFirstLine = readFileSync(join(import.meta.dirname, 'README.md'), 'utf8').split('\n', 1)[0]
assert.strictEqual(
  readmeFirstLine,
  'dsh plugin add "github:anthony1x6000/dsh-podman-sb#main"',
  'README line 1 must be the install one-liner',
)

// ── the committed build artifact is what profiles load ──────────────────────
const built = await import('./lib/index.js') as typeof import('./index.ts')
assert.strictEqual(built.name, name, 'built artifact must export the plugin name')
assert.strictEqual(typeof built.apply, 'function', 'built artifact must export apply')
assert.strictEqual(built.humanBytes(2048), '2.0 KiB')
assert.strictEqual(built.timerUnitBase('dsh-sb-box'), timerUnitBase('dsh-sb-box'))
assert.strictEqual(built.normalizePsName(['dsh-sb-box']), 'dsh-sb-box')
assert.strictEqual(built.resolveImage('alpine'), CATALOG.alpine.image)
assert.strictEqual(built.isPodmanSandboxFailure('podman ps', 'chmod /run/user/1000/libpod: read-only file system'), true)
assert.strictEqual(typeof built.applyHardenedPreset, 'function')
assert.strictEqual(typeof built.buildBuildArgs, 'function')
assert.strictEqual(built.DEFAULT_DISK_NUKE_PERCENT, 95)
assert.strictEqual(built.DEFAULT_DISK_EVICT_PERCENT, 90)
assert.strictEqual(built.DEFAULT_DISK_PRUNE_PERCENT, 85)
assert.strictEqual(typeof built.reclaimIfDiskHigh, 'function')
assert.strictEqual(typeof built.diskReclaimTier, 'function')
assert.strictEqual(typeof built.sortEvictionCandidates, 'function')
assert.strictEqual(typeof built.nukeIfDiskFull, 'function')
assert.strictEqual(typeof built.effectiveExpiresAt, 'function')
assert.strictEqual(built.diskUsedPercent(100, 10), 90)
rmSync(fixture, { recursive: true, force: true })
console.log('podman-sb selfcheck: ok')
