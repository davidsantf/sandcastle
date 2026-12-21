# Podman coordinator reference deployment

This directory holds the rootless-Podman reference deployment for the Sandcastle
orchestration coordinator ([#38](https://github.com/davidsantf/sandcastle/issues/38)).
Podman is the only supported container engine for this profile. Docker Desktop
is not a target.

| File                               | Purpose                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------- |
| `Containerfile`                    | Image pinned by base digest, `package-lock.json` and exact Debian package versions          |
| `Containerfile.containerignore`    | Build context allow-list (no `.git`, `.sandcastle`, local `node_modules` or credentials)    |
| `sandcastle-coordinator.container` | Quadlet unit: pinned hostname, keep-id user namespace, read-only root, `Restart=on-failure` |
| `sandcastle-state.volume`          | Named volume for the canonical SQLite journal and the private control directory             |
| `sandcastle-evidence.volume`       | Named volume for retained evidence                                                          |

## Build

From the repository root:

```sh
podman build -f deploy/podman/Containerfile \
  --ignorefile deploy/podman/Containerfile.containerignore \
  -t localhost/sandcastle-coordinator:dev .
```

## Run under systemd (Quadlet)

Run on a Linux host, in a WSL distribution with systemd enabled, or inside the
Podman machine (`podman machine ssh`). Copy the image into that host's rootless
storage first if you built it elsewhere (`podman save` / `podman load`).

```sh
mkdir -p ~/.config/containers/systemd
cp deploy/podman/*.container deploy/podman/*.volume ~/.config/containers/systemd/
systemctl --user daemon-reload
podman run --rm --userns=keep-id:uid=1000,gid=1000 \
  -v sandcastle-state:/var/lib/sandcastle:U localhost/sandcastle-coordinator:dev \
  orchestrate workspace init --database /var/lib/sandcastle/workspace/workspace.db
systemctl --user start sandcastle-coordinator.service
loginctl enable-linger "$USER"   # keep running without an open login session
```

Control it from inside the container, so the private control socket never
leaves the state volume:

```sh
podman exec sandcastle-coordinator node /opt/sandcastle/dist/main.js \
  orchestrate workspace status \
  --database /var/lib/sandcastle/workspace/workspace.db \
  --control-directory /var/lib/sandcastle/control
```

## Durable-state preflight

The image sets `SANDCASTLE_DURABLE_PROFILE=podman`. With that profile, the
workspace store refuses to open its journal unless the database directory meets
all of these conditions:

- It is on a Linux-local ext4, xfs or btrfs filesystem. 9p and virtiofs host
  shares (including Windows `C:\` through a Podman machine), NFS/SMB, tmpfs and
  the image's overlay layer are rejected.
- It is owned by the coordinator uid.
- It is not writable by group or others.

On native Windows the profile is rejected outright instead of falling back.

## Worker path mapping

If the coordinator drives Podman through its API socket, `-v` sources resolve on
the Podman host. Configure `podman({ hostPathMap })` or
`SANDCASTLE_PODMAN_HOST_PATH_MAP` with a JSON array such as
`[{"coordinatorPath":"/workspace","podmanHostPath":"/home/user/.local/share/containers/storage/volumes/sandcastle-workspace/_data"}]`.

Every worktree, Git-metadata, temporary and user mount must fall under an entry.
Unmapped paths are rejected before any `podman` call. Symlink aliases map to
their real location, including paths that do not exist yet under a symlinked
directory. After mapping, the provider rejects socket-named paths, well-known
Podman/Docker socket locations, per-user runtime directories
(`/run/user/<uid>`) and any of their ancestors (`/run`, `/`).

## Secrets and control access

- Credentials are runtime-only: `podman secret create` plus `Secret=` in the
  unit. The provider passes worker environment through a temporary owner-only
  `--env-file`, never argv.
- Never mount `podman.sock`, `docker.sock`, `$XDG_RUNTIME_DIR` or Windows engine
  pipes into a worker. The Podman provider rejects these mounts.
- The reference unit does not give the coordinator Podman API access. Worker
  container execution from the coordinator is not wired yet; it is gated on
  #34 and #37.

## Verified evidence and known gaps

The opt-in live suite `src/PodmanReferenceDeployment.podman.test.ts` builds on
this image. Run it with `SANDCASTLE_PODMAN_TESTS=1 npx vitest run
src/PodmanReferenceDeployment.podman.test.ts`.

It was run on Windows 11 with Podman 6.2.1 (WSL machine, rootless, overlay
storage) and verifies two things:

- A named volume is accepted; the overlay and a 9p Windows share are rejected.
- A graceful `podman stop` followed by a replacement container with the same
  hostname restarts to `service-ready` on the same journal.

Known gaps:

- **Crash recovery is not supported yet (blocked on #33).** After `SIGKILL`,
  OOM or a machine reset, the journal keeps an `active` owner record whose
  PID (1) and pinned hostname match the replacement's. The replacement
  therefore fails closed with `service-already-owned`, and
  `Restart=on-failure` cannot recover by itself. Do not edit the journal.
  Follow the stranded-ownership guidance in
  [local-orchestration-service.md](../../docs/agents/local-orchestration-service.md#recovery-and-operational-evidence).
- The Quadlet unit has not been registered under systemd in this evidence. The
  live tests use equivalent `podman run` flags.
- Restart from linked worktrees, worker cleanup and path aliases are only
  covered by unit tests. The coordinator does not yet launch Podman workers.
