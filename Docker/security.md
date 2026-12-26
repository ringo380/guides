---
description: "Harden Docker at runtime: least-privilege containers, capabilities, seccomp, AppArmor, read-only filesystems, secrets, rootless mode, and image scanning."
difficulty: advanced
time_estimate: "50 min"
prerequisites:
  - fundamentals
  - compose
  - dockerfile-best-practices
learning_outcomes:
  - "Explain what isolates a container from its host and which options weaken that isolation"
  - "Run containers with no capabilities, a read-only filesystem, and resource limits"
  - "Deliver secrets to containers without exposing them in environment variables or image layers"
  - "Limit the damage of a container escape with rootless mode or user namespace remapping"
  - "Scan images in CI without making the scanner itself a risk"
tags:
  - docker
  - containers
  - security
  - devops
---
# Docker Security

A container is a normal Linux process with a restricted view of the system. It shares the host's kernel, so its safety depends on those restrictions staying in place. Docker's defaults are reasonable, but they are chosen so that almost any image runs. Your application usually needs far less than the defaults allow, and everything you take away is something an attacker cannot use.

This guide covers the running container and the Docker daemon. For the image itself, including non-root users, build secrets, and base image choice, see [Dockerfile Best Practices](dockerfile-best-practices.md).

The examples assume Docker Engine on Linux. On Docker Desktop, containers run inside a virtual machine, so "the host" in this guide means that VM. The AppArmor, SELinux, rootless, and `userns-remap` sections apply to Linux hosts only.

---

## What Isolates a Container

Several kernel features work together. Each one stops a different kind of attack:

```mermaid
flowchart TB
    app["Process in the container"]
    app --> ns["Namespaces - what it can see"]
    app --> cg["cgroups - how much it can use"]
    app --> caps["Capabilities - which root powers it has"]
    app --> sec["seccomp - which system calls it can make"]
    app --> lsm["AppArmor or SELinux - which files and actions are allowed"]
    ns --> kernel["Shared host kernel"]
    cg --> kernel
    caps --> kernel
    sec --> kernel
    lsm --> kernel
```

You can see most of these from inside a container by reading `/proc/self/status`:

```terminal
scenario: "Compare the privileges of a default, a privileged, and a hardened container"
steps:
  - command: "docker run --rm alpine:3.22 id -u"
    output: "0"
    narration: "Containers run as root unless the image or the command line says otherwise. Without user namespaces, this is the same UID 0 as root on the host."
  - command: "docker run --rm alpine:3.22 grep -E 'CapEff|NoNewPrivs|Seccomp:' /proc/self/status"
    output: "CapEff:\t00000000a80425fb\nNoNewPrivs:\t0\nSeccomp:\t2"
    narration: "CapEff is a bitmask of the capabilities in use. This value is Docker's default set of 14. Seccomp 2 means a system call filter is active."
  - command: "docker run --rm --privileged alpine:3.22 grep -E 'CapEff|NoNewPrivs|Seccomp:' /proc/self/status"
    output: "CapEff:\t000001ffffffffff\nNoNewPrivs:\t0\nSeccomp:\t0"
    narration: "With --privileged, every capability is on and the seccomp filter is gone. The exact mask depends on how many capabilities your kernel knows."
  - command: "docker run --rm --cap-drop ALL --security-opt no-new-privileges alpine:3.22 grep -E 'CapEff|NoNewPrivs|Seccomp:' /proc/self/status"
    output: "CapEff:\t0000000000000000\nNoNewPrivs:\t1\nSeccomp:\t2"
    narration: "Two options remove all capabilities and stop the process from gaining new ones. The user is still UID 0, but it has lost root's special powers."
  - command: "docker run --rm --cap-drop ALL alpine:3.22 chown nobody /tmp"
    output: "chown: /tmp: Operation not permitted"
    narration: "Root without the CHOWN capability cannot change file ownership."
```

---

## The Docker Daemon Is the Biggest Risk

The Docker daemon normally runs as root, and it does what its clients ask. Anyone who can talk to it can start a container that mounts the host's root filesystem:

```bash
docker run --rm -v /:/host alpine:3.22 ls -l /host/etc/shadow
```

That container can read and change any file on the host. No exploit is involved. This leads to three rules:

- **Treat the `docker` group as root.** Docker's own [post-install documentation](https://docs.docker.com/engine/install/linux-postinstall/) warns that the group grants root-level privileges. Add only people you would give full `sudo` access.
- **Do not mount `/var/run/docker.sock` into containers.** A container with the socket controls the daemon, and so the host. Mounting it with `:ro` does not help: that protects the socket file, not the requests sent through it.
- **Never expose the daemon on an unauthenticated TCP port.** To manage a remote host, use SSH:

```bash
docker context create prod --docker "host=ssh://deploy@server.example.com"
docker --context prod ps
```

If you must use TCP, require client certificates with `--tlsverify`, and guard the client keys as you would a root password.

Some tools, such as reverse proxies and monitoring agents, ask for the socket so they can discover containers. If you need one, put a filtering socket proxy in between that allows only the read-only API calls the tool uses, and keep that proxy off any public network. Even read-only calls can reveal environment variables, so allow only the endpoints the tool needs.

!!! danger "Do not use --privileged to fix a permission error"
    `--privileged` grants every capability, turns off the default seccomp and AppArmor profiles, and gives access to all host devices. A process inside can take over the host. Find the one capability or device the application needs and grant only that, with `--cap-add` or `--device`. Be careful with broad ones: `SYS_ADMIN` or a host disk is close to `--privileged` on its own.

---

## Drop Capabilities

Linux splits root's power into units called **capabilities**. Docker gives a container 14 of them by default, including `CHOWN`, `SETUID`, `SETGID`, `NET_RAW`, and `NET_BIND_SERVICE`. It leaves out the most dangerous, such as `SYS_ADMIN`.

Most applications need none. Start from zero and add back only what fails:

```bash
docker run -d --cap-drop ALL --cap-add CHOWN --cap-add SETGID --cap-add SETUID nginx:1.28-alpine
```

The official `nginx` image needs those three because it starts as root, sets up its cache directories, and then switches its workers to another user. Here is what happens as you add them one at a time:

| Added to `--cap-drop ALL` | Result |
|---------------------------|--------|
| Nothing | Exits: `chown("/var/cache/nginx/client_temp", 101) failed` |
| `CHOWN` | Container stays up, but workers die: `setgid(101) failed` |
| `CHOWN`, `SETGID` | Container stays up, but workers die: `setuid(101) failed` |
| `CHOWN`, `SETGID`, `SETUID` | Serves pages |

In the two middle rows, `docker ps` shows a running container that answers no requests. Test the application, not the container status, when you remove privileges.

An image that never runs as root avoids the problem. `nginxinc/nginx-unprivileged` listens on port 8080 as UID 101 and runs with no capabilities at all.

### Block Privilege Escalation

Running as a non-root user has a gap: a **setuid** program, such as `su` or `sudo`, runs as its owner no matter who starts it. The `no-new-privileges` option closes it:

```bash
docker run --rm --user 1000:1000 --security-opt no-new-privileges alpine:3.22 id
```

With this set, setuid programs still start, but they no longer gain the owner's privileges. It breaks only containers that rely on `sudo` or something similar, so it belongs on almost every service.

---

## Read-Only Containers

`--read-only` makes the container's root filesystem read-only. An attacker cannot replace your application's code or drop a tool next to it. Give the application a tmpfs for each path it has to write:

```bash
docker run -d --name web \
  --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8080:8080 \
  nginxinc/nginx-unprivileged:1.28-alpine
```

Docker mounts a `--tmpfs` path with `noexec`, `nosuid`, and `nodev`, so a program saved there cannot be run directly. Scripts can still be passed to an interpreter that is already in the image, which is one more reason to use small images.

To find the paths an application writes to, run it without `--read-only` for a while and then list what changed:

```bash
docker run -d --name web-test nginxinc/nginx-unprivileged:1.28-alpine
docker diff web-test
```

