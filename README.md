dsh plugin add "github:anthony1x6000/dsh-podman-sb#main"

# dsh-podman-sb

CI: [actions/workflows/ci.yml](https://github.com/anthony1x6000/dsh-podman-sb/actions/workflows/ci.yml)

Rootless [Podman](https://podman.io/) sandboxes for
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) agents.
A bundle of `podman_*` tools over the `ctx.tools` registry: create throwaway
distro containers from a go-to catalog (or any image ref — ghcr, quay, …),
run one-shot commands, keep tmux sessions alive inside the container, copy
files, and read host resources before provisioning anything heavy.

Runtime dependencies track DeepSeek Harness 0.3.0-rc.2, and the peer ranges
accept both 0.2.1-rc.2 and 0.3.0-rc.2.

## Tools

| Tool | Role |
|---|---|
| `podman_host_resources` | Host snapshot (free memory, cpus, load, container-storage disk, running sandboxes) |
| `podman_run` | One-shot create + `sh -lc` command + auto-remove (`keep: true` to leave running); supports `hardened: true` |
| `podman_build` | Build a local image from a `Containerfile`/`Dockerfile` inside the session workspace or `$HOME` |
| `podman_create` | Container from catalog alias or any image ref; desktop mode auto-publishes loopback VNC + noVNC; supports `hardened: true` |
| `podman_exec` | One-shot `sh -lc` command inside a container |
| `podman_session_send` | Feed keys into an auto-created tmux session, read the pane back |
| `podman_session_capture` / `podman_session_list` / `podman_session_kill` | Peek and manage sessions |
| `podman_cp` | Copy files host ⇄ container (host side confined to `$HOME`/workspace) |
| `podman_list` | Sandboxes with remaining TTL and desktop ports (runs the expiry sweep) |
| `podman_stop` / `podman_remove` / `podman_extend` | Lifecycle |
| `podman_images` | Cached images and catalog presence, with sizes |
| `podman_guide` | Rules + image catalog + premade recipes (caveman voice) |

## Lifecycle

Every container gets a TTL label, a state-ledger entry, and a transient
`systemd --user` kill timer (`systemd-run --on-active` → `podman rm -f -t 0`,
retried), so expiry survives a DSH crash — the boot sweep, a 60-second
periodic sweep, and every mutating tool call re-arm lost timers and remove
overdue containers. Default 30 minutes, hard cap 24 hours from creation.
`podman_extend` re-arms the timer but never pushes total life past the cap.
Known clock caveat: the timer is monotonic (immune to clock steps, paused
over host suspend), while the sweep checks wall-clock time — a large backward
clock step delays the sweep's backstop by the same delta. Treat host suspend
as pause-of-life for the cap.

## Safety model

Rootless-safe by construction — there is no escape hatch to find:

- Agents stay in `workspace-write`: `podman_*` tools run on the host side outside
  the bash sandbox, so no `danger-full-access` escalation is needed.
- `hardened: true` (on `podman_run` and `podman_create`) applies `--network=none`,
  `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`,
  `--userns=keep-id`, `--pids-limit=1024`, and writable `/tmp` + `/run` tmpfs.
- No `--privileged`, no host docker socket, ever (asserted in `selfcheck.ts`).
- Published ports are loopback-only (`127.0.0.1`), even when the agent asks
  otherwise. Loopback is host-wide, not per-user: on multi-user hosts give
  desktop containers a long random VNC password (the recipe does).
- Host mounts must REALPATH under `$HOME` or the session workspace: symlinks
  are followed before approval and any target outside the roots — or inside a
  credential subtree (`~/.ssh`, `~/.gnupg`, `~/.config/gh`, `~/.aws`,
  `~/.kube`, `~/.docker`, `~/.config/podman`) — is refused.
- Only containers named `dsh-sb-*` carrying this install's ownership token
  are touched; prefix look-alikes with forged labels are invisible.
- Provisioning keeps CPU/memory limits (see Config), with no per-container
  storage quota ceiling and no fixed GiB floor. Instead, container-storage disk
  pressure triggers tiered reclamation on tool calls and the 60-second sweep:
  - `80%` (`diskWarnPercent`): warn in `podman_host_resources`.
  - `85%` (`diskPrunePercent`): prune exited/stopped/expired managed containers
    (removing their writable layers), plus user-wide dangling untagged images
    (`podman image prune -f`, never `-a`) and build cache
    (`podman image prune -f --build-cache`; skipped gracefully on older Podman).
    Tagged images stay cached indefinitely.
  - `90%` (`diskEvictPercent`): run prune first, then evict live managed
    containers one at a time (largest writable layer from `podman ps -s`,
    tie-broken by oldest `createdAt`), re-checking `statfs` after each removal
    and stopping as soon as usage drops below `diskTargetPercent` (`82%`).
  - `95%` (`diskNukePercent`): nuclear backstop — prune and remove all managed
    `dsh-sb-*` containers immediately. New creates/builds/pulls are refused with
    `PODMAN_SB_DISK_CRITICAL` while usage stays `>= diskEvictPercent`.

### Optional filesystem boundary (strongest guarantee)

For hard isolation between Podman and your host OS/DSH files without setting
per-container quotas, back rootless Podman's `graphroot`
(`~/.local/share/containers/storage`) with a separate partition or a sparse
loopback filesystem image **stored on a separate disk/partition** (an image on
`/` can still fill `/` as it grows):

```sh
# 1. Stop all rootless containers and back up existing storage first.
# 2. Create and format the image owned by your UID/GID (zero reserved blocks):
truncate -s 40G /mnt/data/podman-storage.img
mkfs.ext4 -m 0 -E root_owner=$(id -u):$(id -g) /mnt/data/podman-storage.img
# 3. Add a root-owned /etc/fstab entry (adjust UID/path; add SELinux context on enforcing hosts):
#    /mnt/data/podman-storage.img  /home/<user>/.local/share/containers/storage  ext4  loop,noauto,user,defaults  0  0
# 4. Mount it, then restore your backed-up ~/.local/share/containers/storage contents.
```

Containers still see no individual ceiling, and when the backing image or
partition is separate from `/`, a runaway container cannot fill `/` or crash
DSH. `podman_host_resources` and tiered reclamation `statfs`
`~/.local/share/containers/storage` directly (falling back to `$HOME` if absent).

## Go-to catalog

`alpine` (cli default), `debian` (desktop default), `ubuntu`, `fedora`,
`arch`, `opensuse`. The two defaults are warm-pulled at boot; everything else
pulls on first create, and `podman_images` shows what is already cached.

Tagged local images are retained indefinitely to save bandwidth so agents can
reuse them — Tier 1 prune only removes dangling untagged images
(`podman image prune -f`, never `-a`) and build cache. Open **More → Settings →
Podman** in the DSH Web GUI to view all local images, their automatic
"last used" timestamps (updated automatically on pull, build, create, and run),
and manually delete unused stale images. Images currently referenced by a
container cannot be deleted from the UI.

## Recipes

Premade instructions in `recipes/`, served through `podman_guide`:
`kde-plasma` (preferred desktop — the `dsh-cu` computer-use plugin drives it),
`node-pnpm` (Node LTS + corepack pnpm), `flatpak-flathub`, `dev-basics`
(git/gh/build toolchains), `python-uv`, `rust`, `go`, `browsers`, `sshd`,
`tmux-sessions`.

## Install

System dependency (outside pnpm):

```sh
sudo apt update && sudo apt install -y podman
```

Into your profile (pnpm only — no profile hand-editing):

```sh
dsh plugin add "github:anthony1x6000/dsh-podman-sb#main"
```

`#main` follows the branch tip, so updates re-resolve and nothing checks CI
status at install time. Pin a commit instead for a long-lived install.

Then restart `dsh web` for the new bundle layer to take effect. Build
artifacts (`lib/`) are committed, so installing from git runs no build; CI
rebuilds `lib/` from source (config-independently) and diffs it on every push
and PR.

Local development: `pnpm install && pnpm build`, then
`dsh plugin add "link:$(pwd)"`.

## Config

Patch-row `config:` values (all optional):

| Field | Default | Meaning |
|---|---|---|
| `defaultTtlMinutes` | `30` | Lifetime for new containers when the agent sets none |
| `warmPull` | `true` | Warm-pull the two default catalog images at boot |
| `containerCLI` | `podman` | Container CLI binary |
| `dataDir` | `~/.local/share/dsh-podman-sb` | TTL state ledger directory |
| `maxContainers` | `8` | Max concurrent managed sandboxes |
| `defaultCpus` | `2` | Per-container CPU limit when the agent sets none |
| `defaultMemoryMb` | `2048` | Per-container memory limit (MB) when the agent sets none |
| `diskWarnPercent` | `80` | Disk usage percentage that emits warnings in `podman_host_resources` |
| `diskTargetPercent` | `82` | Hysteresis target percentage where Tier 2 eviction stops |
| `diskPrunePercent` | `85` | Disk usage percentage for Tier 1 prune (stopped/expired + dangling images + build cache) |
| `diskEvictPercent` | `90` | Disk usage percentage for Tier 2 largest/oldest live container eviction |
| `diskNukePercent` | `95` | Disk usage percentage for Tier 3 nuclear cleanup of all managed containers |

## Checks

`pnpm selfcheck` asserts the naming, TTL clamping, rootless-safety, recipe,
and packaging rules, and exercises the committed `lib/` artifact. CI runs it
on Node 24.
