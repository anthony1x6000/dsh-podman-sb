/**
 * Rootless Podman sandboxes for DeepSeek Harness agents.
 *
 * Model-facing `podman_*` tools over the `ctx.tools` registry: create
 * throwaway distro containers from a small go-to catalog (or any image ref —
 * ghcr, quay, whatever), run one-shot commands, keep tmux sessions alive in
 * the container, copy files, and read host resources before provisioning.
 *
 * Lifecycle: every container gets a TTL label + a state record + a transient
 * `systemd --user` kill timer, so expiry survives a DSH crash — sweep() at
 * boot and on mutating tool calls re-arms lost timers and removes overdue
 * containers. Default 30 minutes, hard cap 24 hours from creation.
 *
 * Storage: no per-container storage quota ceiling and no fixed GiB floor.
 * Tiered reclamation protects the host without unnecessary collateral damage:
 * warn at 80%, prune stopped/expired containers + dangling images + build
 * cache at 85%, evict live managed containers largest/oldest first down to
 * <82% at 90%, and nuclear-purge all managed containers at 95%.
 *
 * Rootless-safe by construction: no `--privileged`, no host docker socket,
 * published ports loopback-only, host mounts under $HOME or the workspace
 * only. Agents never see an escape hatch because there is none.
 *
 * Premade recipes (KDE Plasma for dsh-cu, Node LTS + pnpm, flatpak/flathub,
 * dev basics, python+uv, rust, go, browsers, sshd, tmux sessions) live in
 * `recipes/` and surface through the `podman_guide` tool, caveman voice.
 *
 * Install: `dsh plugin add "github:anthony1x6000/dsh-podman-sb#main"`.
 *
 * @module dsh-podman-sb
 */
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statfsSync, writeFileSync } from 'node:fs'
import { homedir, cpus as osCpus, loadavg } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:net'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'podman-sb'

/** The tool registry every `podman_*` tool registers into, plus the prompt seam. */
export const inject = ['tools', 'systemPrompt']

/** Every container this plugin manages carries this name prefix. */
export const PREFIX = 'dsh-sb-'

/** Label namespace stamped on managed containers. */
export const LABEL_MANAGED = 'dsh-podman-sb.managed'
const LABEL = {
  managed: LABEL_MANAGED,
  createdAt: 'dsh-podman-sb.created-at',
  expiresAt: 'dsh-podman-sb.expires-at',
  desktop: 'dsh-podman-sb.desktop',
  vncPort: 'dsh-podman-sb.vnc-port',
  novncPort: 'dsh-podman-sb.novnc-port',
  token: 'dsh-podman-sb.token',
} as const

/** Default container lifetime when the agent sets none. */
export const DEFAULT_TTL_MINUTES = 30

/** Hard lifetime cap from creation, no matter how often the agent extends. */
export const MAX_TTL_MINUTES = 24 * 60

/** Default storage usage percentage that warns in host snapshots. */
export const DEFAULT_DISK_WARN_PERCENT = 80

/** Default hysteresis target percentage where Tier 2 eviction stops. */
export const DEFAULT_DISK_TARGET_PERCENT = 82

/** Default storage usage percentage that triggers Tier 1 zero-data-loss prune. */
export const DEFAULT_DISK_PRUNE_PERCENT = 85

/** Default storage usage percentage that triggers Tier 2 largest/oldest eviction. */
export const DEFAULT_DISK_EVICT_PERCENT = 90

/** Default storage usage percentage that triggers Tier 3 nuclear cleanup. */
export const DEFAULT_DISK_NUKE_PERCENT = 95

/** Tier 1 image prune args: dangling untagged images only — never `-a`/`--all`. */
export const IMAGE_PRUNE_ARGS = ['image', 'prune', '-f'] as const

/** Tier 1 build-cache prune args: persistent `--mount=type=cache` only — never `-a`/`--all`. */
export const BUILD_CACHE_PRUNE_ARGS = ['image', 'prune', '-f', '--build-cache'] as const

/** Force-removal args for Podman 5.x (`-tf` is misparsed as `-t f`). */
export const FORCE_RM_ARGS = ['rm', '-f', '-t', '0'] as const

/** Format a millisecond countdown as a systemd `--on-active` duration (explicit seconds). */
export function formatSystemdOnActive(remainingMs: number): string {
  const safeMs = Number.isFinite(remainingMs) ? remainingMs : 0
  return `${Math.max(1, Math.ceil(safeMs / 1000))}s`
}

/** Route prefix for the Podman Settings UI API (authenticated Web GUI peers). */
const SETTINGS_API_PREFIX = '/api/dsh-podman-sb'

/** Max JSON body accepted by settings POST routes. */
const MAX_SETTINGS_BODY_BYTES = 16 * 1024

/** First host port tried for a desktop container's VNC publish. */
export const VNC_PORT_BASE = 5901

/** First host port tried for a desktop container's noVNC publish. */
export const NOVNC_PORT_BASE = 6081

/** How many ports past the base the allocator walks before giving up. */
const PORT_SPAN = 60

/** Go-to image catalog. Aliases resolve on create; any full ref also works. */
export interface CatalogEntry {
  /** Fully qualified image reference pulled on demand. */
  image: string
  /** One-line pitch the guide shows. */
  tagline: string
  /** True when the entry is a sane desktop base (KDE, flatpak). */
  desktop: boolean
  /** Warmed at plugin boot when `warmPull` is on. */
  warm: boolean
}

export const CATALOG: Record<string, CatalogEntry> = {
  alpine: {
    image: 'docker.io/library/alpine:3.21',
    tagline: '5 MB cli default. apk. fast pull, tiny everything.',
    desktop: false,
    warm: true,
  },
  debian: {
    image: 'docker.io/library/debian:bookworm-slim',
    tagline: 'apt, desktop default. best base for KDE + flatpak.',
    desktop: true,
    warm: true,
  },
  ubuntu: {
    image: 'docker.io/library/ubuntu:24.04',
    tagline: 'apt, familiar, widest docs.',
    desktop: true,
    warm: false,
  },
  fedora: {
    image: 'docker.io/library/fedora:41',
    tagline: 'dnf, fresh packages, podman-native.',
    desktop: true,
    warm: false,
  },
  arch: {
    image: 'docker.io/library/archlinux:base',
    tagline: 'pacman, rolling, KDE-native.',
    desktop: true,
    warm: false,
  },
  opensuse: {
    image: 'registry.opensuse.org/opensuse/tumbleweed:latest',
    tagline: 'zypper, KDE-friendly alternative.',
    desktop: true,
    warm: false,
  },
}

/** Plugin config, every field optional (patch-row `config:` values). */
export interface Config {
  /** Container CLI binary. Default `podman`. */
  containerCLI?: string
  /** Default TTL minutes for new containers. Default 30. */
  defaultTtlMinutes?: number
  /** Warm-pull the two default catalog images at boot. Default true. */
  warmPull?: boolean
  /** State dir holding the TTL ledger. Default `~/.local/share/dsh-podman-sb`. */
  dataDir?: string
  /** Max concurrent managed sandboxes. Default 8 (audit run-1: unbounded creates). */
  maxContainers?: number
  /** Default CPU limit applied when the agent sets none. Default 2. */
  defaultCpus?: number
  /** Default memory limit (MB) applied when the agent sets none. Default 2048. */
  defaultMemoryMb?: number
  /** Disk usage percentage (1..100) that emits warnings in host snapshots. Default 80. */
  diskWarnPercent?: number
  /** Hysteresis target percentage (1..100) where Tier 2 eviction stops. Default 82. */
  diskTargetPercent?: number
  /** Disk usage percentage (1..100) that triggers Tier 1 prune (stopped/expired + dangling images + build cache). Default 85. */
  diskPrunePercent?: number
  /** Disk usage percentage (1..100) that triggers Tier 2 largest/oldest container eviction. Default 90. */
  diskEvictPercent?: number
  /** Disk usage percentage (1..100) that triggers Tier 3 nuclear cleanup of all managed containers. Default 95. */
  diskNukePercent?: number
}

/** Resolved options the runtime helpers use. */
export interface Options {
  containerCLI: string
  defaultTtlMinutes: number
  warmPull: boolean
  dataDir: string
  maxContainers: number
  defaultCpus: number
  defaultMemoryMb: number
  diskWarnPercent: number
  diskTargetPercent: number
  diskPrunePercent: number
  diskEvictPercent: number
  diskNukePercent: number
}

/** Project config onto fully-defaulted options. */
export function resolveConfig(config: Config = {}): Options {
  const ttl = config.defaultTtlMinutes
  const validPct = (value: number | undefined, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 100
      ? value
      : fallback
  const diskNukePercent = validPct(config.diskNukePercent, DEFAULT_DISK_NUKE_PERCENT)
  const diskEvictPercent = Math.min(diskNukePercent, validPct(config.diskEvictPercent, DEFAULT_DISK_EVICT_PERCENT))
  const diskPrunePercent = Math.min(diskEvictPercent, validPct(config.diskPrunePercent, DEFAULT_DISK_PRUNE_PERCENT))
  const diskTargetPercent = Math.min(diskPrunePercent, diskEvictPercent, validPct(config.diskTargetPercent, DEFAULT_DISK_TARGET_PERCENT))
  const diskWarnPercent = Math.min(diskPrunePercent, validPct(config.diskWarnPercent, DEFAULT_DISK_WARN_PERCENT))
  return {
    containerCLI: config.containerCLI ?? 'podman',
    defaultTtlMinutes: typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0
      ? Math.min(ttl, MAX_TTL_MINUTES)
      : DEFAULT_TTL_MINUTES,
    warmPull: config.warmPull ?? true,
    dataDir: config.dataDir ?? join(homedir(), '.local/share/dsh-podman-sb'),
    maxContainers: Math.max(1, Math.floor(config.maxContainers ?? 8)),
    defaultCpus: Math.max(1, config.defaultCpus ?? 2),
    defaultMemoryMb: Math.max(256, Math.floor(config.defaultMemoryMb ?? 2048)),
    diskWarnPercent,
    diskTargetPercent,
    diskPrunePercent,
    diskEvictPercent,
    diskNukePercent,
  }
}

/** Plugin failure with a machine-routable code. */
export class PodmanSbError extends Error {
  readonly code: string
  constructor(message: string, code = 'PODMAN_SB_ERROR') {
    super(message)
    this.name = 'PodmanSbError'
    this.code = code
  }
}

// ── pure helpers ────────────────────────────────────────────────────────────

/**
 * Resolve an image argument: catalog alias or full reference.
 * @param ref - alias like `alpine`, or `ghcr.io/owner/img:tag`.
 * @returns the fully qualified image reference.
 * @throws PodmanSbError on junk input (empty, spaces, bare word).
 */
export function resolveImage(ref: string): string {
  const trimmed = ref.trim()
  if (trimmed.length === 0) throw new PodmanSbError('image reference is empty')
  if (/\s/u.test(trimmed)) throw new PodmanSbError(`image reference has whitespace: ${trimmed}`)
  // Flag-shaped refs must never reach a podman argv option position (audit run-1).
  if (trimmed.startsWith('-') || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/u.test(trimmed)) {
    throw new PodmanSbError(`image reference "${trimmed}" is not a valid reference (flag-shaped or bad charset)`)
  }
  const alias = CATALOG[trimmed.toLowerCase()]
  if (alias !== undefined) return alias.image
  // A usable ref names a registry (`ghcr.io/x/y`) or a library image (`debian:tag`).
  if (trimmed.includes('/') || trimmed.includes(':')) return trimmed
  throw new PodmanSbError(
    `"${trimmed}" is neither a catalog alias (${Object.keys(CATALOG).join(', ')})`
    + ' nor an image reference (needs a registry host or a tag, e.g. ghcr.io/owner/img:tag)',
  )
}

/** /^[a-z0-9][a-z0-9-]{0,40}$/ after the prefix: podman-safe, systemd-safe. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/u

/**
 * Full container name from an agent-supplied name, or a random one.
 * @param container - optional bare name; prefixed by the plugin.
 * @returns `dsh-sb-<name>`, unique-ish auto name when omitted.
 * @throws PodmanSbError on unsafe names.
 */
export function containerName(container?: string): string {
  const bare = container?.trim()
  if (bare === undefined || bare.length === 0) return `${PREFIX}${randomBytes(4).toString('hex')}`
  if (!NAME_PATTERN.test(bare)) {
    throw new PodmanSbError(
      `container name "${bare}" must be lowercase letters, digits, dashes (max 41 chars)`,
    )
  }
  const full = PREFIX + bare
  if (full.length > 63) throw new PodmanSbError(`container name "${full}" exceeds 63 chars`)
  return full
}

/**
 * Normalize an agent-supplied container argument to a full managed name.
 * Accepts `box` and `dsh-sb-box`; rejects anything outside the plugin prefix.
 * @param container - agent-supplied name.
 * @returns the full `dsh-sb-*` name.
 * @throws PodmanSbError when the name is invalid or foreign.
 */
export function normalizeContainer(container: string): string {
  const bare = container.trim()
  if (bare.startsWith(PREFIX)) {
    if (!NAME_PATTERN.test(bare.slice(PREFIX.length))) {
      throw new PodmanSbError(`container name "${bare}" is not plugin-safe`)
    }
    return bare
  }
  return containerName(bare)
}

/**
 * Clamp a TTL: junk or missing becomes the default, the cap holds at 24h,
 * and an extension never pushes total life past creation + 24h.
 * @param now - decision time (epoch ms).
 * @param ttlMinutes - requested lifetime.
 * @param createdAtMs - creation time when extending an existing container.
 * @returns the clamped `{ expiresAt, ttlMinutes }`.
 */
export function clampExpiry(now: number, ttlMinutes: number, createdAtMs?: number): {
  expiresAt: number
  ttlMinutes: number
} {
  const requested = typeof ttlMinutes === 'number' && Number.isFinite(ttlMinutes) && ttlMinutes > 0
    ? ttlMinutes
    : DEFAULT_TTL_MINUTES
  const ttl = Math.min(requested, MAX_TTL_MINUTES)
  let expiresAt = now + ttl * 60_000
  if (typeof createdAtMs === 'number' && Number.isFinite(createdAtMs)) {
    expiresAt = Math.min(expiresAt, createdAtMs + MAX_TTL_MINUTES * 60_000)
  }
  return { expiresAt, ttlMinutes: Math.max(1, Math.round((expiresAt - now) / 60_000)) }
}

/** Milliseconds left on a TTL, floored at zero. */
export function remainingMs(expiresAt: number, now: number): number {
  return Math.max(0, expiresAt - now)
}

/**
 * Compact remaining-life text (`29m`, `23h10m`).
 * @param ms - remaining milliseconds.
 * @returns floor-rounded text.
 */
export function ttlText(ms: number): string {
  const totalMinutes = Math.floor(ms / 60_000)
  if (totalMinutes < 1) return `${Math.floor(ms / 1000)}s`
  if (totalMinutes < 60) return `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`
}

/**
 * podman emits `Names` as an array since v4; docker-style output uses a
 * scalar. Both normalize to one usable name or undefined (audit run-1:
 * a shape mismatch silently disabled the whole sweep layer).
 * @param names - the raw `Names` value of a `podman ps --format json` row.
 * @returns the first name when the shape is usable.
 */
export function normalizePsName(names: unknown): string | undefined {
  if (typeof names === 'string') return names.length > 0 ? names : undefined
  if (Array.isArray(names) && names.length > 0 && typeof names[0] === 'string') return names[0]
  return undefined
}

/**
 * Parse a label number: non-numeric or non-finite values fall back to 0 so
 * NaN can never slip past a comparison guard (audit run-1).
 */
export function labelNumber(value: string | undefined): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/**
 * Earliest enforceable expiry timestamp: respects both ledger and label
 * deadlines and enforces the hard 24h cap from creation even if `expires-at`
 * is missing or extended past creation + 24h.
 */
export function effectiveExpiresAt(
  ledgerCreatedAt: number | undefined,
  ledgerExpiresAt: number | undefined,
  rowCreatedAt: number | undefined,
  rowExpiresAt: number | undefined,
): number {
  const candidates: number[] = []
  for (const val of [ledgerExpiresAt, rowExpiresAt]) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) candidates.push(val)
  }
  for (const created of [ledgerCreatedAt, rowCreatedAt]) {
    if (typeof created === 'number' && Number.isFinite(created) && created > 0) {
      candidates.push(created + MAX_TTL_MINUTES * 60_000)
    }
  }
  return candidates.length > 0 ? Math.min(...candidates) : 0
}

