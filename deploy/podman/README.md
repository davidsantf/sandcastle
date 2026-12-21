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
  container execution from the coordinator is not wired yet.

## Worker labels and stale cleanup

Every Podman worker carries `io.sandcastle.managed=true` and the creating
process's `io.sandcastle.instance`, plus any caller `labels` (for example a
workspace scope). `removeStalePodmanWorkers({ scope })` removes managed workers
that match every scope label but were created by another process instance, such
as workers orphaned when a coordinator was killed before its shutdown cleanup
ran. Call it only while holding exclusive ownership of that scope. It refuses an
empty scope and never touches unmanaged or out-of-scope containers.

### Automatic cleanup in the coordinator

Set `SANDCASTLE_PODMAN_WORKER_CLEANUP=1` for `orchestrate workspace start` (or
`restart`) to make the coordinator remove stale workers of its own journal. The
first run happens after the service takes ownership and before it reports
`service-ready`. Further runs follow every
`SANDCASTLE_PODMAN_WORKER_CLEANUP_INTERVAL_MS` (10000 to 86400000, default 300000) while it still owns the journal, and the schedule stops before
ownership is released. Invalid values fail `start` before ownership is taken,
and fail `restart` before it stops the running coordinator. Removals are logged
as `podman-worker-cleanup` events and failures as `podman-worker-cleanup-failed`
on stderr; a failed run never stops the service. Each `podman` call times out
after 2 minutes, and stopping the coordinator kills an in-flight cleanup call
instead of waiting for it, so a wedged engine cannot hold start-up or shutdown.

The scope is `sandcastle.workspace=<id>` plus `sandcastle.journal=<uuid>`, a
random identity stored once in the journal, because workspace ids are not
unique per host (the default is `local`). Workers that a coordinator launches
must carry `podmanWorkspaceWorkerScope(workspaceId, journalId)` as `labels` to be
covered. The cleanup needs `podman` on the coordinator's `PATH`, so it applies to
coordinators that run on the Podman host. The containerized reference
coordinator has no engine socket by design and cannot own workers, so leave the
setting off there.

## Keeping the Podman machine running on Windows

On Windows the Podman machine is a WSL distribution. It does not start at
sign-in, and WSL can stop it while idle, which also stops the coordinator. To
supervise it for the current user only, run:

```powershell
powershell -NoProfile -File deploy\podman\windows\Register-PodmanMachineSupervisor.ps1
```

This copies `Ensure-PodmanMachine.ps1` to `%LOCALAPPDATA%\sandcastle\podman` and
registers the per-user scheduled task `Sandcastle Podman machine supervisor`. It
runs at this user's logon and every 5 minutes (`-IntervalMinutes`), and starts
the machine (`-MachineName`, default `podman-machine-default`) whenever it is
not running. The task runs with limited rights while the user is signed in, needs
no elevation or stored password, and changes no machine-wide, `.wslconfig` or
Podman settings. Recoveries and failures are logged to
`%LOCALAPPDATA%\sandcastle\podman-machine-supervisor.log`. Remove it with
`-Unregister`. Once the machine is back, the Quadlet unit restarts the
coordinator on its own because linger is enabled.

## Windows hosts and line endings

Git for Windows can check out LF-indexed files with CRLF when
`core.autocrlf=true`. Sandcastle rejects those files at Windows bind-mount
startup if no repository Git text/EOL attribute governs them. See the
[checkout guidance](../../README.md#branch-strategies) for remediation.

## Verified evidence and known gaps

Run the opt-in live suites with:

```sh
SANDCASTLE_PODMAN_TESTS=1 npx vitest run \
  src/PodmanReferenceDeployment.podman.test.ts src/sandboxes/podman.podman.test.ts
```

They were run on Windows 11 with Podman 6.2.1 (WSL machine, rootless, overlay
storage) and verify the following:

- A named volume is accepted; the overlay and a 9p Windows share are rejected.
- A graceful `podman stop` followed by a replacement container with the same
  hostname restarts to `service-ready` on the same journal.
- After `podman kill -s KILL` (exit 137), a replacement container with the same
  hostname and PID 1 recovers ownership and reaches `service-ready`. This relies
  on #33's kernel-held owner lock (#74); an interrupted pass still fails closed.
- Workers orphaned by a SIGKILLed creator process are removed by scoped cleanup,
  while a live worker of the current instance and a worker in another scope
  remain.
- A worker on a Sandcastle branch worktree created from a host repo that is
  itself a linked worktree commits, is closed, and is replaced by a new worker.
  The replacement sees the same HEAD and a clean tree, and the commit is visible
  from the main repository.
- With `SANDCASTLE_PODMAN_WORKER_CLEANUP=1`, `orchestrate workspace start`
  removes a stale worker of its own journal before `service-ready` and another
  one created later on its schedule. A stale worker of a different journal
  with the same workspace id stays.

The Quadlet unit was also registered under systemd in the Podman machine
(Fedora 45, `loginctl` linger on). `start` and `systemctl --user restart`
reach `service-ready`. After a `podman machine stop` and `start`, the unit
comes back on its own.

The Windows supervisor task was registered without elevation. After
`wsl --terminate podman-machine-default` (the same stop that WSL applies to an
idle distribution), the task started the machine on its next run, and the
coordinator container came back to `service-ready`.

Known gaps:

- The coordinator does not yet launch Podman workers. The workspace runtime
  only wires `trusted-local` execution, and container worker execution overlaps
  #37's isolation and termination criteria. Until it does, automatic cleanup
  only removes workers that other processes created with the journal's scope.
- The supervisor only runs while the user is signed in. A Windows sign-out still
  stops the machine and the coordinator until the next sign-in. Recovery can
  take up to one task interval.
