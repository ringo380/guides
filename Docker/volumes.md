---
description: "Persistent storage in Docker: named volumes, bind mounts, and tmpfs mounts, permissions, backup and restore, storage drivers, and volume drivers."
difficulty: intermediate
time_estimate: "35 min"
prerequisites:
  - fundamentals
  - compose
learning_outcomes:
  - "Choose between named volumes, bind mounts, and tmpfs mounts for a given kind of data"
  - "Use the --mount syntax and explain where it behaves differently from -v"
  - "Back up, restore, and migrate a volume without losing data"
  - "Explain how the container writable layer, storage drivers, and volume drivers fit together"
tags:
  - docker
  - containers
  - storage
  - devops
---
# Docker Volumes and Storage

A container's filesystem disappears when the container is removed. That is a feature: you can throw a container away and start a clean one at any time. It also means any data you care about has to live somewhere else. [**Docker storage**](https://docs.docker.com/engine/storage/) gives you three places to put it, and picking the right one for each kind of data is most of the job.

---

## Where Container Data Lives

An image is a stack of read-only layers. When you start a container, Docker adds one thin **writable layer** on top. Every file the container creates or changes goes into that layer, and the layer is deleted with the container.

Writing to that layer is fine for scratch files, but it has three problems for real data: it is gone when the container is removed, it is hard to reach from outside the container, and writes go through the storage driver's copy-on-write machinery, which is slower than writing to a plain filesystem.

**Mounts** solve all three. A mount attaches storage from outside the writable layer at a path inside the container.

```mermaid
flowchart TB
    subgraph container["Container filesystem"]
        layer["Writable layer - deleted with the container"]
        data["/var/lib/postgresql/data"]
        src["/app"]
        tmp["/run/secrets"]
    end
    vol["Named volume - managed by Docker"]
    hostdir["Host directory"]
    mem["Host memory"]
    vol -->|"volume mount"| data
    hostdir -->|"bind mount"| src
    mem -->|"tmpfs mount"| tmp
```

| Mount type | Where the data lives | Survives container removal | Typical use |
|------------|----------------------|----------------------------|-------------|
| Named volume | A directory Docker manages | Yes | Databases, uploads, anything the app owns |
| Bind mount | Any path you choose on the host | Yes, it is your host directory | Source code in development, config files |
| tmpfs mount | Host memory only | No | Secrets, caches, scratch space |

The [Fundamentals guide](fundamentals.md) introduced these three types. This guide covers how each one behaves, the traps in each, and how to keep the data safe.

---

## Named Volumes

A **named volume** is storage that Docker creates and manages. You refer to it by name, and Docker decides where the bytes go.

```bash
# Create a volume explicitly (optional - docker run creates it on first use)
docker volume create pgdata

# Mount it into a container
docker run -d --name db \
  -e POSTGRES_PASSWORD=secret \
  -v pgdata:/var/lib/postgresql/data \
  postgres:16

# See what exists and where it lives
docker volume ls
docker volume inspect pgdata --format '{{ .Mountpoint }}'
```

On Docker Engine for Linux the mountpoint is a directory under `/var/lib/docker/volumes/` (or `~/.local/share/docker/volumes/` when Docker runs in rootless mode). On Docker Desktop it is inside Docker's virtual machine, so you will not find it on your Mac or Windows disk. Either way, treat that path as Docker's private business and work with the volume through containers rather than editing files there directly.

Named volumes have a few properties that make them the default choice for application data:

- **They outlive containers.** `docker rm db` leaves `pgdata` untouched. A new container that mounts `pgdata` picks up right where the old one left off.
- **They can be shared.** Several containers can mount the same volume at once. The applications are responsible for not corrupting each other's files.
- **They do not depend on the host's directory layout.** The same `-v pgdata:/var/lib/postgresql/data` works on any Docker host.

### New Volumes Are Populated from the Image

When you mount an **empty** named volume onto a directory that already contains files in the image, Docker copies those files into the volume first. This is how an image can ship default config or a starter dataset and still let you keep changes in a volume.

The copy only happens when the volume is empty. Once a volume holds data, Docker mounts it as is, and the image's files at that path are hidden. This catches people after an upgrade: a new image version ships updated files at the mounted path, and the container never sees them because the old volume's contents win.

You can turn the copy off with the `volume-nocopy` option to `--mount`, shown in the next section.

### Anonymous Volumes