/** Disk usage percentage from total and available bytes, rounded to 0.1% (0..100). */
export function diskUsedPercent(totalBytes: number, freeBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes)) return 0
  const used = Math.max(0, totalBytes - Math.max(0, freeBytes))
  return Math.min(100, Math.round((used / totalBytes) * 1000) / 10)
}

/** Reclamation tier triggered by container-storage disk usage. */
export type DiskReclaimTier = 'none' | 'prune' | 'evict' | 'nuke'

/** Classify disk usage percentage into a tiered reclamation action. */
export function diskReclaimTier(
  usedPercent: number,
  thresholds: Pick<Options, 'diskPrunePercent' | 'diskEvictPercent' | 'diskNukePercent'>,
): DiskReclaimTier {
  if (!Number.isFinite(usedPercent)) return 'none'
  if (usedPercent >= thresholds.diskNukePercent) return 'nuke'
  if (usedPercent >= thresholds.diskEvictPercent) return 'evict'
  if (usedPercent >= thresholds.diskPrunePercent) return 'prune'
  return 'none'
}

/** Parse writable layer size in bytes from a `podman ps -s --format json` row. */
export function parseRwSizeBytes(row: Record<string, unknown>): number {
  const size = row.Size
  if (typeof size === 'object' && size !== null) {
    const rw = (size as { rwSize?: unknown }).rwSize
    if (typeof rw === 'number' && Number.isFinite(rw) && rw >= 0) return rw
  }
  const scalar = row.SizeRw
  if (typeof scalar === 'number' && Number.isFinite(scalar) && scalar >= 0) return scalar
  return 0
}

/** Minimal managed container record used by tiered disk reclamation. */
export interface ReclaimCandidate {
  name: string
  state?: string
  createdAt: number
  expiresAt: number
  rwSizeBytes?: number
}

/**
 * Sort eviction candidates: largest writable layer first, then oldest
 * creation time, then name for deterministic tie-breaking.
 */
export function sortEvictionCandidates<T extends ReclaimCandidate>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    const sizeA = typeof a.rwSizeBytes === 'number' && Number.isFinite(a.rwSizeBytes) ? a.rwSizeBytes : 0
    const sizeB = typeof b.rwSizeBytes === 'number' && Number.isFinite(b.rwSizeBytes) ? b.rwSizeBytes : 0
    if (sizeA !== sizeB) return sizeB - sizeA
    const ageA = a.createdAt > 0 ? a.createdAt : Number.MAX_SAFE_INTEGER
    const ageB = b.createdAt > 0 ? b.createdAt : Number.MAX_SAFE_INTEGER
    if (ageA !== ageB) return ageA - ageB
    return a.name.localeCompare(b.name)
  })
}

/** True when disk usage percentage meets or exceeds the nuclear cleanup threshold. */
export function shouldNukeDisk(
  usedPercent: number,
  thresholdPercent: number = DEFAULT_DISK_NUKE_PERCENT,
): boolean {
  return Number.isFinite(usedPercent) && Number.isFinite(thresholdPercent)
    && thresholdPercent > 0 && usedPercent >= thresholdPercent
}

/** Outcome of a tiered disk-pressure check/reclamation pass. */
export interface DiskPurgeResult {
  readonly [key: string]: JsonValue
  triggered: boolean
  tier: DiskReclaimTier
  usedPercent: number
  afterUsedPercent: number
  thresholdPercent: number
  prunedStopped: string[]
  prunedImages: boolean
  prunedBuildCache: boolean
  removed: string[]
  failed: Array<{ container: string; error: string }>
  writesBlocked: boolean
  text: string
}

/** Format a human-readable banner describing a tiered disk reclamation pass. */
export function formatDiskPurgeBanner(purge: DiskPurgeResult): string {
  const label = purge.tier === 'nuke'
    ? 'CRITICAL DISK PRESSURE'
    : purge.tier === 'evict'
      ? 'HIGH DISK PRESSURE'
      : 'DISK PRESSURE'
  const parts = [
    `${label}: storage usage hit ${purge.usedPercent.toFixed(1)}% (>= ${purge.thresholdPercent}% ${purge.tier} threshold).`,
  ]
  const pruneNotes: string[] = []
  if (purge.prunedStopped.length > 0) pruneNotes.push(`${purge.prunedStopped.length} stopped/expired (${purge.prunedStopped.join(', ')})`)
  if (purge.prunedImages) pruneNotes.push('dangling images')
  if (purge.prunedBuildCache) pruneNotes.push('build cache')
  if (pruneNotes.length > 0) {
    parts.push(`Pruned: ${pruneNotes.join(', ')}.`)
  }
  const evicted = purge.removed.filter((name) => !purge.prunedStopped.includes(name))
  if (evicted.length > 0) {
    const verb = purge.tier === 'nuke' ? 'Nuclear cleanup removed' : 'Evicted'
    parts.push(`${verb} ${evicted.length} live managed container(s): ${evicted.join(', ')}.`)
  } else if (purge.tier === 'nuke') {
    parts.push('No live managed containers remained to remove.')
  }
  if (purge.failed.length > 0) {
    parts.push(`Failed to remove: ${purge.failed.map((f) => `${f.container} (${f.error})`).join('; ')}.`)
  }
  parts.push(`Disk usage after ${purge.tier}: ${purge.afterUsedPercent.toFixed(1)}%.`)
  if (purge.writesBlocked === true) {
    parts.push('Writes remain blocked until storage drops below the eviction threshold.')
  }
  return parts.join(' ')
}

/**
 * True when a ps row carries this install's ownership token. The prefix and
 * the managed label are forgeable by any same-user podman process; the token
 * file under the plugin data dir is not on that path (audit run-1).
 */
export function ownsRow(labels: Record<string, string>, token: string): boolean {
  return labels[LABEL.token] === token
}

/** Drop ledger entries whose container cannot exist anymore (audit run-1). */
export function pruneLedger(state: StateLedger, now: number): StateLedger {
  const graceMs = 3_600_000
  const containers: StateLedger['containers'] = {}
  for (const [name, entry] of Object.entries(state.containers)) {
    if (Number.isFinite(entry.createdAt) && entry.createdAt + MAX_TTL_MINUTES * 60_000 + graceMs < now) continue
    containers[name] = entry
  }
  return state.images !== undefined ? { containers, images: { ...state.images } } : { containers }
}

/** Automatic usage metadata persisted per cached image (never set manually by agents). */
export interface ImageUsageEntry {
  lastUsedAt: number
  refs?: string[]
}

/** Normalized local image row returned by the Settings UI API and `podman_images`. */
export interface LocalImageEntry {
  id: string
  shortId: string
  tags: string[]
  primaryRef: string
  sizeBytes: number
  containers: number
  createdAt: number | null
  lastUsedAt: number | null
}

const IMAGE_ID_RE = /^(?:sha256:)?([0-9a-f]{12,64})$/iu

/** Normalize a container image ID (strip optional `sha256:`, lowercase); undefined if invalid. */
export function normalizeImageId(id: unknown): string | undefined {
  if (typeof id !== 'string') return undefined
  const trimmed = id.trim()
  const match = IMAGE_ID_RE.exec(trimmed)
  return match === null ? undefined : match[1].toLowerCase()
}

/** Strict check for image IDs passed to destructive settings routes (rejects flags/wildcards). */
export function isValidImageId(id: unknown): id is string {
  return normalizeImageId(id) !== undefined
}

/**
 * Extract unique repo:tag strings from a `podman images --format json` row.
 * Podman 5.7+ reports `RepoTags: null` and places tags in `Names`.
 */
export function parseImageTags(row: Record<string, unknown>): string[] {
  const seen = new Set<string>()
  const pushList = (value: unknown): void => {
    if (!Array.isArray(value)) return
    for (const item of value) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed.length === 0 || trimmed === '<none>:<none>') continue
      seen.add(trimmed)
    }
  }
  pushList(row.RepoTags)
  pushList(row.Names)
  return [...seen]
}

/** Normalize an image tag/ref lookup key. */
function normalizeImageRef(ref: string): string {
  return ref.trim().toLowerCase()
}

/**
 * Return a new StateLedger recording automatic image usage at `nowMs`.
 * Keys by normalized image ID when known (else normalized ref) and never
 * moves `lastUsedAt` backwards.
 */
export function recordImageUsedInState(
  state: StateLedger,
  imageId: string | undefined,
  refs: readonly string[],
  nowMs: number,
): StateLedger {
  const cleanRefs = [...new Set(refs.map((r) => r.trim()).filter((r) => r.length > 0 && r !== '<none>:<none>'))]
  const normId = normalizeImageId(imageId)
  const key = normId !== undefined
    ? `id:${normId}`
    : cleanRefs.length > 0
      ? `ref:${normalizeImageRef(cleanRefs[0])}`
      : undefined
  if (key === undefined || !Number.isFinite(nowMs) || nowMs <= 0) return state
  const images: Record<string, ImageUsageEntry> = { ...(state.images ?? {}) }
  const prev = images[key]
  const mergedRefs = [...new Set([...(prev?.refs ?? []), ...cleanRefs])]
  const lastUsedAt = Math.max(prev?.lastUsedAt ?? 0, nowMs)
  images[key] = mergedRefs.length > 0 ? { lastUsedAt, refs: mergedRefs } : { lastUsedAt }
  return { ...state, images }
}

/** Resolve the newest recorded `lastUsedAt` for an image by ID or any tag/ref. */
export function resolveImageLastUsedAt(
  state: StateLedger,
  imageId: string | undefined,
  refs: readonly string[],
): number | null {
  const images = state.images
  if (images === undefined) return null
  const normId = normalizeImageId(imageId)
  const refKeys = new Set(refs.map(normalizeImageRef).filter((r) => r.length > 0))
  let best = 0
  for (const [key, entry] of Object.entries(images)) {
    if (!Number.isFinite(entry?.lastUsedAt) || entry.lastUsedAt <= 0) continue
    let matched = false
    if (normId !== undefined && key.startsWith('id:')) {
      const storedId = key.slice(3)
      if (storedId === normId || storedId.startsWith(normId) || normId.startsWith(storedId)) matched = true
    }
    if (!matched && key.startsWith('ref:') && refKeys.has(key.slice(4))) matched = true
    if (!matched && Array.isArray(entry.refs) && entry.refs.some((r) => refKeys.has(normalizeImageRef(r)))) {
      matched = true
    }
    if (matched && entry.lastUsedAt > best) best = entry.lastUsedAt
  }
  return best > 0 ? best : null
}

/** Remove ledger usage entries matching a deleted image ID or its tags. */
function removeImageFromState(state: StateLedger, imageId: string, refs: readonly string[]): StateLedger {
  if (state.images === undefined) return state
  const normId = normalizeImageId(imageId)
  const refKeys = new Set(refs.map(normalizeImageRef).filter((r) => r.length > 0))
  const nextImages: Record<string, ImageUsageEntry> = {}
  for (const [key, entry] of Object.entries(state.images)) {
    const idMatch = normId !== undefined && key.startsWith('id:') && (key.slice(3) === normId || key.slice(3).startsWith(normId) || normId.startsWith(key.slice(3)))
    const refMatch = key.startsWith('ref:') && refKeys.has(key.slice(4))
    if (!idMatch && !refMatch) nextImages[key] = entry
  }
  return { ...state, images: nextImages }
}

/** Convert `podman images --format json` rows into sorted {@link LocalImageEntry} records. */
export function formatImageInventory(
  rows: readonly Record<string, unknown>[],
  state: StateLedger,
): LocalImageEntry[] {
  const entries: LocalImageEntry[] = rows.map((row) => {
    const rawId = typeof row.Id === 'string' ? row.Id : ''
    const id = normalizeImageId(rawId) ?? rawId.replace(/^sha256:/iu, '')
    const shortId = id.slice(0, 12)
    const tags = parseImageTags(row)
    const primaryRef = tags[0] ?? '(untagged)'
    const sizeBytes = typeof row.Size === 'number' && Number.isFinite(row.Size) && row.Size >= 0 ? row.Size : 0
    const containers = typeof row.Containers === 'number' && Number.isFinite(row.Containers) && row.Containers > 0
      ? Math.floor(row.Containers)
      : 0
    let createdAt: number | null = null
    if (typeof row.Created === 'number' && Number.isFinite(row.Created) && row.Created > 0) {
      createdAt = row.Created > 1e12 ? row.Created : row.Created * 1000
    } else if (typeof row.CreatedAt === 'string') {
      const parsed = Date.parse(row.CreatedAt)
      if (Number.isFinite(parsed) && parsed > 0) createdAt = parsed
    }
    return {
      id,
      shortId,
      tags,
      primaryRef,
      sizeBytes,
      containers,
      createdAt,
      lastUsedAt: resolveImageLastUsedAt(state, id, tags),
    }
  })
  return entries.sort((a, b) => {
    const usedA = a.lastUsedAt ?? 0
    const usedB = b.lastUsedAt ?? 0
    if (usedA !== usedB) return usedB - usedA
    const createdA = a.createdAt ?? 0
    const createdB = b.createdAt ?? 0
    if (createdA !== createdB) return createdB - createdA
    return a.primaryRef.localeCompare(b.primaryRef)
  })
}

/** Defense-in-depth same-origin check for settings API routes (paired with `auth: 'required'`). */
export function isAllowedImageRouteRequest(request: {
  method?: string
  headers: Record<string, string | string[] | undefined>
}): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const host = request.headers.host
  const rawOrigin = request.headers.origin
  const origin = typeof rawOrigin === 'string' ? rawOrigin : undefined
  if (origin !== undefined) {
    if (typeof host !== 'string' || host === '') return false
    try {
      const hostUrl = new URL(`http://${host}`)
      if (new URL(origin).host !== hostUrl.host) return false
    } catch {
      return false
    }
  }
  return true
}

/** Sum of memory the install's live sandboxes claim (ledger source of truth). */
function committedMemoryMb(state: StateLedger, liveNames: ReadonlySet<string>): number {
  let total = 0
  for (const [name, entry] of Object.entries(state.containers)) {
    if (liveNames.has(name) && Number.isFinite(entry.memoryMb)) total += entry.memoryMb ?? 0
  }
  return total
}

/**
 * Deterministic resource ceiling for one container: defaults fill omissions,
 * host facts bound the ask (audit run-1: unbounded provisioning).
 * @param request - agent-supplied cpus/memoryMb (optional).
 * @param hostCpus - host cpu count.
 * @param memAvailableBytes - host available memory.
 * @returns the clamped per-container limits.
 */
export function clampResources(
  request: { cpus?: number; memoryMb?: number },
  hostCpus: number,
  memAvailableBytes: number,
): { cpus: number; memoryMb: number } {
  const MiB = 1024 * 1024
  const maxMemoryMb = Math.max(256, Math.floor(Math.min(8192 * MiB, memAvailableBytes / 2) / MiB))
  const cpus = Math.min(
    Math.max(1, Math.floor(request.cpus ?? 2)),
    Math.max(1, Math.floor(hostCpus)),
  )
  const memoryMb = Math.min(Math.max(256, Math.floor(request.memoryMb ?? 2048)), maxMemoryMb)
  return { cpus, memoryMb }
}

/** Clamp optional `--memory-swap` ceiling (MB): at least `memoryMb`, at most 4x memory (capped at 16 GiB). */
export function clampMemorySwapMb(requested: number | undefined, memoryMb: number): number | undefined {
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) return undefined
  const ceiling = Math.max(memoryMb, Math.min(16_384, memoryMb * 4))
  return Math.min(Math.max(memoryMb, Math.floor(requested)), ceiling)
}

/** Clamp optional `--pids-limit` to a rootless-safe range. */
export function clampPidsLimit(requested: number | undefined): number | undefined {
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) return undefined
  return Math.min(4096, Math.max(16, Math.floor(requested)))
}

/** Default tmpfs mounts for `hardened: true` containers (needed with `--read-only`). */
export const HARDENED_TMPFS = [
  '/tmp:size=1g,mode=1777,nosuid,nodev',
  '/run:size=128m,mode=1777,nosuid,nodev',
] as const

