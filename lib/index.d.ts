import type { Context } from '@deepseek-ai/cordis';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "podman-sb";
/** The tool registry every `podman_*` tool registers into, plus the prompt seam. */
export declare const inject: string[];
/** Every container this plugin manages carries this name prefix. */
export declare const PREFIX = "dsh-sb-";
/** Label namespace stamped on managed containers. */
export declare const LABEL_MANAGED = "dsh-podman-sb.managed";
/** Default container lifetime when the agent sets none. */
export declare const DEFAULT_TTL_MINUTES = 30;
/** Hard lifetime cap from creation, no matter how often the agent extends. */
export declare const MAX_TTL_MINUTES: number;
/** Default storage usage percentage that warns in host snapshots. */
export declare const DEFAULT_DISK_WARN_PERCENT = 80;
/** Default hysteresis target percentage where Tier 2 eviction stops. */
export declare const DEFAULT_DISK_TARGET_PERCENT = 82;
/** Default storage usage percentage that triggers Tier 1 zero-data-loss prune. */
export declare const DEFAULT_DISK_PRUNE_PERCENT = 85;
/** Default storage usage percentage that triggers Tier 2 largest/oldest eviction. */
export declare const DEFAULT_DISK_EVICT_PERCENT = 90;
/** Default storage usage percentage that triggers Tier 3 nuclear cleanup. */
export declare const DEFAULT_DISK_NUKE_PERCENT = 95;
/** Tier 1 image prune args: dangling untagged images only — never `-a`/`--all`. */
export declare const IMAGE_PRUNE_ARGS: readonly ["image", "prune", "-f"];
/** Tier 1 build-cache prune args: persistent `--mount=type=cache` only — never `-a`/`--all`. */
export declare const BUILD_CACHE_PRUNE_ARGS: readonly ["image", "prune", "-f", "--build-cache"];
/** Force-removal args for Podman 5.x (`-tf` is misparsed as `-t f`). */
export declare const FORCE_RM_ARGS: readonly ["rm", "-f", "-t", "0"];
/** Format a millisecond countdown as a systemd `--on-active` duration (explicit seconds). */
export declare function formatSystemdOnActive(remainingMs: number): string;
/** First host port tried for a desktop container's VNC publish. */
export declare const VNC_PORT_BASE = 5901;
/** First host port tried for a desktop container's noVNC publish. */
export declare const NOVNC_PORT_BASE = 6081;
/** Go-to image catalog. Aliases resolve on create; any full ref also works. */
export interface CatalogEntry {
    /** Fully qualified image reference pulled on demand. */
    image: string;
    /** One-line pitch the guide shows. */
    tagline: string;
    /** True when the entry is a sane desktop base (KDE, flatpak). */
    desktop: boolean;
    /** Warmed at plugin boot when `warmPull` is on. */
    warm: boolean;
}
export declare const CATALOG: Record<string, CatalogEntry>;
/** Plugin config, every field optional (patch-row `config:` values). */
export interface Config {
    /** Container CLI binary. Default `podman`. */
    containerCLI?: string;
    /** Default TTL minutes for new containers. Default 30. */
    defaultTtlMinutes?: number;
    /** Warm-pull the two default catalog images at boot. Default true. */
    warmPull?: boolean;
    /** State dir holding the TTL ledger. Default `~/.local/share/dsh-podman-sb`. */
    dataDir?: string;
    /** Max concurrent managed sandboxes. Default 8 (audit run-1: unbounded creates). */
    maxContainers?: number;
    /** Default CPU limit applied when the agent sets none. Default 2. */
    defaultCpus?: number;
    /** Default memory limit (MB) applied when the agent sets none. Default 2048. */
    defaultMemoryMb?: number;
    /** Disk usage percentage (1..100) that emits warnings in host snapshots. Default 80. */
    diskWarnPercent?: number;
    /** Hysteresis target percentage (1..100) where Tier 2 eviction stops. Default 82. */
    diskTargetPercent?: number;
    /** Disk usage percentage (1..100) that triggers Tier 1 prune (stopped/expired + dangling images + build cache). Default 85. */
    diskPrunePercent?: number;
    /** Disk usage percentage (1..100) that triggers Tier 2 largest/oldest container eviction. Default 90. */
    diskEvictPercent?: number;
    /** Disk usage percentage (1..100) that triggers Tier 3 nuclear cleanup of all managed containers. Default 95. */
    diskNukePercent?: number;
}
/** Resolved options the runtime helpers use. */
export interface Options {
    containerCLI: string;
    defaultTtlMinutes: number;
    warmPull: boolean;
    dataDir: string;
    maxContainers: number;
    defaultCpus: number;
    defaultMemoryMb: number;
    diskWarnPercent: number;
    diskTargetPercent: number;
    diskPrunePercent: number;
    diskEvictPercent: number;
    diskNukePercent: number;
}
/** Project config onto fully-defaulted options. */
export declare function resolveConfig(config?: Config): Options;
/** Plugin failure with a machine-routable code. */
export declare class PodmanSbError extends Error {
    readonly code: string;
    constructor(message: string, code?: string);
}
/**
 * Resolve an image argument: catalog alias or full reference.
 * @param ref - alias like `alpine`, or `ghcr.io/owner/img:tag`.
 * @returns the fully qualified image reference.
 * @throws PodmanSbError on junk input (empty, spaces, bare word).
 */