A volume mounted without a name, such as `-v /data`, is an **anonymous volume**. Docker gives it a random ID. Images can also declare them with a `VOLUME` instruction in the Dockerfile, which creates an anonymous volume at that path every time a container starts without something else mounted there.

Anonymous volumes are easy to lose track of. They are removed with the container only if you started it with `--rm` or remove it with `docker rm -v`. Otherwise they stay behind, unnamed, after the container is gone. If the data matters, give the volume a name.

---

## The `--mount` Syntax

There are two ways to write a mount on the command line. `-v` (or `--volume`) packs everything into a colon-separated string. `--mount` uses explicit `key=value` pairs:

```bash
# Two ways to write the same mount (shown for comparison - not meant to run
# while the db container above is still using pgdata)
docker run -d -e POSTGRES_PASSWORD=secret -v pgdata:/var/lib/postgresql/data postgres:16
docker run -d -e POSTGRES_PASSWORD=secret --mount type=volume,source=pgdata,target=/var/lib/postgresql/data postgres:16
```

`--mount` is longer, but it says what it means, and it supports every option. The Docker documentation recommends it for that reason. The most useful keys are:

| Key | Meaning |
|-----|---------|
| `type` | `volume`, `bind`, or `tmpfs` |
| `source` (or `src`) | Volume name, or host path for a bind mount |
| `target` (or `dst`) | Path inside the container |
| `readonly` | Mount read-only |
| `volume-nocopy` | Skip copying the image's files into a new volume |

The two forms also differ in one important way. With `-v`, if a bind-mount source path does not exist on the host, Docker silently creates it as an empty directory. With `--mount`, Docker refuses to start the container and reports the missing path. (Relative sources such as `./config` work with `-v` from Docker Engine 23.0; older versions reject them as invalid volume names, so use `"$(pwd)/config"` there.) A typo in `-v ./confg:/etc/app` gives you a container with an empty config directory. The same typo with `--mount` gives you an error you will notice.

!!! tip "Mount read-only whenever you can"
    If a container only reads a path - config files, TLS certificates, static assets - add `readonly` to `--mount` or `:ro` to `-v`. A compromised or buggy process then cannot change those files, and you get an error instead of silent damage if the app tries.

---

## Bind Mounts

A **bind mount** maps a file or directory on the host into the container. The container sees the host's files directly, and changes go both ways immediately.

```bash
# Live-reload development: your editor changes the host files, the app sees them
docker run -d --name dev-app \
  --mount type=bind,source="$(pwd)",target=/app \
  -w /app -p 3000:3000 node:20 npm run dev

# A single config file, read-only
docker run -d --name web \
  --mount type=bind,source="$(pwd)/nginx.conf",target=/etc/nginx/nginx.conf,readonly \
  -p 8080:80 nginx:alpine
```

Bind mounts are the right tool when the host owns the data: source code you are editing, a config file kept in Git, a log directory a host agent ships elsewhere. For data the application owns, a named volume is more portable and has fewer surprises.

### Bind Mounts Hide What Is Underneath

A bind mount covers whatever the image had at the target path. Unlike an empty named volume, it never copies the image's files in. Mount an empty host directory over `/app` and the container sees an empty `/app`, even if the image put your whole application there.

This is why the [Compose guide](compose.md) adds an extra `/app/node_modules` volume next to the `.:/app` bind mount: it keeps the dependencies installed in the image from being hidden by the host's source tree.

### File Ownership

Files in a bind mount keep their numeric user and group IDs. If the process in the container runs as UID 1000 and the host directory belongs to UID 1001, the process gets "permission denied" on writes, even though the names may look right on both sides.

The usual fixes, roughly in order of preference:

- Run the container as the UID that owns the host files: `docker run --user "$(id -u):$(id -g)" ...`
- Change ownership of the host directory to match the UID the image uses
- Use a named volume instead, and let the image set ownership when the volume is first populated

On Linux hosts with **SELinux** enabled (Fedora, RHEL, and their derivatives), a bind mount can also be blocked by the security label on the host directory. Adding `:z` (shared between containers) or `:Z` (private to this container) to a `-v` mount tells Docker to relabel the host files. Relabeling changes the host directory itself, so never use it on system paths such as `/home` or `/usr`. These options are only available with `-v`, not `--mount`.

### Bind Mounts on Docker Desktop