/** Default `--pids-limit` for `hardened: true` containers. */
export const HARDENED_PIDS_LIMIT = 1024

/** Validated isolation options shared by `podman_create` and `podman_run`. */
export interface IsolationOptions {
  network?: 'default' | 'none'
  readOnly?: boolean
  capDropAll?: boolean
  noNewPrivileges?: boolean
  userns?: 'keep-id'
  pidsLimit?: number
  memorySwapMb?: number
  tmpfs?: string[]
  workdir?: string
}

/**
 * Apply the hardened offline isolation preset (for untrusted binaries, audits,
 * and sandboxed builds) while keeping any explicit caller overrides.
 */
export function applyHardenedPreset(opts: IsolationOptions, hardened: boolean): IsolationOptions {
  if (!hardened) return opts
  return {
    ...opts,
    network: opts.network ?? 'none',
    readOnly: opts.readOnly ?? true,
    capDropAll: opts.capDropAll ?? true,
    noNewPrivileges: opts.noNewPrivileges ?? true,
    userns: opts.userns ?? 'keep-id',
    pidsLimit: opts.pidsLimit ?? HARDENED_PIDS_LIMIT,
    tmpfs: opts.tmpfs ?? [...HARDENED_TMPFS],
  }
}

/** Validate a `--tmpfs` spec: safe absolute container path + optional safe options only. */
const SAFE_TMPFS_OPT = /^(?:size=\d+[kKmMgG]?|mode=[0-7]{3,4}|noexec|nosuid|nodev|ro|rw)$/u
export function validateTmpfs(spec: string): string {
  const trimmed = spec.trim()
  const colon = trimmed.indexOf(':')
  const path = colon === -1 ? trimmed : trimmed.slice(0, colon)
  if (!/^\/[A-Za-z0-9._/-]+$/u.test(path) || path.split('/').includes('..')) {
    throw new PodmanSbError(`tmpfs path "${spec}" must be a plain absolute container path`)
  }
  if (colon === -1) return path
  const rawOpts = trimmed.slice(colon + 1)
  const opts = rawOpts.split(',').map((opt) => opt.trim()).filter((opt) => opt.length > 0)
  if (opts.length === 0) throw new PodmanSbError(`tmpfs "${spec}" has empty options`)
  for (const opt of opts) {
    if (!SAFE_TMPFS_OPT.test(opt)) {
      throw new PodmanSbError(`tmpfs option "${opt}" is not allowed (size, mode, noexec, nosuid, nodev, ro, rw only)`)
    }
  }
  return `${path}:${opts.join(',')}`
}

/** Validate a container-side working directory (`-w`). */
export function validateWorkdir(workdir: string | undefined): string | undefined {
  if (workdir === undefined) return undefined
  const trimmed = workdir.trim()
  if (trimmed.length === 0) return undefined
  if (!/^\/[A-Za-z0-9._/-]*$/u.test(trimmed) || trimmed.split('/').includes('..')) {
    throw new PodmanSbError(`workdir "${workdir}" must be a plain absolute path inside the container`)
  }
  return trimmed
}

/** Validate a network mode: only `default` or `none` (never `host` or `container:*`). */
export function validateNetwork(network: string | undefined): 'default' | 'none' | undefined {
  if (network === undefined) return undefined
  const trimmed = network.trim()
  if (trimmed === 'default' || trimmed === 'none') return trimmed
  throw new PodmanSbError(`network "${network}" must be "default" or "none" (rootless-safe)`)
}

/** Validate a userns mode: only `keep-id` (never `host`). */
export function validateUserns(userns: string | undefined): 'keep-id' | undefined {
  if (userns === undefined) return undefined
  const trimmed = userns.trim()
  if (trimmed === 'keep-id') return trimmed
  throw new PodmanSbError(`userns "${userns}" must be "keep-id" when specified (rootless-safe)`)
}

/** Hint appended when sandboxed `bash` fails trying to invoke `podman` directly. */
export const SANDBOX_HINT = 'Hint: Sandboxed bash cannot run podman directly under workspace-write mode. '
  + 'Stay in workspace-write (no danger-full-access needed) and use the podman_* tools instead: '
  + 'podman_run for one-shot commands (supports hardened: true and mount_workspace: true), '
  + 'podman_build to build Containerfiles, podman_create + podman_exec for persistent containers, '
  + 'and podman_images to list images.'

const PODMAN_CMD_RE = /\bpodman\b/u
const PODMAN_SANDBOX_ERR_RE = /libpod|containers\/storage|read-only file system|permission denied|operation not permitted|newuidmap|newgidmap|cannot clone|sandbox: file access denied/iu

/**
 * True when a failed `bash` command invoked `podman` and failed with a
 * sandbox/filesystem confinement error rather than an ordinary container error.
 */
export function isPodmanSandboxFailure(command: string | undefined, errorText: string): boolean {
  if (typeof command !== 'string' || !PODMAN_CMD_RE.test(command)) return false
  return PODMAN_SANDBOX_ERR_RE.test(errorText)
}

/** Minimal shape of DSH's optional `workingDirectory` service. */
interface WorkingDirectoryLike {
  ensure?(agent: unknown, signal?: AbortSignal): Promise<string>
  get?(session: unknown): string
}

/**
 * Resolve the calling agent session's workspace root so `mount_workspace`,
 * relative mounts, `podman_cp`, and `podman_build` follow the session's
 * checkout instead of the DSH server's startup `process.cwd()`.
 */
export async function resolveSessionCwd(
  ctx: unknown,
  exec: { agent?: { session?: unknown }; signal?: AbortSignal } | undefined,
  fallbackCwd: string,
): Promise<string> {
  const getter = (ctx as { get?: (key: string) => unknown } | undefined)?.get
  if (typeof getter === 'function' && exec?.agent !== undefined) {
    const service = getter.call(ctx, 'workingDirectory') as WorkingDirectoryLike | undefined
    if (service !== undefined) {
      if (typeof service.ensure === 'function') {
        try {
          return await service.ensure(exec.agent, exec.signal)
        } catch {
          // Fall through to synchronous `get` when filesystem ensure fails.
        }
      }
      if (typeof service.get === 'function' && exec.agent.session !== undefined) {
        const dir = service.get(exec.agent.session)
        if (typeof dir === 'string' && dir.length > 0) return dir
      }
    }
  }
  return fallbackCwd
}

/** Head/tail cap for tool-returned command output (audit run-1). */
export function truncateIo(text: string, head = 4096, tail = 1024): string {
  if (text.length <= head + tail + 64) return text
  return `${text.slice(0, head)}\n…truncated ${text.length - head - tail} bytes…\n${text.slice(text.length - tail)}`
}

/**
 * Systemd unit base for one container's kill timer. `systemd-run --unit`
 * appends `.timer`/`.service`; characters outside systemd's safe set become `-`.
 * @param container - full container name.
 * @returns unit base like `dsh-sb-kill-dsh-sb-box`.
 */
export function timerUnitBase(container: string): string {
  const safe = container.replace(/[^A-Za-z0-9_.:-]/gu, '-')
  // Name hash keeps units injective even for foreign >180-char names (audit run-1).
  const hash = createHash('sha256').update(container).digest('hex').slice(0, 8)
  return `dsh-sb-kill-${safe.length > 0 ? safe.slice(0, 180) : 'x'}-${hash}`
}

/**
 * Approve one host mount for a rootless container: it must resolve under
 * $HOME or the session workspace. `/etc`, `/var`, other users' trees, and
 * the docker socket all return null.
 * @param hostPath - the host side of a `HOST:CTR` mount spec.
 * @param home - the current user's home.
 * @param cwd - the current workspace root.
 * @returns the resolved absolute path, or null when rejected.
 */
/** Credential subtrees never mount into a sandbox the model controls. */
const DENIED_SUBTREES = ['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config/gh', '.config/podman']

function allowedHostRoots(home: string, cwd: string): { homeRoot: string; cwdRoot: string; allowedRoots: string[] } {
  const homeRoot = realpathSync(home)
  // The workspace root only widens the allowance while it sits inside $HOME.
  const cwdRoot = resolve(cwd)
  const allowedRoots = [homeRoot]
  if (cwdRoot === homeRoot || cwdRoot.startsWith(homeRoot + '/')) allowedRoots.push(realpathSync(cwdRoot))
  return { homeRoot, cwdRoot, allowedRoots }
}

function isUnderAllowedNoDenied(path: string, homeRoot: string, allowedRoots: readonly string[], allowHomeRoot = false): boolean {
  const underAllowed = allowedRoots.some((root) => path === root || path.startsWith(root + '/'))
  if (!underAllowed) return false
  if (!allowHomeRoot && path === homeRoot) return false
  const relative = path.startsWith(homeRoot + '/') ? path.slice(homeRoot.length + 1) : ''
  return !DENIED_SUBTREES.some((denied) => relative === denied || relative.startsWith(denied + '/'))
}

export function safeMount(hostPath: string, home: string, cwd: string): string | null {
  const { homeRoot, cwdRoot, allowedRoots } = allowedHostRoots(home, cwd)
  // Lexical resolve first, then the kernel's view: a symlink inside an allowed
  // root must not smuggle a target outside it (audit run-1).
  let real: string
  try {
    real = realpathSync(resolve(cwdRoot, hostPath))
  } catch {
    return null
  }
  return isUnderAllowedNoDenied(real, homeRoot, allowedRoots) ? real : null
}

/**
 * Validate a host destination path for `podman_cp` (container → host).
 * Unlike {@link safeMount}, allows a nonexistent leaf file/dir under an
 * allowed existing ancestor, while still rejecting dangling symlinks, symlink
 * escapes, and credential subtrees (even when not created yet).
 */
export function safeCopyDest(hostPath: string, home: string, cwd: string): string | null {
  const { homeRoot, cwdRoot, allowedRoots } = allowedHostRoots(home, cwd)
  const target = resolve(cwdRoot, hostPath)
  try {
    // Existing entry (including any dangling symlink): require realpath confinement.
    lstatSync(target)
    return safeMount(hostPath, home, cwd)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return null
  }
  const tail: string[] = []
  let cursor = target
  while (true) {
    const parent = dirname(cursor)
    if (parent === cursor) return null
    const segment = basename(cursor)
    if (segment === '' || segment === '.' || segment === '..') return null
    tail.unshift(segment)
    cursor = parent
    try {
      lstatSync(cursor)
      break
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return null
    }
  }
  let realAncestor: string
  try {
    realAncestor = realpathSync(cursor)
  } catch {
    return null
  }
  if (!isUnderAllowedNoDenied(realAncestor, homeRoot, allowedRoots, true)) return null
  const candidate = join(realAncestor, ...tail)
  return isUnderAllowedNoDenied(candidate, homeRoot, allowedRoots) ? candidate : null
}

/**
 * Loopback-only publish spec: desktop containers never expose a LAN port.
 * @param hostPort - host port.
 * @param containerPort - container port.
 * @returns `127.0.0.1:HOST:CTR`.
 */
export function portSpec(hostPort: number, containerPort: number): string {
  return `127.0.0.1:${hostPort}:${containerPort}`
}

/**
 * Normalize an agent-supplied publish spec to a loopback-only one.
 * `2222:22` and `0.0.0.0:2222:22` both become `127.0.0.1:2222:22`.
 * @param spec - 2- or 3-part publish spec.
 * @param fallbackHostPort - host port for a bare `22`-style container-only spec.
 * @returns the loopback publish spec, or null when unparseable.
 */
export function normalizePublish(spec: string, fallbackHostPort: number): string | null {
  const parts = spec.split(':')
  let host: number, ctr: number
  if (parts.length === 3) {
    host = Number(parts[1])
    ctr = Number(parts[2])
  } else if (parts.length === 2) {
    host = Number(parts[0])
    ctr = Number(parts[1])
  } else if (parts.length === 1 && /^\d+$/u.test(parts[0])) {
    host = fallbackHostPort
    ctr = Number(parts[0])
  } else {
    return null
  }
  if (!Number.isInteger(host) || !Number.isInteger(ctr) || host < 1 || host > 65535 || ctr < 1 || ctr > 65535) {
    return null
  }
  return portSpec(host, ctr)
}

/**
 * Parse and confine a CONTAINER:/path spec (podman_cp). The embedded name runs
 * through the same prefix rule as every other tool; foreign containers are
 * rejected (audit run-1).
 * @param spec - `box:/tmp/x` or `dsh-sb-box:/tmp/x`.
 * @returns the normalized `{ name, path }`, or null when the spec is foreign
 * or malformed.
 */
export function parseContainerSpec(spec: string): { name: string; path: string } | null {
  const colon = spec.indexOf(':')
  if (colon === -1) return null
  const rawName = spec.slice(0, colon)
  const path = spec.slice(colon + 1)
  if (path.length === 0 || !path.startsWith('/')) return null
  if (rawName.startsWith('-')) return null
  let name: string
  try {
    name = normalizeContainer(rawName)
  } catch {
    return null
  }
  return { name, path }
}

/** Run arguments the plugin may set — the full, validated shape. */
export interface RunSpec {
  container: string
  image: string
  expiresAt: number
  createdAt: number
  desktop: boolean
  /** Install ownership token; foreign containers without it are ignored. */
  token: string
  cpus?: number
  memoryMb?: number
  memorySwapMb?: number
  pidsLimit?: number
  network?: 'default' | 'none'
  readOnly?: boolean
  capDropAll?: boolean
  noNewPrivileges?: boolean
  userns?: 'keep-id'
  tmpfs?: string[]
  workdir?: string
  env?: Record<string, string>
  mounts?: string[]
  ports?: string[]
  vncHostPort?: number
  novncHostPort?: number
}

/**
 * Build the `podman run` argument vector: name, lifecycle labels, resource
 * limits, env, validated mounts, loopback publishes, then `sleep infinity`.
 * Never emits `--privileged` or a socket mount — rootless-safe by shape.
 * @param spec - validated creation facts.
 * @param home - home root for mount validation.
 * @param cwd - workspace root for mount validation.
 * @returns the execFile argument vector.
 * @throws PodmanSbError when a mount leaves the allowed roots.
 */
export function buildRunArgs(spec: RunSpec, home: string = homedir(), cwd: string = process.cwd()): string[] {
  const args: string[] = ['run', '-d', '--name', spec.container]
  const labels: Array<[string, string]> = [
    [LABEL.managed, '1'],
    [LABEL.createdAt, String(spec.createdAt)],
    [LABEL.expiresAt, String(spec.expiresAt)],
    [LABEL.desktop, spec.desktop ? '1' : '0'],
    [LABEL.token, spec.token],
  ]
  if (spec.vncHostPort !== undefined) labels.push([LABEL.vncPort, String(spec.vncHostPort)])
  if (spec.novncHostPort !== undefined) labels.push([LABEL.novncPort, String(spec.novncHostPort)])
  for (const [key, value] of labels) args.push(`--label=${key}=${value}`)
  if (spec.cpus !== undefined && spec.cpus > 0) args.push(`--cpus=${spec.cpus}`)
  if (spec.memoryMb !== undefined && spec.memoryMb > 0) args.push(`--memory=${spec.memoryMb}m`)
  if (spec.memorySwapMb !== undefined && spec.memorySwapMb > 0) args.push(`--memory-swap=${spec.memorySwapMb}m`)
  const pids = clampPidsLimit(spec.pidsLimit)
  if (pids !== undefined) args.push(`--pids-limit=${pids}`)
  const network = validateNetwork(spec.network)
  if (network === 'none') args.push('--network=none')
  if (spec.readOnly === true) args.push('--read-only')
  if (spec.capDropAll === true) args.push('--cap-drop=ALL')
  if (spec.noNewPrivileges === true) args.push('--security-opt=no-new-privileges')
  const userns = validateUserns(spec.userns)
  if (userns === 'keep-id') args.push('--userns=keep-id')
  for (const entry of spec.tmpfs ?? []) args.push(`--tmpfs=${validateTmpfs(entry)}`)
  const workdir = validateWorkdir(spec.workdir)
  if (workdir !== undefined) args.push('-w', workdir)
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
      throw new PodmanSbError(`env key "${key}" is not a valid identifier`)
    }
    args.push(`--env=${key}=${value}`)
  }
  for (const mount of spec.mounts ?? []) {
    const firstColon = mount.indexOf(':')
    if (firstColon === -1) throw new PodmanSbError(`mount "${mount}" needs HOST:CTR form`)
    const host = mount.slice(0, firstColon)
    let containerSide = mount.slice(firstColon + 1)
    // Only 'ro' or 'rw' may follow a second colon; anything else is a bind
    // option smuggle (:U host chown, :Z relabel — audit run-1).
    let mountOption: 'ro' | 'rw' | undefined
    const secondColon = containerSide.indexOf(':')
    if (secondColon !== -1) {
      const option = containerSide.slice(secondColon + 1)
      if (option !== 'ro' && option !== 'rw') {
        throw new PodmanSbError(`mount "${mount}" may only add the 'ro' or 'rw' option`)
      }
      mountOption = option
      containerSide = containerSide.slice(0, secondColon)
    }
    if (!/^\/[A-Za-z0-9._/-]*$/u.test(containerSide)) {
      throw new PodmanSbError(`mount "${mount}" container side must be a plain absolute path`)
    }
    const approved = safeMount(host, home, cwd)
    if (approved === null) {
      throw new PodmanSbError(
        `mount host path "${host}" must live under ${home} or ${cwd}, outside credential subtrees (rootless-safe)`,
      )
    }
    args.push(`--volume=${approved}:${containerSide}${mountOption !== undefined ? `:${mountOption}` : ''}`)
  }
  if (network === 'none' && (spec.ports?.length ?? 0) > 0) {
    throw new PodmanSbError('cannot publish ports when network is "none"')
  }
  for (const publish of spec.ports ?? []) args.push(`--publish=${publish}`)
  // '--' so the image operand can never be option-parsed (audit run-1).
  args.push('--', spec.image, 'sleep', 'infinity')
  return args
}