`docker diff` does not show writes to volumes or tmpfs mounts, because they are outside the container's own filesystem.

Read-only mode can change behavior without an error. The `nginx` entrypoint normally edits its config to listen on IPv6 as well. On a read-only filesystem it logs that it cannot and continues with IPv4 only. A health check that uses `localhost` may then try IPv6 first and fail, so use `127.0.0.1` in health checks.

---

## Limit Resources

By default, a container has no memory limit and Docker sets no process limit. One compromised or buggy container can starve everything else on the host.

```bash
docker run -d --memory 256m --cpus 1 --pids-limit 100 my-api-image
```

`--pids-limit` stops fork bombs. Once the limit is reached, new processes fail with `Resource temporarily unavailable`, and the host is unaffected. Threads count toward the limit, so allow room for runtimes that use many of them, such as Java.

`--memory` limits RAM. If the host has swap, the container can use the same amount of swap on top. Set `--memory-swap` to the same value as `--memory` to prevent that.

---

## seccomp Profiles

**seccomp** filters the system calls a process can make. Docker's default profile is an allowlist: calls that are not listed fail. According to the [documentation](https://docs.docker.com/engine/security/seccomp/), it blocks around 44 of the more than 300 system calls, including ones for loading kernel modules and rebooting.

You can watch it work. Creating a user namespace is a common first step in kernel exploits, and the default profile refuses it:

```bash
docker run --rm debian:13-slim unshare --user --map-root-user id
# unshare: unshare failed: Operation not permitted
```

The default is a good fit for nearly everything, so the main rule is to leave it on. Avoid `--security-opt seccomp=unconfined`, which often appears in forum answers.