On Docker Desktop, containers run in a virtual machine, so a bind mount from your Mac or Windows filesystem crosses a file-sharing layer. Large directory trees with many small files, such as a `node_modules` folder, can be noticeably slower than on Linux. On Windows with the WSL 2 backend, keep projects inside the WSL filesystem (for example `~/projects` in your distribution) rather than under `C:\` for much better bind-mount performance.

---

## tmpfs Mounts

A **tmpfs mount** is backed by host memory. Nothing written there ever reaches disk, and the contents vanish when the container stops.

```bash
docker run -d --name api \
  --mount type=tmpfs,target=/app/cache,tmpfs-size=64m,tmpfs-mode=1770 \
  my-api-image

# Short form, with fewer options
docker run -d --name api-short --tmpfs /app/cache my-api-image
```

`tmpfs-size` caps how much memory the mount can use. Without a cap, a runaway process can fill it until the host runs short of memory, so always set one in production. `tmpfs-mode` sets the permission bits of the mount point.

tmpfs mounts are a Linux feature and cannot be shared between containers. They pair well with a read-only root filesystem: run the container with `--read-only`, then give it tmpfs mounts for the few paths, such as `/tmp`, where it genuinely needs to write.

---

## Volumes in Compose

Compose uses the same three mount types. The long syntax maps directly onto `--mount`:

```code-walkthrough
title: "Mount Types in compose.yml"
description: "One service using a named volume, a read-only bind mount, and a tmpfs mount, plus a volume Compose does not manage."
code: |
  services:
    db:
      image: postgres:16
      environment:
        POSTGRES_PASSWORD: secret
      volumes:
        - type: volume
          source: pgdata
          target: /var/lib/postgresql/data
        - type: bind
          source: ./initdb
          target: /docker-entrypoint-initdb.d
          read_only: true
        - type: tmpfs
          target: /tmp
          tmpfs:
            size: 67108864

  volumes:
    pgdata:
      labels:
        backup: nightly
    shared-assets:
      external: true
annotations:
  - line: 6
    text: "The service-level 'volumes' key lists every mount for this container. The long syntax used here spells out the type, source, and target, just like --mount."
  - line: 7
    text: "A named volume. 'source' refers to a volume declared in the top-level 'volumes' section at the bottom of the file."
  - line: 10
    text: "A bind mount. Relative paths are resolved from the directory that contains compose.yml, so the project stays portable."
  - line: 12
    text: "The official postgres image runs any .sql or .sh files it finds here when it initializes an empty data directory."
  - line: 13
    text: "read_only is the Compose equivalent of readonly in --mount. The database only needs to read its init scripts."
  - line: 14
    text: "A tmpfs mount has no source. Its contents live in memory and are gone when the container stops."
  - line: 17
    text: "The tmpfs size is given in bytes here: 67108864 is 64 MiB. Compose also accepts unit strings such as '64m'."
  - line: 19
    text: "Top-level 'volumes' declares the named volumes Compose creates. Their real names are prefixed with the project name, for example myproject_pgdata."
  - line: 21
    text: "Labels are metadata. You can filter on them later, for example with docker volume ls --filter label=backup=nightly."
  - line: 24
    text: "'external: true' means Compose does not create or delete this volume. It must already exist, and docker compose down -v leaves it alone."
```

---

## Cleaning Up Volumes

Docker never removes a named volume on its own, because that could destroy data. You decide when one goes.

```bash
# Remove one volume (fails if a container is still using it)
docker volume rm pgdata

# Remove unused anonymous volumes
docker volume prune

# Remove ALL unused volumes, named ones included
docker volume prune -a

# See how much space volumes use
docker system df -v
```

`docker volume prune` changed behavior in Docker Engine 23.0. On 23.0 and later it removes only unused **anonymous** volumes by default, and you need `-a` (`--all`) to include named ones. On older versions, plain `prune` removed unused named volumes too. If you maintain scripts that run on hosts of different ages, check `docker version` before trusting `prune` to keep your named volumes.

!!! danger "Unused means not attached to any container"
    A volume counts as unused when no container, running or stopped, refers to it. Run `docker compose down` and then `docker volume prune -a`, and your stack's database volume is unused at that moment and gets deleted. Label the volumes you care about and exclude them: `docker volume prune -a --filter "label!=keep"`.

---

## Backup and Restore

A volume is just a directory, so the general recipe is: start a throwaway container that mounts both the volume and a host directory, and copy between them with `tar`.

```bash
# Back up: archive the volume's contents into ./backups on the host
mkdir -p backups
docker run --rm \
  --mount type=volume,source=appdata,target=/data,readonly \
  --mount type=bind,source="$(pwd)/backups",target=/backup \
  alpine tar czf /backup/appdata.tar.gz -C /data .