/** Build arguments for `podman_build` — rootless-safe, no privilege flags. */
export interface BuildSpec {
  tag: string
  context: string
  containerfile?: string
  network?: 'default' | 'none'
  buildArgs?: Record<string, string>
}

/**
 * Build the `podman build` argument vector with `safeMount`-confined context
 * and Containerfile paths and `--` guarding the context operand.
 */
export function buildBuildArgs(spec: BuildSpec, home: string = homedir(), cwd: string = process.cwd()): string[] {
  const tag = resolveImage(spec.tag)
  const contextDir = safeMount(spec.context, home, cwd)
  if (contextDir === null) {
    throw new PodmanSbError(
      `build context "${spec.context}" must live under ${home} or ${cwd}, outside credential subtrees (rootless-safe)`,
    )
  }
  const args: string[] = ['build', '-t', tag]
  if (spec.containerfile !== undefined && spec.containerfile.trim().length > 0) {
    const filePath = safeMount(spec.containerfile.trim(), home, contextDir)
      ?? safeMount(spec.containerfile.trim(), home, cwd)
    if (filePath === null) {
      throw new PodmanSbError(
        `Containerfile "${spec.containerfile}" must live under ${home} or ${cwd}, outside credential subtrees (rootless-safe)`,
      )
    }
    args.push('-f', filePath)
  }
  const network = validateNetwork(spec.network)
  if (network === 'none') args.push('--network=none')
  for (const [key, value] of Object.entries(spec.buildArgs ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
      throw new PodmanSbError(`build_arg key "${key}" is not a valid identifier`)
    }
    args.push(`--build-arg=${key}=${value}`)
  }
  args.push('--', contextDir)
  return args
}

/** Host memory facts parsed from `/proc/meminfo` (kB lines to bytes). */
export interface Meminfo {
  readonly [key: string]: JsonValue
  memTotalBytes: number
  memAvailableBytes: number
  swapTotalBytes: number
  swapFreeBytes: number
}

/**
 * Parse the `/proc/meminfo` fields this plugin reports.
 * @param text - the file's contents.
 * @returns bytes for total/available memory and swap.
 */
export function parseMeminfo(text: string): Meminfo {
  const fields = new Map<string, number>()
  for (const line of text.split('\n')) {
    const match = /^(\w+):\s+(\d+)\s*kB$/u.exec(line)
    if (match !== null) fields.set(match[1], Number(match[2]) * 1024)
  }
  return {
    memTotalBytes: fields.get('MemTotal') ?? 0,
    memAvailableBytes: fields.get('MemAvailable') ?? 0,
    swapTotalBytes: fields.get('SwapTotal') ?? 0,
    swapFreeBytes: fields.get('SwapFree') ?? 0,
  }
}

/**
 * Human-readable byte count (`3.0 GiB`).
 * @param bytes - the count.
 * @returns one-decimal KiB/MiB/GiB/TiB text.
 */
export function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = -1
  do {
    value /= 1024
    unit += 1
  } while (value >= 1024 && unit < units.length - 1)
  return `${value.toFixed(1)} ${units[unit]}`
}

/** One recipe index row. */
export interface RecipeRef {
  /** Recipe id, the `podman_guide` argument. */
  id: string
  /** First `#` heading of the file. */
  title: string
}

/** Recipe directory next to this file (source) or one level up (built lib). */
function recipesDir(): string {
  const here = import.meta.dirname
  for (const candidate of [join(here, 'recipes'), join(here, '..', 'recipes')]) {
    if (existsSync(candidate)) return candidate
  }
  return join(here, '..', 'recipes')
}

/**
 * List shipped recipes for the guide index.
 * @returns sorted `{ id, title }` rows.
 */
export function recipeIndex(): RecipeRef[] {
  let files: string[] = []
  try {
    files = readdirSync(recipesDir()).filter((file) => file.endsWith('.md')).sort()
  } catch {
    return []
  }
  return files.map((file) => {
    const id = file.replace(/\.md$/u, '')
    const text = readFileSync(join(recipesDir(), file), 'utf8')
    const lines = text.split('\n')
    const heading = lines.find((line) => line.startsWith('# '))?.slice(2).trim()
    let title = heading && heading !== id ? heading : ''
    if (title.length === 0) {
      const summary = lines.find((line) => {
        const trimmed = line.trim()
        return trimmed.length > 0 && !trimmed.startsWith('#') && !trimmed.startsWith('```')
      })?.trim() ?? ''
      title = summary.length > 80 ? `${summary.slice(0, 77).trimEnd()}…` : summary
    }
    return { id, title: title.length > 0 ? title : file }
  })
}

/**
 * Load one recipe's full markdown.
 * @param id - recipe id (`kde-plasma`).
 * @returns the text, or undefined when unknown.
 */