export declare function resolveImage(ref: string): string;
/**
 * Full container name from an agent-supplied name, or a random one.
 * @param container - optional bare name; prefixed by the plugin.
 * @returns `dsh-sb-<name>`, unique-ish auto name when omitted.
 * @throws PodmanSbError on unsafe names.
 */
export declare function containerName(container?: string): string;
/**
 * Normalize an agent-supplied container argument to a full managed name.
 * Accepts `box` and `dsh-sb-box`; rejects anything outside the plugin prefix.
 * @param container - agent-supplied name.
 * @returns the full `dsh-sb-*` name.
 * @throws PodmanSbError when the name is invalid or foreign.
 */
export declare function normalizeContainer(container: string): string;
/**
 * Clamp a TTL: junk or missing becomes the default, the cap holds at 24h,
 * and an extension never pushes total life past creation + 24h.
 * @param now - decision time (epoch ms).
 * @param ttlMinutes - requested lifetime.
 * @param createdAtMs - creation time when extending an existing container.
 * @returns the clamped `{ expiresAt, ttlMinutes }`.
 */
export declare function clampExpiry(now: number, ttlMinutes: number, createdAtMs?: number): {
    expiresAt: number;
    ttlMinutes: number;
};
/** Milliseconds left on a TTL, floored at zero. */
export declare function remainingMs(expiresAt: number, now: number): number;
/**
 * Compact remaining-life text (`29m`, `23h10m`).
 * @param ms - remaining milliseconds.
 * @returns floor-rounded text.
 */
export declare function ttlText(ms: number): string;
/**
 * podman emits `Names` as an array since v4; docker-style output uses a
 * scalar. Both normalize to one usable name or undefined (audit run-1:
 * a shape mismatch silently disabled the whole sweep layer).
 * @param names - the raw `Names` value of a `podman ps --format json` row.
 * @returns the first name when the shape is usable.
 */
export declare function normalizePsName(names: unknown): string | undefined;
/**
 * Parse a label number: non-numeric or non-finite values fall back to 0 so
 * NaN can never slip past a comparison guard (audit run-1).
 */
export declare function labelNumber(value: string | undefined): number;
/**
 * Earliest enforceable expiry timestamp: respects both ledger and label
 * deadlines and enforces the hard 24h cap from creation even if `expires-at`
 * is missing or extended past creation + 24h.
 */
export declare function effectiveExpiresAt(ledgerCreatedAt: number | undefined, ledgerExpiresAt: number | undefined, rowCreatedAt: number | undefined, rowExpiresAt: number | undefined): number;
/** Disk usage percentage from total and available bytes, rounded to 0.1% (0..100). */
export declare function diskUsedPercent(totalBytes: number, freeBytes: number): number;
/** Reclamation tier triggered by container-storage disk usage. */
export type DiskReclaimTier = 'none' | 'prune' | 'evict' | 'nuke';
/** Classify disk usage percentage into a tiered reclamation action. */
export declare function diskReclaimTier(usedPercent: number, thresholds: Pick<Options, 'diskPrunePercent' | 'diskEvictPercent' | 'diskNukePercent'>): DiskReclaimTier;
/** Parse writable layer size in bytes from a `podman ps -s --format json` row. */
export declare function parseRwSizeBytes(row: Record<string, unknown>): number;
/** Minimal managed container record used by tiered disk reclamation. */
export interface ReclaimCandidate {
    name: string;
    state?: string;
    createdAt: number;
    expiresAt: number;
    rwSizeBytes?: number;
}
/**
 * Sort eviction candidates: largest writable layer first, then oldest
 * creation time, then name for deterministic tie-breaking.
 */