# Restore: unpack the archive into a new, empty volume
docker volume create appdata-restored
docker run --rm \
  --mount type=volume,source=appdata-restored,target=/data \
  --mount type=bind,source="$(pwd)/backups",target=/backup,readonly \
  alpine tar xzf /backup/appdata.tar.gz -C /data
```

`-C /data .` archives the contents of the directory rather than the directory itself, so the restore lands files at the top of the new volume. The same two commands also migrate a volume to another host: copy `appdata.tar.gz` across and run the restore there.

### Databases Need More Care

Archiving the files of a database while the database is running can produce a backup that will not start, because the files on disk are in the middle of being changed. You have two safe options:

- **Stop the container first**, archive the volume, then start it again. Simple, and the backup is consistent, at the cost of downtime.
- **Use the database's own dump tool** while it runs. For PostgreSQL that is `pg_dump`. The result is a logical backup you restore with `psql` or `pg_restore`:

```bash
# Dump from the running container to a file on the host
docker exec db pg_dump -U postgres -d myapp -Fc > myapp.dump

# Restore into a database container (the target database must exist)
docker exec -i db pg_restore -U postgres -d myapp --clean < myapp.dump
```

A backup you have never restored is a hope, not a backup. Restore into a fresh volume on a regular schedule and check that the application can read the result.

```terminal
scenario: "Show that a named volume outlives its container, then back it up and restore it"
steps:
  - command: "docker volume create notes"
    output: "notes"
    narration: "Create a named volume. docker run would create it on first use anyway, but creating it explicitly makes the intent clear."
  - command: "docker run --rm --mount type=volume,source=notes,target=/data alpine sh -c 'echo \"first entry\" > /data/log.txt'"
    output: ""
    narration: "A throwaway container writes a file into the volume and exits. --rm deletes the container, but not the named volume."
  - command: "docker run --rm --mount type=volume,source=notes,target=/data alpine cat /data/log.txt"
    output: "first entry"
    narration: "A brand new container mounts the same volume and finds the file. The data belongs to the volume, not to any container."
  - command: "docker run --rm --mount type=volume,source=notes,target=/data,readonly --mount type=bind,source=\"$(pwd)\",target=/backup alpine tar czf /backup/notes.tar.gz -C /data ."
    output: ""
    narration: "Back up the volume into the current host directory. The volume is mounted read-only, so the backup container cannot change it by accident."
  - command: "ls -l notes.tar.gz"
    output: "-rw-r--r-- 1 root root 154 Mar  3 09:14 notes.tar.gz"
    narration: "The archive is on the host. On Linux it is owned by root because the alpine container ran tar as root; on Docker Desktop it belongs to your own user. The size and date will differ on your machine."
  - command: "docker volume create notes-restored"
    output: "notes-restored"
    narration: "Create an empty volume to restore into. Restoring into a new volume leaves the original untouched until you are sure the restore worked."
  - command: "docker run --rm --mount type=volume,source=notes-restored,target=/data --mount type=bind,source=\"$(pwd)\",target=/backup,readonly alpine tar xzf /backup/notes.tar.gz -C /data"
    output: ""
    narration: "Unpack the archive into the new volume. This time the host directory is the read-only side."
  - command: "docker run --rm --mount type=volume,source=notes-restored,target=/data alpine cat /data/log.txt"
    output: "first entry"
    narration: "The restored volume has the same contents. Checking the restore is the step that turns an archive into a backup."
  - command: "docker volume rm notes notes-restored"
    output: "notes\nnotes-restored"
    narration: "Clean up. docker volume rm succeeds here because no container is using either volume."