If you want a stricter profile, start from [Docker's default](https://github.com/moby/profiles/blob/main/seccomp/default.json) and remove calls from it. This example removes all four calls that change file permissions, because blocking only `chmod` would leave the others usable:

```bash
curl -fsSLO https://raw.githubusercontent.com/moby/profiles/main/seccomp/default.json
jq '.syscalls[].names -= ["chmod", "fchmod", "fchmodat", "fchmodat2"]' default.json > no-chmod.json

docker run --rm --security-opt seccomp=./no-chmod.json alpine:3.22 chmod 700 /tmp
# chmod: /tmp: Operation not permitted
```

A custom profile **replaces** the default instead of adding to it. A short profile that allows everything except a few calls is weaker than having no custom profile at all.

---

## AppArmor and SELinux

**AppArmor** restricts which files and kernel features a program can use, even when it runs as root. On hosts where AppArmor is enabled, such as Ubuntu and Debian, Docker generates a profile called `docker-default` and applies it to every container that does not ask for another one.

Check whether it is active, and which profile a container has:

```bash
docker info --format '{{ .SecurityOptions }}'
docker inspect web --format '{{ .AppArmorProfile }}'
```

If the first command does not list `apparmor`, Docker is not using it. That is normal on Fedora and RHEL, which use **SELinux** instead.

To use your own profile, load it into the kernel and then name it when you start the container:

```bash
sudo apparmor_parser -r -W /etc/apparmor.d/containers/docker-web
docker run -d --security-opt apparmor=docker-web my-web-image
```

The name in `apparmor=` is the profile name declared inside the file, which may differ from the filename. When something is blocked, look for `DENIED` in the output of `sudo dmesg`.

On SELinux hosts, look for `selinux` in the same `docker info` output. Docker's SELinux support is off unless the daemon is told to use it, even when the host itself is enforcing. If it is missing, add `"selinux-enabled": true` to `/etc/docker/daemon.json` and restart Docker.

Once it is on, the usual problem is a bind mount the container cannot read. Relabel the mount with `:z` or `:Z`, as described in [Volumes and Storage](volumes.md), and leave SELinux on.

---

## Secrets at Runtime

Environment variables are the common way to pass a password, and they leak easily. Anyone who can run `docker inspect` sees them, child processes inherit them, and error reporters often include them:

```bash
docker run -d --name api -e DB_PASSWORD=correct-horse alpine:3.22 sleep 300
docker inspect api --format '{{ json .Config.Env }}'
# ["DB_PASSWORD=correct-horse","PATH=/usr/local/sbin:..."]
```

**Compose secrets** deliver the value as a file under `/run/secrets/` instead. Only services that list the secret get it:

```yaml
services:
  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_PASSWORD_FILE: /run/secrets/db_password
    secrets:
      - db_password

secrets:
  db_password:
    file: ./secrets/db_password.txt
```

The `_FILE` suffix is a convention, not a Docker feature. The official `postgres` and `mysql` images support it, but check the documentation for others. Your own application can simply read the file.

### Secret File Permissions

Compose bind-mounts a file-based secret, so it keeps the owner and mode it has on the host. If you set `uid`, `gid`, or `mode` on one, Compose prints a warning and ignores them. A file with mode `600` owned by you is unreadable to a container that runs as another user.

One way to handle this on a single host is to protect the directory instead of the file:

```bash
mkdir -p secrets
chmod 700 secrets
openssl rand -base64 32 > secrets/db_password.txt
chmod 644 secrets/db_password.txt
```

Other users on the host cannot enter `secrets/`, while the container gets the file mounted directly and can read it. Add `secrets/` to `.gitignore` and `.dockerignore`.

Compose can also fill a secret from a host environment variable, with `environment:` in place of `file:`. Those secrets do honor `uid`, `gid`, and `mode`, but Compose refuses to use them in a service with `read_only: true`.

This protects the secret from other containers, from `docker inspect`, and from your image. It does not encrypt it. For encryption, rotation, or an audit trail, use a secrets manager such as [**HashiCorp Vault**](https://developer.hashicorp.com/vault) or your cloud provider's service.

---

## Putting It Together

This stack runs a web server and a database. Neither has any capabilities, both have read-only filesystems, and the database cannot be reached from other machines:

```code-walkthrough
title: "A Hardened compose.yml"
description: "Two services that run as non-root users with no capabilities, read-only filesystems, limits, and a file-based secret."
code: |
  services:
    web:
      image: nginxinc/nginx-unprivileged:1.28-alpine
      ports:
        - "127.0.0.1:8080:8080"
      read_only: true
      tmpfs:
        - /tmp
      cap_drop:
        - ALL
      security_opt:
        - no-new-privileges:true
      pids_limit: 100
      mem_limit: 128m
      networks:
        - front

    db:
      image: postgres:17-alpine
      user: postgres
      environment:
        POSTGRES_PASSWORD_FILE: /run/secrets/db_password
      secrets:
        - db_password
      volumes:
        - pgdata:/var/lib/postgresql/data
      read_only: true
      tmpfs:
        - /tmp
        - /run/postgresql
      cap_drop:
        - ALL
      security_opt:
        - no-new-privileges:true
      pids_limit: 200
      mem_limit: 512m
      networks:
        - back

  networks:
    front:
    back:
      internal: true

  volumes:
    pgdata:

  secrets:
    db_password:
      file: ./secrets/db_password.txt
annotations:
  - line: 3
    text: "This image runs as UID 101 and listens on 8080, so it needs no capabilities. The standard nginx image needs three."
  - line: 5
    text: "Publishing on 127.0.0.1 keeps the port on this machine. That is reliable on Docker Engine 28.0.0 and later. On older versions, other hosts on the same local network could still reach it."
  - line: 6
    text: "The root filesystem is read-only. nginx writes its PID file and temporary files to /tmp, which is a tmpfs."
  - line: 9
    text: "Drops all 14 default capabilities. Add single ones back with cap_add only when something fails without them."
  - line: 12
    text: "Stops setuid programs from raising privileges."
  - line: 13
    text: "Caps the number of processes and threads. PostgreSQL uses one process per connection, so its limit below is higher."
  - line: 20
    text: "By default this image starts as root to fix file ownership, then switches user. Starting as postgres skips that step, so no capabilities are needed. It works with a new named volume because Docker copies the ownership from the image."
  - line: 22
    text: "The image reads the password from this file the first time it initializes the database. The secret must be readable by the postgres user."
  - line: 26
    text: "Volumes stay writable even when the root filesystem is read-only."
  - line: 30
    text: "PostgreSQL creates its Unix socket here, so it needs a writable tmpfs."
  - line: 43
    text: "An internal network has no route to other networks or the internet. The host can still reach the database, and the database can reach host services that listen on the network's gateway address."
```

An application service would join both networks, so it could reach the database while the web server could not.

To check a running container against what you intended, ask Docker for its settings:

```bash
docker inspect "$(docker compose ps -q web)" --format 'privileged={{ .HostConfig.Privileged }} readonly={{ .HostConfig.ReadonlyRootfs }} capdrop={{ .HostConfig.CapDrop }} user={{ .Config.User }}'
```

Use this builder to put together a hardened `docker run` command:

```command-builder
base: docker run -d
description: Build a docker run command that starts from least privilege
options:
  - flag: "--user"
    type: text
    label: "User and group"
    placeholder: "1000:1000"
    explanation: "Runs the process as this UID and GID instead of the image's default. Leave it empty if the image already uses a non-root user, or if it has to start as root and switch."
  - flag: ""
    type: select
    label: "Capabilities"
    explanation: "Start with none. Add single capabilities back only when the application fails without them."
    choices:
      - ["--cap-drop ALL", "None"]
      - ["--cap-drop ALL --cap-add CHOWN --cap-add SETGID --cap-add SETUID", "Start as root, then switch user (nginx)"]
  - flag: ""
    type: select
    label: "Privilege escalation"
    explanation: "Stops setuid programs such as su and sudo from gaining root."
    choices:
      - ["--security-opt no-new-privileges", "Blocked"]
  - flag: ""
    type: select
    label: "Root filesystem"
    explanation: "Read-only stops changes to the application's files. Most applications still need a writable /tmp."
    choices:
      - ["--read-only --tmpfs /tmp", "Read-only with a writable /tmp"]
      - ["--read-only", "Read-only"]
  - flag: "--pids-limit"
    type: text
    label: "Process limit"
    placeholder: "100"
    explanation: "The most processes and threads the container can have at once."
  - flag: "--memory"
    type: text
    label: "Memory limit"
    placeholder: "256m"
    explanation: "The most RAM the container can use. It may use the same amount of swap as well, unless you also set --memory-swap."
  - flag: "-p"
    type: text
    label: "Published port"
    placeholder: "127.0.0.1:8080:8080"
    explanation: "Include 127.0.0.1 to keep the port on this machine (Docker Engine 28.0.0 or later). Without an address, Docker publishes it on every interface."
  - flag: ""
    type: text
    label: "Image"
    placeholder: "nginxinc/nginx-unprivileged:1.28-alpine"
    explanation: "Required, and always last. Anything after the image is passed to the container as its command."
```

---

## Rootless Mode and User Namespaces

Everything so far makes a container harder to escape from. A **user namespace** limits what an escape is worth. It maps UIDs inside the container to different, unprivileged UIDs on the host, so root in the container has no special rights outside. It does not protect against bugs in the kernel itself, so keep the host patched either way.

Docker offers this in two forms, **rootless mode** and **`userns-remap`**:

| | Rootless mode | `userns-remap` |
|---|---|---|
| Daemon runs as | Your normal user | Root |
| Container root maps to | Your user | An unprivileged UID from a reserved range |
| If a container escapes | It has your user's access | It has no rights to the host's files, but shares its UID range with your other containers |
| If the daemon is compromised | The attacker has your user's access | The attacker has root |
| Main limits | No AppArmor or overlay networks, extra setup for ports below 1024 | No host network or host PID mode, `--privileged` needs `--userns=host` |

### Rootless Mode

Rootless mode runs the daemon and all containers without root. On Debian or Ubuntu with Docker's own packages:

```bash
sudo apt-get install -y uidmap docker-ce-rootless-extras

# Stop the system-wide daemon if you no longer need it
sudo systemctl disable --now docker.service docker.socket
sudo rm -f /var/run/docker.sock

# Run this as your normal user, without sudo
dockerd-rootless-setuptool.sh install

# Keep it running when you are logged out
sudo loginctl enable-linger "$USER"
```

If your user can still access the system-wide daemon's socket, the setup tool stops with an error unless you add `--force`. The tool also creates a CLI context named `rootless` and selects it. Images and volumes from the old daemon do not carry over, because rootless Docker keeps its data in `~/.local/share/docker`.

Confirm it with `docker info`, which lists `rootless` under Security Options. You can also look at the UID mapping from inside a container:

```bash
docker run --rm alpine:3.22 cat /proc/self/uid_map
#          0       1000          1
#          1     100000      65536
```

The first line says that UID 0 in the container is UID 1000 on the host, for one ID. The second maps every other UID to an unused range starting at 100000. Mounting `/` from the host no longer gives access to root's files, because the container only has your user's permissions.

By default, resource limits are only partly available: systemd passes the memory and process controllers to normal users, but not CPU. The [rootless tips page](https://docs.docker.com/engine/security/rootless/tips/) shows how to enable the rest.

### Remapping with a Root Daemon

If you need features that rootless mode lacks, `userns-remap` keeps the root daemon but remaps every container. Add this to `/etc/docker/daemon.json` and restart Docker:

```json
{
  "userns-remap": "default"
}
```

Docker creates a user called `dockremap` and uses its ID range. Enabling this hides your existing images, containers, and volumes, because Docker switches to a separate data directory. They come back if you turn it off. It is easiest to enable on a new host.

---

## Scan Images

Containers include operating system packages and libraries with known vulnerabilities. A scanner compares what is in the image with public vulnerability databases. This example uses [**Trivy**](https://trivy.dev/), which is open source and runs from a container:

```bash
docker run --rm -v trivy-cache:/root/.cache \
  aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36 \
  image \
  --scanners vuln --severity CRITICAL --ignore-unfixed --exit-code 1 \
  nginx:1.27.0-alpine
```

- The long `@sha256` part pins the exact scanner image. The end of this section explains why.
- `--severity` limits the report to the levels you list.
- `--ignore-unfixed` hides problems that have no fixed package yet, since you cannot act on them by updating.
- `--exit-code 1` makes the command fail when it finds something, which is what stops a CI job.

Trivy downloads the image from the registry itself, so this needs no Docker socket. Many examples mount the socket in order to scan local images, which hands the scanner control of the host. Use `docker save` and `--input` for those:

```bash
docker save my-app:1.0 -o my-app.tar
docker run --rm -v trivy-cache:/root/.cache \
  -v "$(pwd)/my-app.tar:/my-app.tar:ro" \
  aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36 \
  image --input /my-app.tar
```

Scan on a schedule as well as on every build. An image that was clean last month can have critical findings today without a single byte changing. The fix is usually to rebuild on an updated base image. Smaller images have fewer packages to patch, and [**Docker Hardened Images**](https://docs.docker.com/dhi/) offer minimal, regularly patched base images with a free tier.

### Your Scanner Is Part of Your Supply Chain

In March 2026, attackers used stolen credentials to publish a malicious Trivy release and to repoint almost every version tag of its GitHub Action at code that stole CI secrets. Pipelines that referred to the action by tag ran it automatically. A few days later, they pushed malicious Trivy images to Docker Hub as well. Anyone who pulled Trivy by digest was not affected. The [security advisory](https://github.com/aquasecurity/trivy/security/advisories/GHSA-69fq-xp46-6x23) lists the affected versions.

A tag can be moved. A commit SHA or an image digest cannot, so pin the tools in your pipeline by those. Check that an action pins its own dependencies too, because a pinned action can still call an unpinned one:

```yaml
- uses: aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25 # v0.36.0
```

The same applies to your base images. Use a tool such as [**Renovate**](https://docs.renovatebot.com/) or [**Dependabot**](https://docs.github.com/en/code-security/concepts/supply-chain-security/dependabot-version-updates) to propose updates to the pins, so that they do not go stale.

---

## Security Checklist

| Check | How |
|-------|-----|
| The process is not root | `USER` in the Dockerfile, or `--user` |
| No unneeded capabilities | `--cap-drop ALL`, then add back what fails |
| No privilege escalation | `--security-opt no-new-privileges` |
| Filesystem is read-only | `--read-only` with `--tmpfs` where needed |
| Memory and processes are limited | `--memory`, `--pids-limit` |
| Default seccomp and AppArmor profiles are on | No `unconfined`, no `--privileged` |
| The Docker socket is not mounted | Look for `docker.sock` in your Compose files |
| Ports are published only where needed | `127.0.0.1:8080:8080`, see [Docker Networking](networking.md) |
| Secrets are files | Compose `secrets`, not `environment` |
| Images are scanned and rebuilt | A scheduled CI job |
| CI tools and base images are pinned | Commit SHA or image digest |

To audit a whole host, [**Docker Bench for Security**](https://github.com/docker/docker-bench-security) checks the daemon and running containers against the CIS Docker Benchmark. Run it from a clone of the repository, because the project says its published image is out of date.

---

## Interactive Quizzes

```quiz
question: "A monitoring container needs container names, so someone mounts /var/run/docker.sock into it with :ro. What can an attacker who takes over that container do?"
type: multiple-choice
options:
  - text: "Only list containers, because the mount is read-only"
    feedback: "The :ro flag only stops changes to the socket file itself, such as its permissions. API requests still go through it."
  - text: "Take over the host by asking the daemon to start a container that mounts /"
    correct: true
    feedback: "Correct! The daemon runs as root and accepts any API request that arrives through the socket. A filtering proxy that allows only the calls the tool needs is the safer option."
  - text: "Nothing, because the monitoring process is not running as root"
    feedback: "Being non-root can block access to the socket file, but these containers are normally given access so that they work. Anyone who can use the socket controls the daemon."
  - text: "Only affect other containers, not the host"
    feedback: "Containers can mount host directories, so control of the daemon is control of the host."
```

```quiz
question: "You start nginx:1.28-alpine with --cap-drop ALL --cap-add CHOWN. docker ps shows it running, but requests fail. Why?"
type: multiple-choice
options:
  - text: "The master process started, but the workers cannot switch to the nginx user"
    correct: true
    feedback: "Correct! Switching user needs SETGID and SETUID. The master process stays up, so the container looks healthy while no worker survives to answer requests."
  - text: "nginx needs NET_BIND_SERVICE to listen on port 80 in any container"
    feedback: "Docker lets container processes bind low ports without it on current versions. The logs show setgid(101) failing instead."
  - text: "Dropping capabilities also disables the container's network"
    feedback: "Networking is handled by the network namespace. Capabilities control special powers, such as changing user."
  - text: "The image must be rebuilt after you change capabilities"
    feedback: "Capabilities are set when the container starts. They are not part of the image."
```

```quiz
question: "You write a custom seccomp profile that allows everything except the chmod calls, and pass it with --security-opt seccomp=profile.json. What is the effect?"
type: multiple-choice
options:
  - text: "The container has the default restrictions plus the chmod block"
    feedback: "Profiles do not stack. The custom one is used instead of the default."
  - text: "The container is less restricted than with no custom profile"
    correct: true
    feedback: "Correct! The custom profile replaces the default, so every call the default would have blocked is now allowed. Start from Docker's default profile and remove calls from it."
  - text: "The container fails to start, because the profile must be an allowlist"
    feedback: "Docker accepts either style. It does not check whether the result is stricter than the default."
  - text: "Only root in the container is affected"
    feedback: "seccomp filters apply to every process in the container, whatever its user."
```

```quiz
question: "A Compose service runs as UID 1000. Its file-based secret has mode 600 and belongs to UID 1001 on the host. You add uid: \"1000\" to the secret in compose.yml. What happens?"
type: multiple-choice
options:
  - text: "Compose changes the file's owner inside the container and the service can read it"
    feedback: "That would need a copy of the file. Compose bind-mounts file-based secrets, so they keep the host's owner and mode."
  - text: "The service still gets permission denied, and Compose prints a warning"
    correct: true
    feedback: "Correct! uid, gid, and mode are ignored for file-based secrets. Fix the ownership or mode on the host, and protect the directory that holds the file."
  - text: "Compose refuses to start the stack"
    feedback: "It only warns that the setting is ignored, which is easy to miss in the output."
  - text: "Compose changes the owner of the file on the host"
    feedback: "Compose never modifies the source file."
```

---

```exercise
title: "Harden a Container That Has Too Much Access"
difficulty: advanced
scenario: |
  A colleague shares the files in `./public` with this command:

  ```bash
  docker run -d --name files --privileged -p 8000:8000 \
    -v /:/data python:3.13-alpine \
    python -m http.server 8000 -d /data
  ```

  It works, but it serves the entire host filesystem to the network from a privileged container. Do not run it. Write a replacement that:

  1. Serves only `./public`, and cannot change it
  2. Accepts connections only from the same machine
  3. Runs as UID and GID 1000 with no capabilities and no way to gain privileges
  4. Has a read-only root filesystem
  5. Can use at most 128 MB of memory and 50 processes

  Then prove each point with commands instead of trusting the options.
hints:
  - "A bind mount with --mount type=bind takes a readonly option"
  - "Port 8000 is above 1024, so a non-root user needs no capability to use it"
  - "docker exec files touch /data/test shows whether the mount is really read-only"
  - "/proc/1/status inside the container shows CapEff and NoNewPrivs for the main process"
solution: |
  mkdir -p public
  echo hello > public/index.html

  docker run -d --name files \
    --user 1000:1000 \
    --cap-drop ALL \
    --security-opt no-new-privileges \
    --read-only \
    --memory 128m \
    --pids-limit 50 \
    -p 127.0.0.1:8000:8000 \
    --mount type=bind,source="$(pwd)/public",target=/data,readonly \
    python:3.13-alpine \
    python -m http.server 8000 -d /data

  # It still works (give the server a moment to start)
  sleep 2
  curl http://127.0.0.1:8000/
  # hello

  # Not root
  docker exec files id -u
  # 1000

  # Neither the shared files nor the root filesystem can be changed
  docker exec files touch /data/test
  # touch: /data/test: Read-only file system
  docker exec files touch /test
  # touch: /test: Read-only file system

  # No capabilities (all zeros) and no new privileges (1)
  docker exec files grep -E 'CapEff|NoNewPrivs' /proc/1/status

  # Published on this machine only
  docker port files
  # 8000/tcp -> 127.0.0.1:8000

  # Limits: 134217728 bytes and 50 processes
  docker inspect files --format '{{ .HostConfig.Memory }} {{ .HostConfig.PidsLimit }}'

  docker rm -f files
```

---

## Further Reading

- [Docker Engine Security](https://docs.docker.com/engine/security/) - official overview of isolation and the daemon's attack surface
- [Rootless Mode](https://docs.docker.com/engine/security/rootless/) - setup, limitations, and troubleshooting
- [Isolate Containers with a User Namespace](https://docs.docker.com/engine/security/userns-remap/) - configuring `userns-remap`
- [Seccomp Security Profiles](https://docs.docker.com/engine/security/seccomp/) - the default profile and the calls it blocks
- [AppArmor Security Profiles](https://docs.docker.com/engine/security/apparmor/) - writing and loading custom profiles
- [Protect the Docker Daemon Socket](https://docs.docker.com/engine/security/protect-access/) - remote access over SSH or TLS
- [Secrets in Compose](https://docs.docker.com/compose/how-tos/use-secrets/) - file and environment sources, and build secrets
- [OWASP Docker Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Docker_Security_Cheat_Sheet.html) - a short list of rules with explanations

---

**Previous:** [Docker Volumes and Storage](volumes.md) | **Next:** [Docker Troubleshooting](troubleshooting.md) | [Back to Index](README.md)