export declare function sortEvictionCandidates<T extends ReclaimCandidate>(rows: readonly T[]): T[];
/** True when disk usage percentage meets or exceeds the nuclear cleanup threshold. */
export declare function shouldNukeDisk(usedPercent: number, thresholdPercent?: number): boolean;
/** Outcome of a tiered disk-pressure check/reclamation pass. */
export interface DiskPurgeResult {
    readonly [key: string]: JsonValue;
    triggered: boolean;
    tier: DiskReclaimTier;
    usedPercent: number;
    afterUsedPercent: number;
    thresholdPercent: number;
    prunedStopped: string[];
    prunedImages: boolean;
    prunedBuildCache: boolean;
    removed: string[];
    failed: Array<{
        container: string;
        error: string;
    }>;
    writesBlocked: boolean;
    text: string;
}
/** Format a human-readable banner describing a tiered disk reclamation pass. */
export declare function formatDiskPurgeBanner(purge: DiskPurgeResult): string;
/**
 * True when a ps row carries this install's ownership token. The prefix and
 * the managed label are forgeable by any same-user podman process; the token
 * file under the plugin data dir is not on that path (audit run-1).
 */
export declare function ownsRow(labels: Record<string, string>, token: string): boolean;
/** Drop ledger entries whose container cannot exist anymore (audit run-1). */
export declare function pruneLedger(state: StateLedger, now: number): StateLedger;
/** Automatic usage metadata persisted per cached image (never set manually by agents). */
export interface ImageUsageEntry {
    lastUsedAt: number;
    refs?: string[];
}
/** Normalized local image row returned by the Settings UI API and `podman_images`. */
export interface LocalImageEntry {
    id: string;
    shortId: string;
    tags: string[];
    primaryRef: string;
    sizeBytes: number;
    containers: number;
    createdAt: number | null;
    lastUsedAt: number | null;
}
/** Normalize a container image ID (strip optional `sha256:`, lowercase); undefined if invalid. */
export declare function normalizeImageId(id: unknown): string | undefined;
/** Strict check for image IDs passed to destructive settings routes (rejects flags/wildcards). */
export declare function isValidImageId(id: unknown): id is string;
/**
 * Extract unique repo:tag strings from a `podman images --format json` row.
 * Podman 5.7+ reports `RepoTags: null` and places tags in `Names`.
 */
export declare function parseImageTags(row: Record<string, unknown>): string[];
/**
 * Return a new StateLedger recording automatic image usage at `nowMs`.
 * Keys by normalized image ID when known (else normalized ref) and never
 * moves `lastUsedAt` backwards.
 */
export declare function recordImageUsedInState(state: StateLedger, imageId: string | undefined, refs: readonly string[], nowMs: number): StateLedger;
/** Resolve the newest recorded `lastUsedAt` for an image by ID or any tag/ref. */
export declare function resolveImageLastUsedAt(state: StateLedger, imageId: string | undefined, refs: readonly string[]): number | null;
/** Convert `podman images --format json` rows into sorted {@link LocalImageEntry} records. */
export declare function formatImageInventory(rows: readonly Record<string, unknown>[], state: StateLedger): LocalImageEntry[];
/** Defense-in-depth same-origin check for settings API routes (paired with `auth: 'required'`). */
export declare function isAllowedImageRouteRequest(request: {
    method?: string;
    headers: Record<string, string | string[] | undefined>;
}): boolean;
/**
 * Deterministic resource ceiling for one container: defaults fill omissions,
 * host facts bound the ask (audit run-1: unbounded provisioning).
 * @param request - agent-supplied cpus/memoryMb (optional).
 * @param hostCpus - host cpu count.
 * @param memAvailableBytes - host available memory.
 * @returns the clamped per-container limits.
 */
export declare function clampResources(request: {
    cpus?: number;
    memoryMb?: number;
}, hostCpus: number, memAvailableBytes: number): {
    cpus: number;
    memoryMb: number;
};
/** Clamp optional `--memory-swap` ceiling (MB): at least `memoryMb`, at most 4x memory (capped at 16 GiB). */
export declare function clampMemorySwapMb(requested: number | undefined, memoryMb: number): number | undefined;
/** Clamp optional `--pids-limit` to a rootless-safe range. */
export declare function clampPidsLimit(requested: number | undefined): number | undefined;
/** Default tmpfs mounts for `hardened: true` containers (needed with `--read-only`). */
export declare const HARDENED_TMPFS: readonly ["/tmp:size=1g,mode=1777,nosuid,nodev", "/run:size=128m,mode=1777,nosuid,nodev"];
/** Default `--pids-limit` for `hardened: true` containers. */
export declare const HARDENED_PIDS_LIMIT = 1024;
/** Validated isolation options shared by `podman_create` and `podman_run`. */
export interface IsolationOptions {
    network?: 'default' | 'none';
    readOnly?: boolean;
    capDropAll?: boolean;
    noNewPrivileges?: boolean;
    userns?: 'keep-id';
    pidsLimit?: number;
    memorySwapMb?: number;
    tmpfs?: string[];
    workdir?: string;
}
/**
 * Apply the hardened offline isolation preset (for untrusted binaries, audits,
 * and sandboxed builds) while keeping any explicit caller overrides.
 */