```

---

## Storage Drivers

Volumes and bind mounts bypass the container's writable layer. Everything else - the image layers and the writable layer itself - is handled by the **storage driver** (or, on newer installs, the containerd **snapshotter**). It is what makes copy-on-write work: a container that changes one byte of a large file from the image gets its own copy of that file in the writable layer, while every other container keeps sharing the original.

Which backend you have depends on how Docker was installed:

- **Docker Engine 29.0 and later, fresh install:** the [**containerd image store**](https://docs.docker.com/engine/storage/containerd/), which uses containerd snapshotters instead of a classic storage driver
- **Docker Desktop 4.34 and later, fresh install:** also the containerd image store
- **Upgraded from an older version:** the classic `overlay2` driver, until you switch to the containerd image store yourself
- **Specialized setups:** `btrfs` or `zfs` when the host filesystem is one of those, `vfs` only for testing

Check yours with:

```bash
docker info --format '{{ .Driver }}'
```

The classic driver prints `overlay2`. The containerd image store prints the name of its snapshotter, which is usually `overlayfs`.

You rarely need to change it. What you do need to remember is the practical rule it leads to: **write-heavy data does not belong in the writable layer.** Database files, upload directories, and build caches should be on a volume, where writes go straight to the host filesystem without copy-on-write overhead.

---

## Volume Drivers

Named volumes created with no options use the built-in `local` driver, which stores data on the Docker host's own disk. The `local` driver can also mount network storage directly, so the volume's data lives on a file server instead:

```bash
# An NFS export as a Docker volume
docker volume create \
  --driver local \
  --opt type=nfs \
  --opt o=addr=10.0.0.20,rw,nfsvers=4 \
  --opt device=:/exports/appdata \
  appdata-nfs
```

The host needs the NFS client tools installed (`nfs-common` on Debian and Ubuntu, `nfs-utils` on RHEL and Fedora), and the mount is made when a container first uses the volume, not when you create it. A typo in the address therefore shows up as a container that fails to start. The `local` driver supports CIFS/SMB shares the same way with `--opt type=cifs`.

Beyond `local`, Docker supports third-party **volume plugins** that connect volumes to cloud block storage, distributed filesystems, or SSH servers. They are installed with `docker plugin install` and selected with `--driver`. Plugin support varies widely and many older plugins are no longer maintained, so check that a plugin is active before building on it. For most single-host setups, the `local` driver, with or without NFS, is all you need.

For a starting point on volume housekeeping, this builder covers the common `docker volume` commands:

```command-builder
description: Build a docker volume command
base: "docker volume"
options:
  - flag: ""
    type: select
    label: "Action"
    explanation: "create, inspect, and rm take a volume name. ls and prune work on all volumes."
    choices:
      - ["ls", "List volumes"]
      - ["create", "Create a volume"]
      - ["inspect", "Show a volume's details"]
      - ["rm", "Remove a volume"]
      - ["prune", "Remove unused anonymous volumes"]
      - ["prune -a", "Remove ALL unused volumes (data loss!)"]
  - flag: ""
    type: select
    label: "Filter or label (optional)"
    explanation: "Filters narrow ls and prune. --label adds metadata when creating a volume."
    choices:
      - ["", "(none)"]
      - ["--filter dangling=true", "Only volumes no container uses (ls)"]
      - ["--filter \"label!=keep\"", "Skip volumes labeled keep (prune)"]
      - ["--label keep", "Label the new volume keep (create)"]
  - flag: ""
    type: text
    label: "Volume name"
    placeholder: "pgdata"
    explanation: "Required for create, inspect, and rm. Leave empty for ls and prune."
```

---

## Interactive Quizzes

```quiz
question: "You run docker compose down, then docker volume prune on Docker Engine 29. What happens to your stack's named database volume?"
type: multiple-choice
options:
  - text: "It is deleted, because no container is using it after down"
    feedback: "That would be true with prune -a, or on Docker Engine older than 23.0. Plain prune now leaves named volumes alone."
  - text: "It is kept, because plain prune only removes unused anonymous volumes"
    correct: true
    feedback: "Correct! Since Engine 23.0, docker volume prune removes only anonymous volumes unless you add -a. With -a, the unused database volume would be deleted."
  - text: "It is kept, because Compose volumes are protected from prune"
    feedback: "Compose volumes get no special protection. Only external volumes are skipped by docker compose down -v, and prune -a would still remove an unused one."
  - text: "The command fails, because the volume still belongs to a Compose project"
    feedback: "prune does not check Compose project labels. It only checks whether any container refers to the volume."
```

```quiz
question: "You mount an empty named volume at /usr/share/nginx/html in an nginx:alpine container. What does the container serve?"
type: multiple-choice
options:
  - text: "Nothing - the empty volume hides the image's files"
    feedback: "That is what an empty bind mount does. An empty named volume is filled from the image first."
  - text: "The image's default index.html, because Docker copies it into the empty volume"
    correct: true
    feedback: "Correct! When an empty named volume is mounted over a path with content in the image, Docker copies that content into the volume. Pass volume-nocopy to --mount to turn this off."
  - text: "An error, because the volume must be populated before it can be mounted"
    feedback: "Volumes can be mounted empty. Docker populates them from the image on first mount."
  - text: "Whatever files are in the current directory on the host"
    feedback: "That would require a bind mount of the current directory. A named volume has no link to your working directory."