export function loadRecipe(id: string): string | undefined {
  if (!/^[a-z0-9-]+$/u.test(id)) return undefined
  const path = join(recipesDir(), `${id}.md`)
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/** Guide index text: rules, catalog table, recipe list. */
export function guideText(
  defaultTtlMinutes: number,
  thresholds?: Partial<Pick<Options, 'diskWarnPercent' | 'diskTargetPercent' | 'diskPrunePercent' | 'diskEvictPercent' | 'diskNukePercent'>>,
): string {
  const warn = thresholds?.diskWarnPercent ?? DEFAULT_DISK_WARN_PERCENT
  const target = thresholds?.diskTargetPercent ?? DEFAULT_DISK_TARGET_PERCENT
  const prune = thresholds?.diskPrunePercent ?? DEFAULT_DISK_PRUNE_PERCENT
  const evict = thresholds?.diskEvictPercent ?? DEFAULT_DISK_EVICT_PERCENT
  const nuke = thresholds?.diskNukePercent ?? DEFAULT_DISK_NUKE_PERCENT
  const catalogRows = Object.entries(CATALOG)
    .map(([alias, entry]) => `- ${alias} → ${entry.image} — ${entry.tagline}${entry.desktop ? ' [desktop base]' : ''}`)
    .join('\n')
  const recipeRows = recipeIndex().map((r) => `- ${r.id} — ${r.title}`).join('\n')
  return [
    'Podman sandboxes. Rootless, throwaway, any distro. Default TTL '
      + `${defaultTtlMinutes}m, hard cap 24h from creation (extend with podman_extend).`,
    'Tagged local images are kept indefinitely to save bandwidth (manage/delete stale ones in Settings → Podman). '
      + 'No per-container storage quota ceiling. Tiered disk reclaim: '
      + `${warn}% warn, ${prune}% prune (stopped/expired + dangling images only + build cache), `
      + `${evict}% evict largest/oldest live containers down to <${target}%, `
      + `${nuke}% nuclear wipe of all managed containers.`,
    'Stay in workspace-write — podman_* tools run outside the bash sandbox, no danger-full-access needed.',
    'One-shot command: podman_run (pass hardened: true for --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --userns=keep-id).',
    'Custom images: podman_build. Check podman_host_resources before big builds. Persistent container: podman_create + podman_exec.',
    'Desktop containers auto-publish loopback VNC + noVNC ports; KDE Plasma is the preferred desktop (dsh-cu).',
    'Long-lived work inside a container: podman_session_* (tmux inside the container).',
    `Catalog:\n${catalogRows}`,
    `Recipes (podman_guide {"recipe": "<id>"}):\n${recipeRows}`,
  ].join('\n\n')
}

/** Host snapshot every create call embeds. */
export interface HostSnapshot {
  readonly [key: string]: JsonValue
  cpus: number
  load1: number
  load5: number
  load15: number
  mem: Meminfo
  diskFreeBytes: number
  diskTotalBytes: number
  diskUsedPercent: number
  diskPath: string
  text: string
}

/** Read /proc facts and the container-storage statfs into a snapshot. */
function hostSnapshot(): HostSnapshot {
  const mem = parseMeminfo(readFileSync('/proc/meminfo', 'utf8'))
  const [load1, load5, load15] = loadavg()
  const storageRoot = join(homedir(), '.local/share/containers/storage')
  const diskPath = existsSync(storageRoot) ? storageRoot : homedir()
  const stats = statfsSync(diskPath)
  const diskTotalBytes = Number(stats.blocks) * Number(stats.bsize)
  const diskFreeBytes = Number(stats.bavail) * Number(stats.bsize)
  const usedPercent = diskUsedPercent(diskTotalBytes, diskFreeBytes)
  const text = [
    `Host: ${osCpus().length} cpus, load ${load1.toFixed(2)} ${load5.toFixed(2)} ${load15.toFixed(2)}`,
    `Mem:  total ${humanBytes(mem.memTotalBytes)}, available ${humanBytes(mem.memAvailableBytes)}`
      + `, swap ${humanBytes(mem.swapTotalBytes)} (${humanBytes(mem.swapFreeBytes)} free)`,
    `Disk: ${humanBytes(diskFreeBytes)} free of ${humanBytes(diskTotalBytes)} (${usedPercent.toFixed(1)}% used) at ${diskPath}`,
  ].join('\n')
  return {
    cpus: osCpus().length, load1, load5, load15, mem,
    diskFreeBytes, diskTotalBytes, diskUsedPercent: usedPercent, diskPath, text,
  }
}

// ── runtime helpers ─────────────────────────────────────────────────────────

const execFileAsync = promisify(execFile)

/** Run the container CLI; collapse failures into one readable line. */
async function podman(
  options: Options,
  args: string[],
  signal?: AbortSignal,
  timeoutMs = 120_000,
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileAsync(options.containerCLI, args, {
      signal,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (error: unknown) {
    if (error instanceof Error && error.message.includes('ERR_SCRIPT_EXECUTABLE')) {
      throw new PodmanSbError(
        `\`${options.containerCLI}\` failed to run; is Podman installed?`,
        'PODMAN_SB_CLI_MISSING',
      )
    }
    throw new PodmanSbError(
      `\`${options.containerCLI} ${args.slice(0, 3).join(' ')}\` failed: ${cliErrorText(error)}`,
    )
  }
}

/** Shortest decisive stderr/message line of an exec failure. */
function cliErrorText(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const { stderr, message, code } = error as { stderr?: unknown; message?: unknown; code?: unknown }
    const text = typeof stderr === 'string' && stderr.trim().length > 0
      ? stderr.trim()
      : typeof message === 'string'
        ? message
        : String(error)
    if (typeof code === 'number' && code > 0 && !text.includes(String(code))) {
      return `${text} (exit ${code})`
    }
    return text
  }
  return String(error)
}

/** Abort-aware sleep. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new PodmanSbError('aborted', 'PODMAN_SB_ABORTED'))
    }, { once: true })
  })
}

/** One managed container row from `podman ps`. */
interface ManagedRow {
  name: string
  image: string
  state: string
  status: string
  labels: Record<string, string>
  createdAt: number
  expiresAt: number
  rwSizeBytes: number
  desktop: boolean
  vncPort: number | undefined
  novncPort: number | undefined
}

/**
 * List every container this install owns: managed label, prefix, NAME_PATTERN,
 * and the ownership token must all hold (audit run-1). Foreign look-alikes are
 * invisible to sweep/extend/remove on purpose.
 */
async function listManaged(options: Options, signal?: AbortSignal, includeSize = false): Promise<ManagedRow[]> {
  const argv = ['ps', '-a']
  if (includeSize) argv.push('-s')
  argv.push('--filter', `label=${LABEL.managed}=1`, '--format', 'json')
  const { stdout } = await podman(options, argv, signal)
  let rows: Array<Record<string, unknown>> = []
  try {
    rows = JSON.parse(stdout) as Array<Record<string, unknown>>
  } catch (parseError) {
    console.warn(`[podman-sb] podman ps emitted unparseable JSON: ${parseError instanceof Error ? parseError.message : String(parseError)}`)
    return []
  }
  let token: string
  try {
    token = installToken(options)
  } catch {
    return []
  }
  return rows
    .map((row) => {
      const name = normalizePsName(row.Names)
      if (name === undefined || !name.startsWith(PREFIX) || !NAME_PATTERN.test(name.slice(PREFIX.length))) return null
      const labels = (row.Labels ?? {}) as Record<string, string>
      if (typeof labels !== 'object' || !ownsRow(labels, token)) return null
      return {
        name,
        image: String(row.Image ?? ''),
        state: String(row.State ?? ''),
        status: String(row.Status ?? ''),
        labels,
        createdAt: labelNumber(labels[LABEL.createdAt]),
        expiresAt: labelNumber(labels[LABEL.expiresAt]),
        rwSizeBytes: includeSize ? parseRwSizeBytes(row) : 0,
        desktop: labels[LABEL.desktop] === '1',
        vncPort: labelNumber(labels[LABEL.vncPort]) !== 0 ? labelNumber(labels[LABEL.vncPort]) : undefined,
        novncPort: labelNumber(labels[LABEL.novncPort]) !== 0 ? labelNumber(labels[LABEL.novncPort]) : undefined,
      }
    })
    .filter((row): row is ManagedRow => row !== null)
}

/** TTL ledger entries surviving crashes; label is the fallback source. */
interface StateLedger {
  containers: Record<string, { createdAt: number; expiresAt: number; memoryMb?: number }>
  images?: Record<string, ImageUsageEntry>
}

/** This install's ownership token; stamped on every container we create. */
function installToken(options: Options): string {
  const path = join(options.dataDir, 'token')
  try {
    const existing = readFileSync(path, 'utf8').trim()
    if (/^[0-9a-f]{32,}$/u.test(existing)) return existing
  } catch { /* first use */ }
  mkdirSync(options.dataDir, { recursive: true })
  const token = randomBytes(24).toString('hex')
  writeFileSync(path, token + '\n', { mode: 0o600 })
  return token
}

/**
 * Persist the state ledger: prune stale entries, refuse to follow a
 * pre-placed symlink, write via temp+rename at mode 0600 (audit run-1).
 */
function writeState(options: Options, state: StateLedger): void {
  mkdirSync(options.dataDir, { recursive: true })
  const pruned = pruneLedger(state, Date.now())
  const finalPath = join(options.dataDir, 'state.json')
  const tempPath = `${finalPath}.tmp-${randomBytes(4).toString('hex')}`
  const stats = existsSync(finalPath) ? lstatSync(finalPath) : undefined
  if (stats !== undefined && !stats.isFile()) {
    throw new PodmanSbError(`state ledger path ${finalPath} is not a regular file`, 'PODMAN_SB_STATE_UNSAFE')
  }
  writeFileSync(tempPath, JSON.stringify(pruned, null, 2) + '\n', { mode: 0o600 })
  renameSync(tempPath, finalPath)
}

/** Read the state ledger; missing file is an empty ledger. */
function readState(options: Options): StateLedger {
  try {
    const parsed = JSON.parse(readFileSync(join(options.dataDir, 'state.json'), 'utf8')) as StateLedger
    if (parsed !== null && typeof parsed === 'object' && parsed.containers !== null && typeof parsed.containers === 'object') {
      const images = parsed.images !== null && typeof parsed.images === 'object' && !Array.isArray(parsed.images)
        ? parsed.images
        : undefined
      return images !== undefined ? { containers: parsed.containers, images } : { containers: parsed.containers }
    }
    return { containers: {} }
  } catch {
    return { containers: {} }
  }
}

/** Stop one container's kill timer; absent timers are fine. */
async function cancelTimer(container: string): Promise<void> {
  const base = timerUnitBase(container)
  try {
    await execFileAsync('systemctl', ['--user', 'stop', `${base}.timer`], { timeout: 10_000 })
  } catch { /* not armed, or systemd absent: sweep still enforces */ }
  try {
    await execFileAsync('systemctl', ['--user', 'reset-failed', `${base}.service`], { timeout: 10_000 })
  } catch { /* same */ }
}

/**
 * Arm the transient kill timer: `systemd-run --user --on-active=<remaining>`
 * runs `podman rm -f -t 0` at the deadline. Survives DSH restarts by design.
 * @param container - full container name.
 * @param expiresAt - epoch ms deadline.
 * @param options - resolved options (CLI to kill with).
 */
async function armTimer(container: string, expiresAt: number, options: Options): Promise<void> {
  const remaining = Math.max(1_000, expiresAt - Date.now())
  const base = timerUnitBase(container)
  // The unit retries its rm: a busy storage lock at fire time must not end
  // enforcement (audit run-1).
  const kill = `i=0; until ${options.containerCLI} ${FORCE_RM_ARGS.join(' ')} ${container}; do i=$((i+1)); [ "$i" -ge 5 ] && exit 1; sleep 10; done`
  const argv = ['--user', '--on-active', formatSystemdOnActive(remaining), '--unit', base, '/bin/sh', '-c', kill]
  const arm = async (): Promise<void> => {
    await execFileAsync('systemd-run', argv, { timeout: 10_000 })
  }
  try {
    await arm()
  } catch (error: unknown) {
    const text = String((error as { message?: string }).message ?? '')
    // A stopped-but-loaded unit or a same-name squatter: tear it down and arm ours.
    if (/already (loaded|exists)/iu.test(text)) {
      await cancelTimer(container)
      await arm()
      return
    }
    // No user systemd (bare container host, macOS, WSL): the sweep fallback
    // owns the deadline; surface the failure so callers can warn (audit run-1).
    throw new PodmanSbError(
      `could not arm kill timer for ${container} (systemd --user unavailable?): ${text}`,
      'PODMAN_SB_TIMER_UNAVAILABLE',
    )
  }
}

/** Internal seam for testing tiered disk reclamation without a live daemon or full disk. */
export interface DiskReclaimDeps {
  getDiskUsedPercent?: () => number
  list?: (options: Options, signal?: AbortSignal) => Promise<ReclaimCandidate[]>
  remove?: (container: string, options: Options, signal?: AbortSignal) => Promise<boolean>
  pruneImages?: (options: Options, signal?: AbortSignal) => Promise<boolean>
  pruneBuildCache?: (options: Options, signal?: AbortSignal) => Promise<boolean>
  now?: () => number
}

/** Backwards-compatible alias for {@link DiskReclaimDeps}. */
export type DiskNukeDeps = DiskReclaimDeps

/** Live single-flight reclaim promises keyed by dataDir so parallel tool calls never double-evict. */
const reclaimInFlight = new Map<string, Promise<DiskPurgeResult>>()

/** Container states safe to treat as stopped in Tier 1 (all other/unknown states stay live). */
const STOPPED_CONTAINER_STATES = new Set(['exited', 'stopped', 'dead'])

function readStorageUsedPercentSafe(): number {
  const storageRoot = join(homedir(), '.local/share/containers/storage')
  for (const candidate of [storageRoot, homedir()]) {
    try {
      if (!existsSync(candidate)) continue
      const stats = statfsSync(candidate)
      return diskUsedPercent(Number(stats.blocks) * Number(stats.bsize), Number(stats.bavail) * Number(stats.bsize))
    } catch (error: unknown) {
      console.warn(`[podman-sb] statfs failed for ${candidate}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return Number.NaN
}

/**
 * Tiered container-storage reclamation:
 * - Below `diskPrunePercent` (85%): single statfs check, zero podman calls.
 * - Tier 1 (`prune`, 85..89.9%): remove exited/stopped/expired managed
 *   containers + user-wide `podman image prune -f` (dangling only, never `-a`) +
 *   `podman image prune -f --build-cache`.
 * - Tier 2 (`evict`, 90..94.9%): Tier 1 first, then evict live managed
 *   containers one at a time (largest rwSize, then oldest createdAt),
 *   re-checking disk usage after each removal and stopping once below
 *   `diskTargetPercent` (82%).
 * - Tier 3 (`nuke`, >= 95%): Tier 1 + remove all managed containers.
 */
export async function reclaimIfDiskHigh(
  options: Options,
  signal?: AbortSignal,
  deps?: DiskReclaimDeps,
): Promise<DiskPurgeResult> {
  if (signal?.aborted) throw new PodmanSbError('reclaim aborted', 'PODMAN_SB_ABORTED')
  if (deps === undefined) {
    // Run shared single-flight reclaim without tying it to the first caller's AbortSignal.
    let promise = reclaimInFlight.get(options.dataDir)
    if (promise === undefined) {
      promise = runReclaimIfDiskHigh(options, undefined).finally(() => {
        if (reclaimInFlight.get(options.dataDir) === promise) reclaimInFlight.delete(options.dataDir)
      })
      reclaimInFlight.set(options.dataDir, promise)
    }
    const result = await promise
    if (signal?.aborted) throw new PodmanSbError('reclaim aborted', 'PODMAN_SB_ABORTED')
    return result
  }
  return await runReclaimIfDiskHigh(options, signal, deps)
}

async function runReclaimIfDiskHigh(
  options: Options,
  signal?: AbortSignal,
  deps?: DiskReclaimDeps,
): Promise<DiskPurgeResult> {
  const rawReadPct = deps?.getDiskUsedPercent ?? readStorageUsedPercentSafe
  const readPct = (): number => {
    try {
      return rawReadPct()
    } catch (error: unknown) {
      console.warn(`[podman-sb] disk usage check failed: ${error instanceof Error ? error.message : String(error)}`)
      return Number.NaN
    }
  }
  const usedPercent = readPct()
  const tier = diskReclaimTier(usedPercent, options)
  if (tier === 'none') {
    return {
      triggered: false, tier, usedPercent, afterUsedPercent: usedPercent,
      thresholdPercent: options.diskPrunePercent,
      prunedStopped: [], prunedImages: false, prunedBuildCache: false,
      removed: [], failed: [], writesBlocked: false, text: '',
    }
  }
  const thresholdPercent = tier === 'nuke'
    ? options.diskNukePercent
    : tier === 'evict'
      ? options.diskEvictPercent
      : options.diskPrunePercent
  const nowMs = deps?.now?.() ?? Date.now()
  const listFn = deps?.list ?? (async (opts, sig) => {
    if (tier !== 'evict') return await listManaged(opts, sig, false)
    try {
      return await listManaged(opts, sig, true)
    } catch (error: unknown) {
      console.warn(`[podman-sb] reclaim ps -s failed, retrying without sizes: ${error instanceof Error ? error.message : String(error)}`)
      return await listManaged(opts, sig, false)
    }
  })
  const removeFn = deps?.remove ?? (async (container: string, opts: Options, sig?: AbortSignal) => {
    await cancelTimer(container)
    try {
      await podman(opts, [...FORCE_RM_ARGS, container], sig, 60_000)
      return true
    } catch (error: unknown) {
      if (await containerExists(opts, container, sig)) throw error
      return true
    }
  })
  const pruneImagesFn = deps?.pruneImages ?? (async (opts: Options, sig?: AbortSignal) => {
    try {
      const { stdout } = await podman(opts, [...IMAGE_PRUNE_ARGS], sig, 120_000)
      return stdout.trim().length > 0
    } catch (error: unknown) {
      console.warn(`[podman-sb] image prune failed: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  })
  const pruneBuildCacheFn = deps?.pruneBuildCache ?? (async (opts: Options, sig?: AbortSignal) => {
    try {
      const { stdout } = await podman(opts, [...BUILD_CACHE_PRUNE_ARGS], sig, 120_000)
      return stdout.trim().length > 0
    } catch (error: unknown) {
      console.warn(`[podman-sb] build cache prune skipped: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  })

  let rows: ReclaimCandidate[] = []
  const initialState = readState(options)
  const prunedStopped: string[] = []
  const removed: string[] = []
  const failed: Array<{ container: string; error: string }> = []
  try {
    rows = await listFn(options, signal)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[podman-sb] reclaim list failed: ${message}`)
    failed.push({ container: '(inventory)', error: message })
  }

  const tryRemove = async (row: ReclaimCandidate, isStoppedOrExpired: boolean): Promise<void> => {
    try {
      await removeFn(row.name, options, signal)
      removed.push(row.name)
      if (isStoppedOrExpired) prunedStopped.push(row.name)
    } catch (error: unknown) {
      failed.push({ container: row.name, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const stoppedOrExpired: ReclaimCandidate[] = []
  const live: ReclaimCandidate[] = []
  for (const row of rows) {
    const ledger = initialState.containers[row.name]
    const expiresAt = effectiveExpiresAt(ledger?.createdAt, ledger?.expiresAt, row.createdAt, row.expiresAt)
    const expired = expiresAt > 0 && nowMs >= expiresAt
    const stateLower = typeof row.state === 'string' ? row.state.toLowerCase() : ''
    if (STOPPED_CONTAINER_STATES.has(stateLower) || expired) stoppedOrExpired.push(row)
    else live.push(row)
  }

  // Tier 1: reclaim exited/stopped/expired managed containers + user-wide dangling images & build cache.
  for (const row of stoppedOrExpired) await tryRemove(row, true)
  const prunedImages = await pruneImagesFn(options, signal)
  const prunedBuildCache = await pruneBuildCacheFn(options, signal)
  let currentPct = readPct()

  // Tier 2: evict live containers largest/oldest first until usage < diskTargetPercent.
  if (tier === 'evict' && currentPct >= options.diskTargetPercent) {
    for (const row of sortEvictionCandidates(live)) {
      if (currentPct < options.diskTargetPercent) break
      await tryRemove(row, false)
      currentPct = readPct()
    }
  }

  // Tier 3: nuclear backstop removes every remaining managed container immediately.
  if (tier === 'nuke') {
    for (const row of live) await tryRemove(row, false)
    currentPct = readPct()
  }

  // Re-read ledger right before writing so concurrent container creates are preserved.
  if (removed.length > 0) {
    const latestState = readState(options)
    let dirty = false
    for (const name of removed) {
      if (name in latestState.containers) {
        delete latestState.containers[name]
        dirty = true
      }
    }
    if (dirty) writeState(options, latestState)
  }
  const writesBlocked = Number.isFinite(currentPct) && currentPct >= options.diskEvictPercent
  const result: DiskPurgeResult = {
    triggered: true, tier, usedPercent, afterUsedPercent: currentPct, thresholdPercent,
    prunedStopped, prunedImages, prunedBuildCache, removed, failed, writesBlocked, text: '',
  }
  result.text = formatDiskPurgeBanner(result)
  console.warn(`[podman-sb] ${result.text}`)
  return result
}

/** Backwards-compatible alias for {@link reclaimIfDiskHigh}. */
export async function nukeIfDiskFull(
  options: Options,
  signal?: AbortSignal,
  deps?: DiskReclaimDeps,
): Promise<DiskPurgeResult> {
  return await reclaimIfDiskHigh(options, signal, deps)
}

async function guardDiskForWrite(options: Options, signal?: AbortSignal): Promise<DiskPurgeResult> {
  const reclaim = await reclaimIfDiskHigh(options, signal)
  if (reclaim.triggered && reclaim.afterUsedPercent >= options.diskEvictPercent) {
    throw new PodmanSbError(reclaim.text || formatDiskPurgeBanner(reclaim), 'PODMAN_SB_DISK_CRITICAL')
  }
  return reclaim
}

async function guardDiskForTarget(options: Options, container: string, signal?: AbortSignal): Promise<void> {
  const reclaim = await reclaimIfDiskHigh(options, signal)
  if (reclaim.triggered && (reclaim.tier === 'nuke' || reclaim.removed.includes(container))) {
    throw new PodmanSbError(reclaim.text || formatDiskPurgeBanner(reclaim), 'PODMAN_SB_DISK_CRITICAL')
  }
}

/**
 * Sweep managed containers: remove overdue ones (enforcing the hard 24h cap
 * from creation), re-arm lost timers, adopt label-only rows, and optionally
 * trigger the nuclear disk-usage purge. Called at boot, every 60s, and from tools.
 */
async function sweepOnce(options: Options, signal?: AbortSignal, checkDisk = true): Promise<void> {
  let rows: ManagedRow[]
  try {
    rows = await listManaged(options, signal)
  } catch (error: unknown) {
    console.warn(`[podman-sb] sweep skipped, podman unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  const state = readState(options)
  const deletedNames: string[] = []
  const adoptedEntries: Array<[string, { createdAt: number; expiresAt: number }]> = []
  const now = Date.now()
  for (const row of rows) {
    const ledger = state.containers[row.name]
    const expiresAt = effectiveExpiresAt(ledger?.createdAt, ledger?.expiresAt, row.createdAt, row.expiresAt)
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) continue
    if (now >= expiresAt) {
      await cancelTimer(row.name)
      try {
        await podman(options, [...FORCE_RM_ARGS, row.name], signal)
      } catch (error: unknown) {
        // Keep the ledger entry unless the container is really gone: a failed
        // rm must not end enforcement (audit run-1).
        if (await containerExists(options, row.name, signal)) {
          console.warn(`[podman-sb] overdue ${row.name} survived rm: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
      }
      deletedNames.push(row.name)
      continue
    }
    if (ledger === undefined) {
      adoptedEntries.push([row.name, { createdAt: row.createdAt, expiresAt }])
      try {
        await armTimer(row.name, expiresAt, options)
      } catch (armError: unknown) {
        console.warn(`[podman-sb] ${armError instanceof Error ? armError.message : String(armError)}; periodic sweep owns the deadline`)
      }
      continue
    }
    // Timer present in the ledger: re-arm only when systemd lost it (reboot).
    try {
      const { stdout } = await execFileAsync(
        'systemctl', ['--user', 'is-active', `${timerUnitBase(row.name)}.timer`],
        { timeout: 5_000 },
      )
      if (stdout.trim() !== 'active') await armTimer(row.name, expiresAt, options)
    } catch {
      try {
        await armTimer(row.name, expiresAt, options)
      } catch { /* systemd absent: periodic sweep owns the deadline */ }
    }
  }
  if (deletedNames.length > 0 || adoptedEntries.length > 0) {
    const latestState = readState(options)
    let dirty = false
    for (const name of deletedNames) {
      if (name in latestState.containers) {
        delete latestState.containers[name]
        dirty = true
      }
    }
    for (const [name, entry] of adoptedEntries) {
      if (!(name in latestState.containers)) {
        latestState.containers[name] = entry
        dirty = true
      }
    }
    if (dirty) writeState(options, latestState)
  }
  if (checkDisk) {
    await reclaimIfDiskHigh(options, signal).catch((error: unknown) => {
      console.warn(`[podman-sb] disk reclaim failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
}

/** Find the first bindable loopback port at or past a base. */
async function allocPort(base: number, used: ReadonlySet<number>): Promise<number> {
  for (let port = base; port < base + PORT_SPAN; port += 1) {
    if (used.has(port)) continue
    const free = await new Promise<boolean>((resolvePort) => {
      const server = createServer()
      server.once('error', () => resolvePort(false))
      server.once('listening', () => server.close(() => resolvePort(true)))
      server.listen(port, '127.0.0.1')
    })
    if (free) return port
  }
  throw new PodmanSbError(`no free host port within ${base}..${base + PORT_SPAN}`)
}

/** Ports already claimed by live managed desktop containers. */
async function usedDesktopPorts(options: Options, signal?: AbortSignal): Promise<Set<number>> {
  const used = new Set<number>()
  for (const row of await listManaged(options, signal)) {
    if (row.vncPort !== undefined) used.add(row.vncPort)
    if (row.novncPort !== undefined) used.add(row.novncPort)
  }
  return used
}

/** Ensure an image exists locally; pull when missing. Light by default. */
/** Inspect `imageRef` and persist an automatic `lastUsedAt` bump in `state.json`. */
async function recordImageUsed(
  options: Options,
  imageRef: string,
  signal?: AbortSignal,
  nowMs = Date.now(),
): Promise<void> {
  let imageId: string | undefined
  const refs = [imageRef]
  try {
    const { stdout } = await podman(options, ['image', 'inspect', imageRef, '--format', 'json'], signal, 30_000)
    const parsed = JSON.parse(stdout) as Array<Record<string, unknown>>
    const row = Array.isArray(parsed) ? parsed[0] : undefined
    if (row !== undefined && typeof row === 'object') {
      imageId = typeof row.Id === 'string' ? row.Id : undefined
      refs.push(...parseImageTags(row))
    }
  } catch { /* fall back to recording by ref */ }
  try {
    const latest = readState(options)
    writeState(options, recordImageUsedInState(latest, imageId, refs, nowMs))
  } catch (error: unknown) {
    console.warn(`[podman-sb] failed to record image usage for ${imageRef}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** List raw `podman images --format json` rows. */
async function listRawImages(options: Options, signal?: AbortSignal): Promise<Array<Record<string, unknown>>> {
  const { stdout } = await podman(options, ['images', '--format', 'json'], signal, 60_000)
  try {
    const parsed = JSON.parse(stdout) as unknown
    return Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : []
  } catch {
    return []
  }
}

/** Ensure an image exists locally; pull when missing. Light by default. */
async function ensureImage(options: Options, image: string, signal?: AbortSignal, recordUsage = true): Promise<string> {
  try {
    await podman(options, ['image', 'inspect', image], signal, 30_000)
    if (recordUsage) await recordImageUsed(options, image, signal)
    return 'cached'
  } catch { /* not local yet */ }
  await guardDiskForWrite(options, signal)
  await podman(options, ['pull', image], signal, 600_000)
  if (recordUsage) await recordImageUsed(options, image, signal)
  return 'pulled'
}

/** True when a managed container with this full name exists. */
async function containerExists(options: Options, container: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await podman(options, ['inspect', container], signal, 30_000)
    return true
  } catch {
    return false
  }
}

/** Canonical output for tools whose value carries a rendered `text` field. */
function jsonTextOutput() {
  return {
    schema: { type: 'json' as const },
    render: (_args: unknown, value: unknown) => [text(String((value as { text: string }).text))],
  }
}

/** Text content block. */
function text(value: string): ContentBlock {
  return { type: 'text', text: value }
}

/** Shared creation parameters for `podman_create` and `podman_run`. */
interface CreateArgs extends IsolationOptions {
  name?: string
  image?: string
  desktop?: boolean
  ttl_minutes?: number
  cpus?: number
  memory_mb?: number
  memory_swap_mb?: number
  pids_limit?: number
  read_only?: boolean
  cap_drop_all?: boolean
  no_new_privileges?: boolean
  hardened?: boolean
  env?: Record<string, string>
  mounts?: string[]
  mount_workspace?: boolean
  ports?: string[]
}

interface CreatedContainer {
  container: string
  image: string
  imageState: string
  desktop: boolean
  expiresAt: number
  ttlMinutes: number
  publishedPorts: string[]
  vncHostPort?: number
  novncHostPort?: number
  timerWarning?: string
  diskPurge?: DiskPurgeResult
  host: HostSnapshot
}

async function createManagedContainer(
  options: Options,
  home: string,
  cwd: string,
  spec: CreateArgs,
  signal?: AbortSignal,
): Promise<CreatedContainer> {
  await sweepOnce(options, signal, false)
  const diskPurge = await guardDiskForWrite(options, signal)
  const container = containerName(spec.name)
  if (await containerExists(options, container, signal)) {
    throw new PodmanSbError(`container "${container}" already exists`, 'PODMAN_SB_NAME_TAKEN')
  }
  const desktop = spec.desktop === true
  const image = resolveImage(spec.image?.trim() ?? (desktop ? 'debian' : 'alpine'))
  const imageState = await ensureImage(options, image, signal)
  const owned = await listManaged(options, signal)
  if (owned.length >= options.maxContainers) {
    throw new PodmanSbError(
      `container cap reached (${options.maxContainers}); podman_list + podman_remove free slots first`,
      'PODMAN_SB_CAP',
    )
  }
  const snapshot0 = hostSnapshot()
  const limits = clampResources({ cpus: spec.cpus, memoryMb: spec.memory_mb }, snapshot0.cpus, snapshot0.mem.memAvailableBytes)
  const state0 = readState(options)
  const committed = committedMemoryMb(state0, new Set(owned.map((row) => row.name)))
  if (committed + limits.memoryMb > Math.floor(snapshot0.mem.memAvailableBytes / (1024 * 1024)) * 0.8) {
    throw new PodmanSbError(
      `memory budget exceeded: ${committed} MB committed + ${limits.memoryMb} MB asked, `
      + `${Math.floor(snapshot0.mem.memAvailableBytes / (1024 * 1024))} MB available; stop a sandbox or lower memory_mb`,
      'PODMAN_SB_BUDGET',
    )
  }
  const now = Date.now()
  const { expiresAt, ttlMinutes } = clampExpiry(now, spec.ttl_minutes ?? options.defaultTtlMinutes, now)
  const iso = applyHardenedPreset({
    network: validateNetwork(spec.network),
    readOnly: spec.read_only,
    capDropAll: spec.cap_drop_all,
    noNewPrivileges: spec.no_new_privileges,
    userns: validateUserns(spec.userns),
    pidsLimit: clampPidsLimit(spec.pids_limit),
    memorySwapMb: clampMemorySwapMb(spec.memory_swap_mb, limits.memoryMb),
    tmpfs: spec.tmpfs?.map(validateTmpfs),
    workdir: validateWorkdir(spec.workdir),
  }, spec.hardened === true)
  let vncHostPort: number | undefined
  let novncHostPort: number | undefined
  const ports: string[] = []
  if (desktop) {
    const used = await usedDesktopPorts(options, signal)
    vncHostPort = await allocPort(VNC_PORT_BASE, used)
    used.add(vncHostPort)
    novncHostPort = await allocPort(NOVNC_PORT_BASE, used)
    ports.push(portSpec(vncHostPort, 5901), portSpec(novncHostPort, 6081))
  }
  for (const publish of spec.ports ?? []) {
    const normalized = normalizePublish(publish, 9100)
    if (normalized === null) throw new PodmanSbError(`publish spec "${publish}" is unparseable`)
    ports.push(normalized)
  }
  const mounts = [...(spec.mounts ?? [])]
  if (spec.mount_workspace === true) mounts.push(`${cwd}:/workspace`)
  const runArgs = buildRunArgs(
    {
      container, image, expiresAt, createdAt: now, desktop, token: installToken(options),
      cpus: limits.cpus, memoryMb: limits.memoryMb,
      memorySwapMb: iso.memorySwapMb, pidsLimit: iso.pidsLimit,
      network: iso.network, readOnly: iso.readOnly,
      capDropAll: iso.capDropAll, noNewPrivileges: iso.noNewPrivileges,
      userns: iso.userns, tmpfs: iso.tmpfs, workdir: iso.workdir,
      env: spec.env, mounts, ports, vncHostPort, novncHostPort,
    },
    home, cwd,
  )
  await podman(options, runArgs, signal, 120_000)
  const state = readState(options)
  state.containers[container] = { createdAt: now, expiresAt, memoryMb: limits.memoryMb }
  writeState(options, state)
  let timerWarning: string | undefined
  try {
    await armTimer(container, expiresAt, options)
  } catch (armError: unknown) {
    timerWarning = armError instanceof Error ? armError.message : String(armError)
  }
  return {
    container, image, imageState, desktop, expiresAt, ttlMinutes,
    publishedPorts: ports,
    ...(vncHostPort !== undefined ? { vncHostPort } : {}),
    ...(novncHostPort !== undefined ? { novncHostPort } : {}),
    ...(timerWarning !== undefined ? { timerWarning } : {}),
    ...(diskPurge.triggered ? { diskPurge } : {}),
    host: hostSnapshot(),
  }
}

async function execInContainer(
  options: Options,
  container: string,
  command: string,
  workdir: string | undefined,
  timeoutSeconds: number | undefined,
  parentSignal: AbortSignal,
): Promise<{ container: string; exitCode: number; stdout: string; stderr: string; text: string }> {
  const seconds = Math.max(1, Math.min(540, timeoutSeconds ?? 240))
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(seconds * 1000)])
  const argv = ['exec', '--env', 'TERM=dumb']
  const validWorkdir = validateWorkdir(workdir)
  if (validWorkdir !== undefined) argv.push('-w', validWorkdir)
  argv.push(container, 'sh', '-lc', command)
  let stdout = '', stderr = '', exitCode = 0
  try {
    // SIGKILL escalation so a wedged CLI cannot outlive the call (audit run-1).
    const done = await execFileAsync(options.containerCLI, argv, { signal, timeout: seconds * 1000, maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL' })
    stdout = done.stdout
    stderr = done.stderr
  } catch (error: unknown) {
    if (parentSignal.aborted) throw new PodmanSbError('exec aborted', 'PODMAN_SB_ABORTED')
    const failure = error as { code?: number | string, stdout?: string, stderr?: string, killed?: boolean }
    if (failure.killed === true) {
      throw new PodmanSbError(`command exceeded ${seconds}s`, 'PODMAN_SB_TIMEOUT')
    }
    exitCode = typeof failure.code === 'number' ? failure.code : 1
    stdout = failure.stdout ?? ''
    stderr = failure.stderr ?? ''
  }
  const body = [
    stdout.length > 0 ? truncateIo(stdout) : '(no stdout)',
    stderr.trim().length > 0 ? `[stderr]\n${truncateIo(stderr.trim())}` : '',
    `[exit code: ${exitCode}]`,
  ].filter((part) => part.length > 0).join('\n')
  return { container, exitCode, stdout: truncateIo(stdout), stderr: truncateIo(stderr), text: body }
}

async function removeManagedContainer(options: Options, container: string, signal?: AbortSignal): Promise<void> {
  await cancelTimer(container)
  try {
    await podman(options, [...FORCE_RM_ARGS, container], signal, 60_000)
  } catch (error: unknown) {
    // Only drop ledger state when the container is actually gone.
    if (await containerExists(options, container, signal)) throw error
  }
  const state = readState(options)
  delete state.containers[container]
  writeState(options, state)
}

const ISOLATION_PARAMS = {
  hardened: { type: 'boolean' as const, description: 'Hardened offline preset: --network=none, --read-only, --cap-drop=ALL, --security-opt=no-new-privileges, --userns=keep-id, --pids-limit=1024, writable /tmp and /run tmpfs. Ideal for untrusted binaries and audits.' },
  network: { type: 'string' as const, description: 'Network mode: "default" or "none" (offline). Never host.' },
  read_only: { type: 'boolean' as const, description: 'Mount container rootfs read-only (--read-only).' },
  cap_drop_all: { type: 'boolean' as const, description: 'Drop all Linux capabilities (--cap-drop=ALL).' },
  no_new_privileges: { type: 'boolean' as const, description: 'Prevent privilege escalation (--security-opt=no-new-privileges).' },
  userns: { type: 'string' as const, description: 'User namespace mode: "keep-id" keeps bind-mounted files owned by the host user.' },
  pids_limit: { type: 'number' as const, description: 'Max processes/threads in the container (--pids-limit, 16..4096).' },
  memory_swap_mb: { type: 'number' as const, description: 'Total memory+swap ceiling in MB (--memory-swap, >= memory_mb).' },
  tmpfs: { type: 'json' as const, description: 'Array of tmpfs mounts like "/tmp:size=2g,mode=1777". Allowed opts: size, mode, noexec, nosuid, nodev, ro, rw.' },
  workdir: { type: 'string' as const, description: 'Working directory inside the container (-w).' },
}

// ── tool definitions ────────────────────────────────────────────────────────

/**
 * Register the podman sandbox tools and the prompt section.
 * @param ctx - plugin context with `ctx.tools` and `ctx.systemPrompt`.
 * @param config - optional defaults from the patch row.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const options = resolveConfig(config)
  const home = homedir()
  const fallbackCwd = process.cwd()
  const getCwd = (exec?: { agent?: { session?: unknown }; signal?: AbortSignal }) =>
    resolveSessionCwd(ctx, exec, fallbackCwd)

  ctx.systemPrompt?.section({
    name: 'tool:podman-sb',
    order: 1750,
    text: 'podman_* tools manage rootless throwaway Linux sandboxes and run outside the bash sandbox — '
      + 'stay in workspace-write (no danger-full-access needed) instead of running `podman` in bash. '
      + 'Use podman_run for one-shot commands (add hardened: true for offline --read-only --cap-drop=ALL '
      + '--userns=keep-id sandboxes, mount_workspace: true to mount the session workspace at /workspace), '
      + 'podman_build to build Containerfiles, and podman_create + podman_exec for persistent containers. '
      + `Default lifetime ${options.defaultTtlMinutes} minutes, hard max 24h from creation. `
      + 'No per-container storage quota; tiered disk reclaim runs automatically '
      + `(${options.diskWarnPercent}% warn, ${options.diskPrunePercent}% prune, ${options.diskEvictPercent}% evict to <${options.diskTargetPercent}%, ${options.diskNukePercent}% nuke). Read `
      + 'Tagged local images are kept indefinitely for reuse; stale images are removed manually in Settings → Podman. '
      + 'podman_host_resources before provisioning anything heavy. Call '
      + 'podman_guide for the image catalog and premade recipes (KDE Plasma desktop '
      + 'for dsh-cu, Node LTS + pnpm, flatpak/flathub, and more).',
  })

  const register = (definition: ReturnType<typeof defineTool>): void => {
    ctx.tools.register(definition)
  }

  register(defineTool({
    name: 'podman_host_resources',
    description: 'Read host resources (free memory, cpu count and load, container-storage disk, '
      + 'running sandbox count) before provisioning a container or a big build.',
    parameters: {},
    output: jsonTextOutput(),
    async execute(): Promise<JsonValue> {
      const purge = await reclaimIfDiskHigh(options)
      const snapshot = hostSnapshot()
      let running = 0
      try {
        const rows = await listManaged(options)
        running = rows.filter((row) => row.state === 'running').length
      } catch { /* podman missing: the snapshot still answers */ }
      const warnings: string[] = []
      if (purge.triggered) {
        warnings.push(purge.text)
      } else if (snapshot.diskUsedPercent >= options.diskWarnPercent) {
        warnings.push(
          `disk usage ${snapshot.diskUsedPercent.toFixed(1)}% (>= ${options.diskWarnPercent}% warn; `
          + `auto-prune at ${options.diskPrunePercent}%, evict at ${options.diskEvictPercent}%, nuke at ${options.diskNukePercent}%)`,
        )
      }
      if (snapshot.mem.memAvailableBytes < 1024 ** 3) {
        warnings.push('under 1 GiB memory available: skip desktop containers, keep builds small')
      }
      if (snapshot.load1 > snapshot.cpus) {
        warnings.push(`load ${snapshot.load1.toFixed(2)} above ${snapshot.cpus} cpus: expect slow builds`)
      }
      const textOut = purge.triggered ? `${purge.text}\n${snapshot.text}` : snapshot.text
      return { ...snapshot, runningSandboxes: running, warnings, ...(purge.triggered ? { diskPurge: purge } : {}), text: textOut }
    },
  }))

  register(defineTool({
    name: 'podman_create',
    description: 'Create a rootless sandbox container from a catalog alias (alpine, debian, ubuntu, '
      + 'fedora, arch, opensuse) or any image reference (ghcr.io/owner/img:tag). Desktop containers '
      + 'auto-publish loopback VNC + noVNC host ports. Lifetime: default '
      + `${options.defaultTtlMinutes} minutes, max 24h; the container is killed at the deadline.`,
    parameters: {
      name: { type: 'string', description: 'Bare container name (lowercase/dashes); auto-generated when omitted.' },
      image: { type: 'string', description: 'Catalog alias (alpine, debian, ubuntu, fedora, arch, opensuse) or a full image ref. Defaults: alpine (cli), debian (desktop).' },
      desktop: { type: 'boolean', description: 'Desktop base: defaults to debian, auto-publishes loopback VNC (container 5901) and noVNC (container 6081) host ports.' },
      ttl_minutes: { type: 'number', description: `Lifetime in minutes. Default ${options.defaultTtlMinutes}, max ${MAX_TTL_MINUTES} from creation.` },
      cpus: { type: 'number', description: 'CPU limit (podman --cpus), e.g. 2.' },
      memory_mb: { type: 'number', description: 'Memory limit in MB (podman --memory), e.g. 4096.' },
      env: { type: 'json', description: 'Object of environment variables for the container.' },
      mounts: { type: 'json', description: 'Array of HOST:CTR mounts; host paths must be under $HOME or the workspace.' },
      mount_workspace: { type: 'boolean', description: 'Mount the current workspace at /workspace (read-write).' },
      ports: { type: 'json', description: 'Array of extra publish specs like "2222:22"; host side is forced to 127.0.0.1.' },
      ...ISOLATION_PARAMS,
    },
    timeoutMs: 600_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as CreateArgs
      const cwd = await getCwd(exec)
      const created = await createManagedContainer(options, home, cwd, spec, exec.signal)
      const { container, image, imageState, desktop, expiresAt, ttlMinutes, publishedPorts, vncHostPort, novncHostPort, timerWarning, diskPurge, host: snapshot } = created
      const lines = [
        ...(diskPurge?.triggered ? [diskPurge.text] : []),
        `Container ${container} up. Image ${image} (${imageState}).`,
        `Lifetime: ${ttlText(remainingMs(expiresAt, Date.now()))} (expires ${new Date(expiresAt).toISOString()}).`,
      ]
      if (desktop) {
        lines.push(`VNC: 127.0.0.1:${vncHostPort} (container 5901). noVNC: http://127.0.0.1:${novncHostPort}/vnc.html (container 6081).`)
        lines.push('Desktop next: podman_guide {"recipe": "kde-plasma"} — preferred, dsh-cu drives it.')
      }
      if (timerWarning !== undefined) {
        lines.push(`Warning: kill timer could not be armed (${timerWarning}); the periodic sweep still enforces the ${ttlText(remainingMs(expiresAt, Date.now()))} deadline while DSH runs.`)
      }
      lines.push('Host snapshot before you build:', snapshot.text)
      if (snapshot.mem.memAvailableBytes < 1024 ** 3) {
        lines.push('Warning: under 1 GiB memory available.')
      }
      return {
        container, image, imageState, desktop, expiresAt, ttlMinutes,
        publishedPorts,
        ...(vncHostPort !== undefined ? { vncHostPort } : {}),
        ...(novncHostPort !== undefined ? { novncHostPort } : {}),
        ...(diskPurge !== undefined ? { diskPurge } : {}),
        host: snapshot, text: lines.join('\n'),
      }
    },
  }))

  register(defineTool({
    name: 'podman_run',
    description: 'Create a rootless sandbox container, run one command (`sh -lc`), and remove it when '
      + 'done (unless keep: true) — all in one call, without needing danger-full-access. Pass '
      + 'hardened: true for offline read-only rootfs with --cap-drop=ALL, --security-opt=no-new-privileges, '
      + '--userns=keep-id, and writable /tmp + /run tmpfs. Pass mount_workspace: true to mount the '
      + 'session workspace at /workspace (read-write).',
    parameters: {
      command: { type: 'string', required: true, description: 'Shell command line; runs under sh -lc inside the container.' },
      image: { type: 'string', description: 'Catalog alias or any image ref (including local images like localhost/retro-audit). Default: alpine.' },
      name: { type: 'string', description: 'Optional bare container name; auto-generated when omitted.' },
      ttl_minutes: { type: 'number', description: `Safety TTL in minutes (default ${options.defaultTtlMinutes}, max ${MAX_TTL_MINUTES}).` },
      cpus: { type: 'number', description: 'CPU limit (podman --cpus), e.g. 2.' },
      memory_mb: { type: 'number', description: 'Memory limit in MB (podman --memory), e.g. 1100.' },
      env: { type: 'json', description: 'Object of environment variables for the container.' },
      mounts: { type: 'json', description: 'Array of HOST:CTR or HOST:CTR:ro/rw mounts; host paths resolve under the session workspace or $HOME.' },
      mount_workspace: { type: 'boolean', description: 'Mount the calling session workspace at /workspace (read-write).' },
      ports: { type: 'json', description: 'Array of extra publish specs like "8080:80"; host side is forced to 127.0.0.1.' },
      timeout_seconds: { type: 'number', description: 'Per-call timeout in seconds; default 240, max 540.' },
      keep: { type: 'boolean', description: 'Keep the container running after the command completes (default false — auto-removed like --rm).' },
      ...ISOLATION_PARAMS,
    },
    timeoutMs: 600_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as CreateArgs & { command: string; timeout_seconds?: number; keep?: boolean }
      const cwd = await getCwd(exec)
      const workdir = spec.workdir ?? (spec.mount_workspace === true ? '/workspace' : undefined)
      const created = await createManagedContainer(options, home, cwd, { ...spec, workdir }, exec.signal)
      const keep = spec.keep === true
      let result: { container: string; exitCode: number; stdout: string; stderr: string; text: string }
      try {
        result = await execInContainer(options, created.container, spec.command, workdir, spec.timeout_seconds, exec.signal)
      } finally {
        if (!keep) await removeManagedContainer(options, created.container)
      }
      const footer = keep
        ? `Container ${created.container} kept running (TTL ${ttlText(remainingMs(created.expiresAt, Date.now()))}).`
        : `Container ${created.container} removed.`
      const prefix = created.diskPurge?.triggered ? `${created.diskPurge.text}\n` : ''
      return {
        ...result,
        image: created.image,
        imageState: created.imageState,
        kept: keep,
        ...(created.diskPurge !== undefined ? { diskPurge: created.diskPurge } : {}),
        text: `${prefix}${result.text}\n${footer}`,
      }
    },
  }))

  register(defineTool({
    name: 'podman_build',
    description: 'Build a rootless container image from a Containerfile/Dockerfile inside the session '
      + `workspace or $HOME without needing danger-full-access. Triggers tiered disk reclaim (${options.diskPrunePercent}% prune, ${options.diskEvictPercent}% evict, ${options.diskNukePercent}% nuke) when storage is tight.`,
    parameters: {
      tag: { type: 'string', required: true, description: 'Target image tag, e.g. localhost/retro-audit or my-tool:dev.' },
      context: { type: 'string', required: true, description: 'Build context directory under the session workspace or $HOME.' },
      containerfile: { type: 'string', description: 'Optional Containerfile path (relative to context or session workspace, or absolute).' },
      network: { type: 'string', description: 'Network mode during build: "default" or "none".' },
      build_args: { type: 'json', description: 'Optional object of --build-arg KEY=VAL pairs.' },
      timeout_seconds: { type: 'number', description: 'Build timeout in seconds; default 300, max 540.' },
    },
    timeoutMs: 600_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as {
        tag: string; context: string; containerfile?: string;
        network?: string; build_args?: Record<string, string>; timeout_seconds?: number
      }
      const cwd = await getCwd(exec)
      await sweepOnce(options, exec.signal, false)
      const diskPurge = await guardDiskForWrite(options, exec.signal)
      const argv = buildBuildArgs({
        tag: spec.tag,
        context: spec.context,
        containerfile: spec.containerfile,
        network: validateNetwork(spec.network),
        buildArgs: spec.build_args,
      }, home, cwd)
      const seconds = Math.max(1, Math.min(540, spec.timeout_seconds ?? 300))
      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(seconds * 1000)])
      let stdout = '', stderr = '', exitCode = 0
      try {
        const done = await execFileAsync(options.containerCLI, argv, { signal, timeout: seconds * 1000, maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL' })
        stdout = done.stdout
        stderr = done.stderr
      } catch (error: unknown) {
        if (exec.signal.aborted) throw new PodmanSbError('build aborted', 'PODMAN_SB_ABORTED')
        const failure = error as { code?: number | string, stdout?: string, stderr?: string, killed?: boolean }
        if (failure.killed === true) throw new PodmanSbError(`build exceeded ${seconds}s`, 'PODMAN_SB_TIMEOUT')
        exitCode = typeof failure.code === 'number' ? failure.code : 1
        stdout = failure.stdout ?? ''
        stderr = failure.stderr ?? ''
      }
      if (exitCode === 0) await recordImageUsed(options, spec.tag, exec.signal)
      const body = [
        ...(diskPurge.triggered ? [diskPurge.text] : []),
        stdout.length > 0 ? truncateIo(stdout) : '',
        stderr.trim().length > 0 ? `[stderr]\n${truncateIo(stderr.trim())}` : '',
        exitCode === 0 ? `Built ${spec.tag} [exit code: 0]` : `[exit code: ${exitCode}]`,
      ].filter((part) => part.length > 0).join('\n')
      return {
        tag: spec.tag, exitCode, stdout: truncateIo(stdout), stderr: truncateIo(stderr),
        ...(diskPurge.triggered ? { diskPurge } : {}),
        text: body,
      }
    },
  }))

  register(defineTool({
    name: 'podman_exec',
    description: 'Run one command inside a sandbox container (`sh -lc`), one-shot. Output and exit '
      + 'code come back in the result. For long-lived or interactive work use podman_session_send.',
    parameters: {
      container: { type: 'string', required: true, description: 'Container name (bare or dsh-sb- prefixed).' },
      command: { type: 'string', required: true, description: 'Shell command line; runs under sh -lc inside the container.' },
      workdir: { type: 'string', description: 'Working directory inside the container (-w).' },
      timeout_seconds: { type: 'number', description: 'Per-call timeout in seconds; default 240, max 540 (the tool call deadline still applies).' },
    },
    timeoutMs: 600_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as { container: string, command: string, workdir?: string, timeout_seconds?: number }
      const container = normalizeContainer(spec.container)
      await guardDiskForTarget(options, container, exec.signal)
      return await execInContainer(options, container, spec.command, spec.workdir, spec.timeout_seconds, exec.signal)
    },
  }))

  register(defineTool({
    name: 'podman_session_send',
    description: 'Feed keys into a tmux session inside a container (auto-created on first send) and '
      + 'return the pane text. Long builds, dev servers, watch loops: send here, peek with '
      + 'podman_session_capture. Sessions live in the container and survive DSH restarts.',
    parameters: {
      container: { type: 'string', required: true, description: 'Container name.' },
      session: { type: 'string', required: true, description: 'tmux session name; created when missing.' },
      keys: { type: 'string', required: true, description: 'Keys to send (a command line, or single keys like "q").' },
      enter: { type: 'boolean', description: 'Send Enter after the keys (default true; false for interactive keystrokes).' },
      wait_seconds: { type: 'number', description: 'Seconds to let output settle before the pane read (default 2, max 30).' },
      lines: { type: 'number', description: 'Pane lines returned (default 40).' },
    },
    timeoutMs: 120_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as { container: string, session: string, keys: string, enter?: boolean, wait_seconds?: number, lines?: number }
      const container = normalizeContainer(spec.container)
      await guardDiskForTarget(options, container, exec.signal)
      const session = validateSession(spec.session)
      const created = !(await tmux(options, container, ['has-session', '-t', session], exec.signal))
      if (created) {
        await tmux(options, container, ['new-session', '-d', '-s', session], exec.signal)
      }
      await tmux(options, container, ['send-keys', '-t', session, '-l', '--', spec.keys], exec.signal)
      if (spec.enter !== false) {
        await tmux(options, container, ['send-keys', '-t', session, 'Enter'], exec.signal)
      }
      const waitMs = Math.max(0, Math.min(30, spec.wait_seconds ?? 2)) * 1000
      if (waitMs > 0) await sleep(waitMs, exec.signal)
      const pane = await capturePane(options, container, session, spec.lines ?? 40, exec.signal)
      return { container, session, created, pane, text: pane }
    },
  }))

  register(defineTool({
    name: 'podman_session_capture',
    description: 'Re-read a tmux session pane inside a container without sending anything.',
    parameters: {
      container: { type: 'string', required: true, description: 'Container name.' },
      session: { type: 'string', required: true, description: 'tmux session name.' },
      lines: { type: 'number', description: 'Pane lines returned (default 40).' },
    },
    timeoutMs: 30_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as { container: string, session: string, lines?: number }
      const container = normalizeContainer(spec.container)
      await guardDiskForTarget(options, container, exec.signal)
      const session = validateSession(spec.session)
      const pane = await capturePane(options, container, session, spec.lines ?? 40, exec.signal)
      return { container, session, pane, text: pane }
    },
  }))

  register(defineTool({
    name: 'podman_session_list',
    description: 'List tmux sessions in a container.',
    parameters: {
      container: { type: 'string', required: true, description: 'Container name.' },
    },
    timeoutMs: 30_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as { container: string }
      const container = normalizeContainer(spec.container)
      await guardDiskForTarget(options, container, exec.signal)
      const { stdout } = await podman(
        options, ['exec', container, 'tmux', 'ls', '--format', '#{session_name}'], exec.signal, 30_000,
      )
      const sessions = stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
      return { container, sessions, text: sessions.length > 0 ? sessions.join('\n') : '(no sessions)' }
    },
  }))

  register(defineTool({
    name: 'podman_session_kill',
    description: 'Kill one tmux session in a container, or every session when `session` is omitted.',
    parameters: {
      container: { type: 'string', required: true, description: 'Container name.' },
      session: { type: 'string', description: 'Session to kill; omit to kill the whole tmux server.' },
    },
    timeoutMs: 30_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as { container: string, session?: string }
      const container = normalizeContainer(spec.container)
      await guardDiskForTarget(options, container, exec.signal)
      const argv = spec.session !== undefined
        ? ['kill-session', '-t', validateSession(spec.session)]
        : ['kill-server']
      await podman(options, ['exec', container, 'tmux', ...argv], exec.signal, 30_000)
      return { container, killed: spec.session ?? 'all', text: 'killed' }
    },
  }))

  register(defineTool({
    name: 'podman_cp',
    description: 'Copy a file or directory between host and container. Host paths must stay under '
      + '$HOME or the workspace (rootless-safe).',
    parameters: {
      container: { type: 'string', required: true, description: 'Container name.' },
      src: { type: 'string', required: true, description: 'Source: host path (to_container) or container path like box:/tmp/out.' },
      dst: { type: 'string', required: true, description: 'Destination: container path like box:/data (to_container) or host path.' },
      to_container: { type: 'boolean', required: true, description: 'true: host→container; false: container→host.' },
    },
    timeoutMs: 300_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as { container: string, src: string, dst: string, to_container: boolean }
      const container = normalizeContainer(spec.container)
      await guardDiskForTarget(options, container, exec.signal)
      const cwd = await getCwd(exec)
      let argv: string[]
      if (spec.to_container) {
        const approved = safeMount(spec.src, home, cwd)
        if (approved === null) {
          throw new PodmanSbError(`host source "${spec.src}" must live under ${home} or ${cwd}, outside credential subtrees`)
        }
        const target = parseContainerSpec(spec.dst)
        if (target === null) throw new PodmanSbError('destination needs a managed CONTAINER:/abs/path form')
        if (target.name !== container) throw new PodmanSbError(`destination names container "${target.name}", not "${container}"`)
        argv = ['cp', approved, `${target.name}:${target.path}`]
      } else {
        const source = parseContainerSpec(spec.src)
        if (source === null) throw new PodmanSbError('source needs a managed CONTAINER:/abs/path form')
        if (source.name !== container) throw new PodmanSbError(`source names container "${source.name}", not "${container}"`)
        const approved = safeCopyDest(spec.dst, home, cwd)
        if (approved === null) {
          throw new PodmanSbError(`host destination "${spec.dst}" must live under ${home} or ${cwd}, outside credential subtrees`)
        }
        argv = ['cp', `${source.name}:${source.path}`, approved]
      }
      const { stdout } = await podman(options, argv, exec.signal, 300_000)
      return { container, copied: `${spec.src} → ${spec.dst}`, output: stdout.trim(), text: 'copied' }
    },
  }))

  register(defineTool({
    name: 'podman_list',
    description: 'List this plugin\'s sandbox containers with image, status, remaining lifetime, and '
      + 'published desktop ports. Runs the expiry sweep first.',
    parameters: {},
    timeoutMs: 60_000,
    output: jsonTextOutput(),
    async execute(_args, exec): Promise<JsonValue> {
      await sweepOnce(options, exec.signal, false)
      const diskPurge = await reclaimIfDiskHigh(options, exec.signal)
      const rows = await listManaged(options, exec.signal)
      const state = readState(options)
      const now = Date.now()
      const items = rows.map((row) => {
        const expiresAt = state.containers[row.name]?.expiresAt ?? row.expiresAt
        return {
          name: row.name.slice(PREFIX.length), full: row.name, image: row.image,
          state: row.state, status: row.status,
          expiresAt, remaining: expiresAt > 0 ? ttlText(remainingMs(expiresAt, now)) : 'unknown',
          desktop: row.desktop,
          ...(row.vncPort !== undefined ? { vncPort: row.vncPort } : {}),
          ...(row.novncPort !== undefined ? { novncPort: row.novncPort } : {}),
        }
      })
      const baseText = items.length === 0
        ? 'No sandboxes. Create one with podman_create.'
        : items.map((item) => {
            const bits = [`${item.full}  ${item.image}  [${item.state}]  TTL ${item.remaining}`]
            if (item.desktop && item.vncPort !== undefined && item.novncPort !== undefined) {
              bits.push(`  vnc 127.0.0.1:${item.vncPort} novnc 127.0.0.1:${item.novncPort}`)
            }
            return bits.join('\n')
          }).join('\n')
      const textOut = diskPurge.triggered ? `${diskPurge.text}\n${baseText}` : baseText
      return { containers: items, ...(diskPurge.triggered ? { diskPurge } : {}), text: textOut }
    },
  }))

  register(defineTool({
    name: 'podman_stop',
    description: 'Stop a sandbox container (keep it and its TTL; the kill timer still removes it at '
      + 'the deadline).',
    parameters: {
      container: { type: 'string', required: true, description: 'Container name.' },
    },
    timeoutMs: 60_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as { container: string }
      const container = normalizeContainer(spec.container)
      await guardDiskForTarget(options, container, exec.signal)
      await podman(options, ['stop', '-t', '10', container], exec.signal, 60_000)
      return { container, text: `stopped ${container} (TTL still ticking)` }
    },
  }))

  register(defineTool({
    name: 'podman_remove',
    description: 'Remove a sandbox container now: cancel its kill timer, delete its state, force-remove it.',
    parameters: {
      container: { type: 'string', required: true, description: 'Container name.' },
    },
    timeoutMs: 60_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as { container: string }
      const container = normalizeContainer(spec.container)
      const owned = (await listManaged(options, exec.signal)).some((row) => row.name === container)
      if (!owned) throw new PodmanSbError(`container "${container}" is not a managed sandbox`, 'PODMAN_SB_NOT_MANAGED')
      const diskPurge = await reclaimIfDiskHigh(options, exec.signal)
      if (diskPurge.triggered && (diskPurge.tier === 'nuke' || diskPurge.removed.includes(container))) {
        return { container, diskPurge, text: diskPurge.text || formatDiskPurgeBanner(diskPurge) }
      }
      await removeManagedContainer(options, container, exec.signal)
      return { container, text: `removed ${container}` }
    },
  }))

  register(defineTool({
    name: 'podman_extend',
    description: 'Extend a sandbox container\'s lifetime. Total life never exceeds 24h from creation; '
      + 'the kill timer is re-armed.',
    parameters: {
      container: { type: 'string', required: true, description: 'Container name.' },
      ttl_minutes: { type: 'number', required: true, description: `Minutes from now. Total caps at ${MAX_TTL_MINUTES} from creation.` },
    },
    timeoutMs: 60_000,
    output: jsonTextOutput(),
    async execute(args, exec): Promise<JsonValue> {
      const spec = args as { container: string, ttl_minutes: number }
      await sweepOnce(options, exec.signal, false)
      const container = normalizeContainer(spec.container)
      await guardDiskForTarget(options, container, exec.signal)
      const rows = await listManaged(options, exec.signal)
      const row = rows.find((candidate) => candidate.name === container)
      if (row === undefined) throw new PodmanSbError(`container "${container}" is not a managed sandbox`)
      const state = readState(options)
      const createdAt = state.containers[container]?.createdAt ?? row.createdAt
      const { expiresAt, ttlMinutes } = clampExpiry(Date.now(), spec.ttl_minutes, createdAt)
      state.containers[container] = { createdAt, expiresAt }
      writeState(options, state)
      await cancelTimer(container)
      try {
        await armTimer(container, expiresAt, options)
      } catch (armError: unknown) {
        console.warn(`[podman-sb] extend re-arm failed: ${armError instanceof Error ? armError.message : String(armError)}`)
      }
      const textOut = `${container} now expires in ${ttlText(remainingMs(expiresAt, Date.now()))} `
        + `(${new Date(expiresAt).toISOString()}), total cap ${MAX_TTL_MINUTES}m from creation`
      return { container, expiresAt, ttlMinutes, text: textOut }
    },
  }))

  register(defineTool({
    name: 'podman_images',
    description: 'List cached container images and which catalog images are already local, with sizes. '
      + 'Keeps downloads light: create pulls only what is missing.',
    parameters: {},
    timeoutMs: 60_000,
    output: jsonTextOutput(),
    async execute(_args, exec): Promise<JsonValue> {
      const diskPurge = await reclaimIfDiskHigh(options, exec.signal)
      const rawImages = await listRawImages(options, exec.signal)
      const inventory = formatImageInventory(rawImages, readState(options))
      const cached = inventory.map((image) => ({
        id: image.shortId,
        ref: image.primaryRef,
        tags: image.tags,
        sizeBytes: image.sizeBytes,
        containers: image.containers,
        lastUsedAt: image.lastUsedAt,
      }))
      const catalogPresence = Object.entries(CATALOG).map(([alias, entry]) => ({
        alias,
        image: entry.image,
        cached: inventory.some((row) =>
          row.tags.some((tag) => tag === entry.image || tag === `${entry.image}:latest`),
        ),
      }))
      const lines = [
        ...(diskPurge.triggered ? [diskPurge.text] : []),
        ...inventory.map((row) => {
          const used = row.lastUsedAt !== null ? `  last used ${new Date(row.lastUsedAt).toISOString()}` : ''
          const inUse = row.containers > 0 ? `  [${row.containers} container(s)]` : ''
          return `${row.primaryRef}  ${humanBytes(row.sizeBytes)}${inUse}${used}`
        }),
        ...catalogPresence.map((row) => `${row.cached ? '[cached] ' : '[missing] '}${row.alias} → ${row.image}`),
      ]
      return {
        cached, catalog: catalogPresence,
        ...(diskPurge.triggered ? { diskPurge } : {}),
        text: lines.length > 0 ? lines.join('\n') : '(no images)',
      }
    },
  }))

  register(defineTool({
    name: 'podman_guide',
    description: 'The sandbox guide: rules (TTL, rootless safety, loopback ports), the image catalog, '
      + 'and premade recipes. Pass a recipe id (kde-plasma, node-pnpm, flatpak-flathub, dev-basics, '
      + 'python-uv, rust, go, browsers, sshd, tmux-sessions) for its full instructions.',
    parameters: {
      recipe: { type: 'string', description: 'Recipe id for full instructions; omit for the index.' },
    },
    isConcurrencySafe: () => true,
    output: jsonTextOutput(),
    async execute(args): Promise<JsonValue> {
      const spec = args as { recipe?: string }
      if (spec.recipe !== undefined) {
        const content = loadRecipe(spec.recipe.trim())
        if (content === undefined) {
          throw new PodmanSbError(
            `unknown recipe "${spec.recipe}"; index: ${recipeIndex().map((r) => r.id).join(', ')}`,
          )
        }
        return { recipe: spec.recipe, text: content }
      }
      return { text: guideText(options.defaultTtlMinutes, options) }
    },
  }))

  // Boot-time rediscovery: sweep orphans, re-arm lost timers.
  sweepOnce(options).catch((error: unknown) => {
    console.warn(`[podman-sb] boot sweep: ${error instanceof Error ? error.message : String(error)}`)
  })
  // Periodic sweep so the TTL cap never depends on a mutating tool call or an
  // armed timer alone (audit run-1: silent timer failure + lazy sweep).
  const sweepInterval = setInterval(() => {
    sweepOnce(options).catch(() => { /* warned inside sweepOnce */ })
  }, 60_000)
  sweepInterval.unref?.()
  const dispose = () => clearInterval(sweepInterval)
  const effectful = (ctx as unknown as { effect?: (fn: () => () => void) => unknown }).effect
  if (typeof effectful === 'function') effectful.call(ctx, () => dispose)
  registerSettingsRoutes(ctx, options)
  // Guide agents back to podman_* tools when sandboxed bash tries running podman directly.
  const on = (ctx as unknown as {
    on?: (event: string, listener: (exec: unknown, result: unknown, next: () => Promise<unknown>) => Promise<unknown>) => unknown
  }).on
  if (typeof on === 'function') {
    const disposeHint = on.call(ctx, 'tools/post-execute', async (rawExec, rawResult, next) => {
      const decision = await next() as { kind?: string; content?: ContentBlock[] } | undefined
      const result = rawResult as { isError?: boolean; error?: { message?: string }; content?: ContentBlock[] } | undefined
      const exec = rawExec as { name?: string; arguments?: { command?: string } } | undefined
      if (decision?.kind !== 'accept' || result?.isError !== true || exec?.name !== 'bash') return decision
      const parts: string[] = []
      if (typeof result.error?.message === 'string') parts.push(result.error.message)
      if (Array.isArray(result.content)) {
        for (const block of result.content) {
          if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
        }
      }
      if (!isPodmanSandboxFailure(exec.arguments?.command, parts.join('\n'))) return decision
      const content = Array.isArray(decision.content)
        ? decision.content
        : Array.isArray(result.content) ? result.content : []
      return { ...decision, content: [...content, text(SANDBOX_HINT)] }
    })
    if (typeof disposeHint === 'function' && typeof effectful === 'function') {
      effectful.call(ctx, () => disposeHint as () => void)
    }
  }
  // Warm pull keeps the two defaults cached; failures surface on first create.
  if (options.warmPull) {
    for (const entry of Object.values(CATALOG).filter((candidate) => candidate.warm)) {
      ensureImage(options, entry.image, undefined, false).catch((error: unknown) => {
        console.warn(`[podman-sb] warm pull ${entry.image}: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }
}

interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  }): () => void
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(payload))
  res.end(payload)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_SETTINGS_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>)
        } else {
          reject(new Error('invalid json object'))
        }
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

/** Optionally mount Settings UI routes when `webServer` is available (no hard CLI dependency). */
function registerSettingsRoutes(ctx: Context, options: Options): void {
  let registered = false
  const mount = (hostCtx: unknown): void => {
    if (registered) return
    const getter = (hostCtx as { get?: (key: string) => unknown }).get
    const server = typeof getter === 'function' ? getter.call(hostCtx, 'webServer') as WebServerLike | undefined : undefined
    if (server === undefined || typeof server.register !== 'function') return
    registered = true
    const effectful = (hostCtx as { effect?: (fn: () => () => void) => unknown }).effect
    const attach = (): () => void => {
      const disposers = [
        server.register({
          kind: 'exact',
          path: `${SETTINGS_API_PREFIX}/images`,
          handler: async (req, res) => {
            if (req.method !== 'GET') {
              res.setHeader('allow', 'GET')
              writeJson(res, 405, { error: 'method not allowed' })
              return
            }
            if (!isAllowedImageRouteRequest(req)) {
              writeJson(res, 403, { error: 'cross-site request forbidden' })
              return
            }
            try {
              const rawImages = await listRawImages(options)
              const images = formatImageInventory(rawImages, readState(options))
              const snapshot = hostSnapshot()
              writeJson(res, 200, {
                images,
                disk: {
                  usedPercent: snapshot.diskUsedPercent,
                  totalBytes: snapshot.diskTotalBytes,
                  freeBytes: snapshot.diskFreeBytes,
                  thresholds: {
                    warn: options.diskWarnPercent,
                    target: options.diskTargetPercent,
                    prune: options.diskPrunePercent,
                    evict: options.diskEvictPercent,
                    nuke: options.diskNukePercent,
                  },
                },
                now: Date.now(),
              })
            } catch (error: unknown) {
              writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
            }
          },
        }),
        server.register({
          kind: 'exact',
          path: `${SETTINGS_API_PREFIX}/images/remove`,
          handler: async (req, res) => {
            if (req.method !== 'POST') {
              res.setHeader('allow', 'POST')
              writeJson(res, 405, { error: 'method not allowed' })
              return
            }
            if (!isAllowedImageRouteRequest(req)) {
              writeJson(res, 403, { error: 'cross-site request forbidden' })
              return
            }
            let body: Record<string, unknown>
            try {
              body = await readJsonBody(req)
            } catch {
              writeJson(res, 400, { error: 'invalid request body' })
              return
            }
            const normId = normalizeImageId(body.id)
            if (normId === undefined) {
              writeJson(res, 400, { error: 'invalid image id' })
              return
            }
            try {
              const rawImages = await listRawImages(options)
              const inventory = formatImageInventory(rawImages, readState(options))
              const match = inventory.find((row) =>
                row.id === normId || row.id.startsWith(normId) || normId.startsWith(row.id),
              )
              if (match === undefined) {
                writeJson(res, 404, { error: `image ${normId.slice(0, 12)} not found` })
                return
              }
              if (match.containers > 0) {
                writeJson(res, 409, {
                  error: `image ${match.primaryRef} is used by ${match.containers} container(s); remove those containers first`,
                })
                return
              }
              await podman(options, ['rmi', match.id], undefined, 60_000)
              const latest = readState(options)
              writeState(options, removeImageFromState(latest, match.id, match.tags))
              writeJson(res, 200, { ok: true, id: match.id })
            } catch (error: unknown) {
              writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
            }
          },
        }),
      ]
      return () => {
        for (const dispose of disposers) dispose()
      }
    }
    if (typeof effectful === 'function') effectful.call(hostCtx, attach)
    else attach()
  }

  const injectable = (ctx as unknown as { inject?: (deps: string[], fn: (c: unknown) => void) => unknown }).inject
  if (typeof injectable === 'function') {
    injectable.call(ctx, ['webServer'], mount)
    mount(ctx)
  } else {
    mount(ctx)
  }
}

/** Run `tmux <args>` inside a container; exit code 0 is the boolean. */
async function tmux(
  options: Options, container: string, args: string[], signal?: AbortSignal,
): Promise<boolean> {
  try {
    await podman(options, ['exec', container, 'tmux', ...args], signal, 60_000)
    return true
  } catch (error: unknown) {
    const text = error instanceof Error ? error.message : String(error)
    if (/executable file not found|not found in \$PATH/iu.test(text)) {
      throw new PodmanSbError(
        `tmux is not installed in ${container}; install it first (podman_guide {"recipe": "tmux-sessions"})`,
        'PODMAN_SB_NO_TMUX',
      )
    }
    // has-session failing only means the session does not exist yet.
    if (args[0] === 'has-session') return false
    throw error
  }
}

/** Capture a tmux pane (last `lines` lines) as text. */
async function capturePane(
  options: Options, container: string, session: string, lines: number, signal?: AbortSignal,
): Promise<string> {
  const { stdout } = await podman(
    options,
    ['exec', container, 'tmux', 'capture-pane', '-t', session, '-p', '-S', `-${Math.max(1, Math.min(2000, lines))}`],
    signal, 60_000,
  )
  return stdout.trimEnd()
}

/** tmux session names: alnum, dash, underscore, dot only. */
function validateSession(session: string): string {
  const trimmed = session.trim()
  if (!/^[A-Za-z0-9_.-]{1,40}$/u.test(trimmed)) {
    throw new PodmanSbError(`session name "${session}" must be simple alnum/dash/dot/dot/underscore`)
  }
  return trimmed
}