export declare function applyHardenedPreset(opts: IsolationOptions, hardened: boolean): IsolationOptions;
export declare function validateTmpfs(spec: string): string;
/** Validate a container-side working directory (`-w`). */
export declare function validateWorkdir(workdir: string | undefined): string | undefined;
/** Validate a network mode: only `default` or `none` (never `host` or `container:*`). */
export declare function validateNetwork(network: string | undefined): 'default' | 'none' | undefined;
/** Validate a userns mode: only `keep-id` (never `host`). */
export declare function validateUserns(userns: string | undefined): 'keep-id' | undefined;
/** Hint appended when sandboxed `bash` fails trying to invoke `podman` directly. */
export declare const SANDBOX_HINT: string;
/**
 * True when a failed `bash` command invoked `podman` and failed with a
 * sandbox/filesystem confinement error rather than an ordinary container error.
 */
export declare function isPodmanSandboxFailure(command: string | undefined, errorText: string): boolean;
/**
 * Resolve the calling agent session's workspace root so `mount_workspace`,
 * relative mounts, `podman_cp`, and `podman_build` follow the session's
 * checkout instead of the DSH server's startup `process.cwd()`.
 */
export declare function resolveSessionCwd(ctx: unknown, exec: {
    agent?: {
        session?: unknown;
    };
    signal?: AbortSignal;
} | undefined, fallbackCwd: string): Promise<string>;
/** Head/tail cap for tool-returned command output (audit run-1). */
export declare function truncateIo(text: string, head?: number, tail?: number): string;
/**
 * Systemd unit base for one container's kill timer. `systemd-run --unit`
 * appends `.timer`/`.service`; characters outside systemd's safe set become `-`.
 * @param container - full container name.
 * @returns unit base like `dsh-sb-kill-dsh-sb-box`.
 */
export declare function timerUnitBase(container: string): string;
export declare function safeMount(hostPath: string, home: string, cwd: string): string | null;
/**
 * Validate a host destination path for `podman_cp` (container → host).
 * Unlike {@link safeMount}, allows a nonexistent leaf file/dir under an
 * allowed existing ancestor, while still rejecting dangling symlinks, symlink
 * escapes, and credential subtrees (even when not created yet).
 */
export declare function safeCopyDest(hostPath: string, home: string, cwd: string): string | null;
/**
 * Loopback-only publish spec: desktop containers never expose a LAN port.
 * @param hostPort - host port.
 * @param containerPort - container port.
 * @returns `127.0.0.1:HOST:CTR`.
 */
export declare function portSpec(hostPort: number, containerPort: number): string;
/**
 * Normalize an agent-supplied publish spec to a loopback-only one.
 * `2222:22` and `0.0.0.0:2222:22` both become `127.0.0.1:2222:22`.
 * @param spec - 2- or 3-part publish spec.
 * @param fallbackHostPort - host port for a bare `22`-style container-only spec.
 * @returns the loopback publish spec, or null when unparseable.
 */
export declare function normalizePublish(spec: string, fallbackHostPort: number): string | null;
/**
 * Parse and confine a CONTAINER:/path spec (podman_cp). The embedded name runs
 * through the same prefix rule as every other tool; foreign containers are
 * rejected (audit run-1).
 * @param spec - `box:/tmp/x` or `dsh-sb-box:/tmp/x`.
 * @returns the normalized `{ name, path }`, or null when the spec is foreign
 * or malformed.
 */