```

```quiz
question: "docker run -v ./confg:/etc/app myapp starts fine, but the app reports that its config directory is empty. The real directory is ./config. Why did Docker not catch the typo?"
type: multiple-choice
options:
  - text: "-v creates a missing bind-mount source as an empty directory"
    correct: true
    feedback: "Correct! With -v, Docker silently creates the missing host path. --mount type=bind refuses to start the container and reports the missing source instead."
  - text: "Docker treated ./confg as the name of a new named volume"
    feedback: "A source that starts with ./ or / is treated as a host path, so this is a bind mount, not a volume name."
  - text: "Bind mounts are always empty until the container writes to them"
    feedback: "A bind mount shows whatever is in the host directory. The directory was empty because Docker had just created it."
  - text: "The image's VOLUME instruction replaced the bind mount"
    feedback: "An explicit mount at a path takes priority over the image's VOLUME declaration for that path."
```

---

```exercise
title: "Migrate an App's Data to a New Volume"
difficulty: intermediate
scenario: |
  An app has been writing its data into a volume called `legacy-data`. You need to move that data to a new volume called `app-data`, prove the migration worked, and then retire the old volume with a prune that cannot touch anything else on your machine.

  1. Create `legacy-data` with the label `exercise=migrate` and use an `alpine` container to write two files into it: `users.csv` and `settings.json`
  2. Create `app-data` with no labels
  3. Copy everything from `legacy-data` into `app-data` in a single `docker run`, without creating any archive file on the host, and with `legacy-data` mounted read-only
  4. List the contents of `app-data` to confirm both files arrived
  5. Remove `legacy-data` with a `docker volume prune` that is filtered to the `exercise=migrate` label, so no other volume on your machine is at risk, and confirm `app-data` still exists
hints:
  - "docker volume create --label exercise=migrate legacy-data adds the label at creation time"
  - "One container can mount two volumes at different paths, for example /from and /to"
  - "cp -a copies files while preserving ownership and timestamps. Use /from/. as the source so you copy the contents, not the directory"
  - "docker volume prune -a --filter label=exercise=migrate only considers volumes with that label. Add -f to skip the confirmation prompt"
solution: |
  # 1. The old volume, with some data in it
  docker volume create --label exercise=migrate legacy-data
  docker run --rm --mount type=volume,source=legacy-data,target=/data alpine \
    sh -c 'echo "id,name" > /data/users.csv && echo "{\"theme\":\"dark\"}" > /data/settings.json'

  # 2. The new volume, unlabeled
  docker volume create app-data

  # 3. Copy volume to volume in one container, source mounted read-only
  docker run --rm \
    --mount type=volume,source=legacy-data,target=/from,readonly \
    --mount type=volume,source=app-data,target=/to \
    alpine cp -a /from/. /to/

  # 4. Confirm the files arrived
  docker run --rm --mount type=volume,source=app-data,target=/data alpine ls -l /data

  # 5. Retire the old volume with a prune scoped to the exercise label.
  #    Without the filter, prune -a would remove every unused volume on
  #    this machine, not just legacy-data.
  docker volume prune -a -f --filter label=exercise=migrate
  docker volume ls
  # app-data is still listed; legacy-data is gone
```

---

## Further Reading

- [Storage Overview](https://docs.docker.com/engine/storage/) - official comparison of volumes, bind mounts, and tmpfs mounts
- [Volumes](https://docs.docker.com/engine/storage/volumes/) - creating, sharing, backing up, and restoring volumes
- [Bind Mounts](https://docs.docker.com/engine/storage/bind-mounts/) - syntax, propagation, and SELinux labels
- [tmpfs Mounts](https://docs.docker.com/engine/storage/tmpfs/) - memory-backed mounts and their options
- [containerd Image Store](https://docs.docker.com/engine/storage/containerd/) - the default storage backend for new Docker Engine installs
- [Storage Drivers](https://docs.docker.com/engine/storage/drivers/) - how image layers and copy-on-write work
- [Compose Volumes Reference](https://docs.docker.com/reference/compose-file/volumes/) - the top-level volumes key, drivers, labels, and external volumes

---

**Previous:** [Docker Networking](networking.md) | **Next:** [Docker Security](security.md) | [Back to Index](README.md)