export declare function parseContainerSpec(spec: string): {
    name: string;
    path: string;
} | null;
/** Run arguments the plugin may set — the full, validated shape. */
export interface RunSpec {
    container: string;
    image: string;
    expiresAt: number;
    createdAt: number;
    desktop: boolean;
    /** Install ownership token; foreign containers without it are ignored. */
    token: string;
    cpus?: number;
    memoryMb?: number;
    memorySwapMb?: number;
    pidsLimit?: number;
    network?: 'default' | 'none';
    readOnly?: boolean;
    capDropAll?: boolean;
    noNewPrivileges?: boolean;
    userns?: 'keep-id';
    tmpfs?: string[];
    workdir?: string;
    env?: Record<string, string>;
    mounts?: string[];
    ports?: string[];
    vncHostPort?: number;
    novncHostPort?: number;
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
export declare function buildRunArgs(spec: RunSpec, home?: string, cwd?: string): string[];
/** Build arguments for `podman_build` — rootless-safe, no privilege flags. */
export interface BuildSpec {
    tag: string;
    context: string;
    containerfile?: string;
    network?: 'default' | 'none';
    buildArgs?: Record<string, string>;
}
/**
 * Build the `podman build` argument vector with `safeMount`-confined context
 * and Containerfile paths and `--` guarding the context operand.
 */
export declare function buildBuildArgs(spec: BuildSpec, home?: string, cwd?: string): string[];
/** Host memory facts parsed from `/proc/meminfo` (kB lines to bytes). */
export interface Meminfo {
    readonly [key: string]: JsonValue;
    memTotalBytes: number;
    memAvailableBytes: number;
    swapTotalBytes: number;
    swapFreeBytes: number;
}
/**
 * Parse the `/proc/meminfo` fields this plugin reports.
 * @param text - the file's contents.
 * @returns bytes for total/available memory and swap.
 */
export declare function parseMeminfo(text: string): Meminfo;
/**
 * Human-readable byte count (`3.0 GiB`).
 * @param bytes - the count.
 * @returns one-decimal KiB/MiB/GiB/TiB text.
 */
export declare function humanBytes(bytes: number): string;
/** One recipe index row. */
export interface RecipeRef {
    /** Recipe id, the `podman_guide` argument. */
    id: string;
    /** First `#` heading of the file. */
    title: string;
}
/**
 * List shipped recipes for the guide index.
 * @returns sorted `{ id, title }` rows.
 */
export declare function recipeIndex(): RecipeRef[];
/**
 * Load one recipe's full markdown.
 * @param id - recipe id (`kde-plasma`).
 * @returns the text, or undefined when unknown.
 */
export declare function loadRecipe(id: string): string | undefined;
/** Guide index text: rules, catalog table, recipe list. */
export declare function guideText(defaultTtlMinutes: number, thresholds?: Partial<Pick<Options, 'diskWarnPercent' | 'diskTargetPercent' | 'diskPrunePercent' | 'diskEvictPercent' | 'diskNukePercent'>>): string;
/** Host snapshot every create call embeds. */
export interface HostSnapshot {
    readonly [key: string]: JsonValue;
    cpus: number;
    load1: number;
    load5: number;
    load15: number;
    mem: Meminfo;
    diskFreeBytes: number;
    diskTotalBytes: number;
    diskUsedPercent: number;
    diskPath: string;
    text: string;
}
/** TTL ledger entries surviving crashes; label is the fallback source. */
interface StateLedger {
    containers: Record<string, {
        createdAt: number;
        expiresAt: number;
        memoryMb?: number;
    }>;
    images?: Record<string, ImageUsageEntry>;
}
/** Internal seam for testing tiered disk reclamation without a live daemon or full disk. */
export interface DiskReclaimDeps {
    getDiskUsedPercent?: () => number;
    list?: (options: Options, signal?: AbortSignal) => Promise<ReclaimCandidate[]>;
    remove?: (container: string, options: Options, signal?: AbortSignal) => Promise<boolean>;
    pruneImages?: (options: Options, signal?: AbortSignal) => Promise<boolean>;
    pruneBuildCache?: (options: Options, signal?: AbortSignal) => Promise<boolean>;
    now?: () => number;
}
/** Backwards-compatible alias for {@link DiskReclaimDeps}. */
export type DiskNukeDeps = DiskReclaimDeps;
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
export declare function reclaimIfDiskHigh(options: Options, signal?: AbortSignal, deps?: DiskReclaimDeps): Promise<DiskPurgeResult>;
/** Backwards-compatible alias for {@link reclaimIfDiskHigh}. */
export declare function nukeIfDiskFull(options: Options, signal?: AbortSignal, deps?: DiskReclaimDeps): Promise<DiskPurgeResult>;
/**
 * Register the podman sandbox tools and the prompt section.
 * @param ctx - plugin context with `ctx.tools` and `ctx.systemPrompt`.
 * @param config - optional defaults from the patch row.
 */
export declare function apply(ctx: Context, config?: Config): void;
export {};
