---
description: "Diagnose Docker problems step by step: containers that exit or restart, exit codes and what 137 really means, debugging without a shell, build failures, and reclaiming disk space safely."
difficulty: intermediate
time_estimate: "45 min"
prerequisites:
  - fundamentals
learning_outcomes:
  - "Find out why a container stopped from its status, logs, exit code, and events"
  - "Tell an out-of-memory kill from a slow shutdown when both report exit code 137"
  - "Inspect a container that is stopped, restarting, or has no shell"
  - "Read a BuildKit error and reproduce a failing build step by hand"
  - "See what is using disk space and remove it without deleting data you need"
tags:
  - docker
  - containers
  - troubleshooting
  - debugging
---
# Docker Troubleshooting

When a container misbehaves, Docker has usually recorded why. The hard part is knowing which of a dozen commands holds the answer. This guide gives you an order to work in and shows what each failure looks like, so you can recognize it the next time.

The examples were run on Docker Engine 29. Older engines word some errors a little differently, mostly in the long prefix before the last colon. The part after the last colon is what to read, and it is stable across versions.

---

## Where to Start

Work from the outside in. Each question either finds the problem or rules out a layer.

```mermaid
flowchart TD
    A[Something is wrong] --> B{Is the container running?}
    B -->|No| C[docker ps -a: status and exit code]
    C --> D[docker logs: the last thing it said]
    D --> E[docker inspect: OOMKilled, Error, restart count]
    B -->|Restarting| D
    B -->|Yes| F{Does the app answer?}
    F -->|No| G[docker logs, health status, then exec or a debug container]
    F -->|Not from outside| H[Networking checks]
```

Two habits save most of the time. Always run `docker ps -a`, not `docker ps`, because a container that has exited is invisible without `-a`. And read the logs before changing anything, because restarting or removing the container is the usual first reflex and it can destroy the evidence.

For a container that runs but cannot be reached, the layered checks are in the [Troubleshooting section of Docker Networking](networking.md#troubleshooting). This guide covers everything else.

---

## The Container Will Not Stay Up

A container lives exactly as long as its main process. When that process exits, for any reason, the container stops. So "my container keeps stopping" always means "the main process exited", and the job is to find out how.

```terminal
title: Finding Out Why a Container Exited
description: A container starts and is gone a second later. Four commands tell you what happened.
steps:
  - command: "docker run -d --name ts-api alpine:3.22 sh -c 'echo \"FATAL: DATABASE_URL is not set\" >&2; exit 1'"
    output: "5c1f9a3e7b2d4f6a8c0e1b3d5f7a9c2e4b6d8f0a1c3e5b7d9f2a4c6e8b0d1f3a"
    narration: "Docker prints an ID, which only means the container was created and started. It says nothing about whether the process inside is still alive."
  - command: "docker ps"
    output: "CONTAINER ID   IMAGE     COMMAND   CREATED   STATUS    PORTS     NAMES"
    narration: "Nothing is listed. docker ps shows running containers only, so a container that has exited simply is not there."
  - command: "docker ps -a --filter name=ts-api --format 'table {{.Names}}\\t{{.Status}}\\t{{.Image}}'"
    output: |
      NAMES     STATUS                     IMAGE
      ts-api    Exited (1) 4 seconds ago   alpine:3.22
    narration: "With -a the container appears. It exited with code 1, which is the application's own way of saying it failed."
  - command: "docker logs ts-api"
    output: "FATAL: DATABASE_URL is not set"
    narration: "The logs are everything the process wrote to stdout and stderr, and they are kept after the container stops. Here they state the cause outright."
  - command: "docker inspect ts-api --format '{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}'"
    output: "exited exit=1 oom=false"
    narration: "inspect confirms the exit code and rules out an out-of-memory kill. For a plain application error the logs are the better source, but these fields matter when the logs are empty."
  - command: "docker exec ts-api sh"
    output: "Error response from daemon: container 5c1f9a3e7b2d4f6a8c0e1b3d5f7a9c2e4b6d8f0a1c3e5b7d9f2a4c6e8b0d1f3a is not running"
    narration: "You cannot exec into a stopped container. Later sections show how to look at its files anyway."
```

### Exit Codes

The exit code narrows the search before you read a single log line. The first group comes from the application, the second from Docker, and the third from signals.

| Code | Meaning | Where to look |
|------|---------|---------------|
| `0` | The process finished without error | Was it supposed to keep running? See below |
| `1` to `124` | The application reported a failure | `docker logs` |
| `125` | Docker could not start the container at all | The error printed by `docker run` |
| `126` | The command exists but cannot be executed | File permissions, or a path that is not a program |
| `127` | The command was not found | Typo in `CMD`, or the binary is not in the image |
| `137` | Killed with SIGKILL (128 + 9) | `OOMKilled`, then how it was stopped |
| `139` | Segmentation fault (128 + 11) | A crash in native code |
| `143` | Ended by SIGTERM (128 + 15) | Normal for `docker stop` |
| `255` | Exit status out of range, or the program could not be loaded | The error on the last log line |

Codes above 128 mean the process was ended by a signal, and subtracting 128 gives the signal number.

For 125, 126, and 127, the reason is on the last part of the error that `docker run` prints:

```text
exec: "nosuchcmd": executable file not found in $PATH        (127)
exec: "/etc/hostname": permission denied                     (126)
docker.io/library/alpine:3.22nope: not found                 (125)
```

With 126 and 127 the container exists with the status `Created`, not `Exited`, because its process never started. That also means `docker logs` has nothing to show. With 125 there is often no container at all.

### Exit Code 137 Has Three Causes

137 means the process received SIGKILL. It does not say who sent it, and the three possible senders call for different fixes.

```terminal
title: Three Ways to Get Exit Code 137
description: The same exit code from an out-of-memory kill and from a slow shutdown, and the one field that tells them apart.
steps:
  - command: "docker run --name ts-worker --memory 32m --memory-swap 32m alpine:3.22 sh -c 'tail /dev/zero'; echo \"exit code: $?\""
    output: "exit code: 137"
    narration: "The container may use 32 MB and the process tries to hold an endless stream in memory. The kernel kills it. Nothing is printed, because a process killed this way gets no chance to say anything."
  - command: "docker inspect ts-worker --format 'exit={{.State.ExitCode}} oom={{.State.OOMKilled}}'"
    output: "exit=137 oom=true"
    narration: "OOMKilled is true. This is the out-of-memory case: raise the limit, or find out why the process needs so much."
  - command: "docker run -d --name ts-slow alpine:3.22 sleep 3600"
    output: "e2a7c4f19b3d5e8a0c6f2b4d7e9a1c3f5b8d0e2a4c6f9b1d3e5a7c0f2b4d6e8a"
    narration: "A second container, with no memory limit, running a process that does nothing."
  - command: "time docker stop ts-slow"
    output: |
      ts-slow

      real    0m10.371s
      user    0m0.006s
      sys     0m0.018s
    narration: "Stopping it takes ten seconds. docker stop sends SIGTERM, waits ten seconds for the process to exit, then sends SIGKILL. The process ignored the first signal."
  - command: "docker inspect ts-slow --format 'exit={{.State.ExitCode}} oom={{.State.OOMKilled}}'"
    output: "exit=137 oom=false"
    narration: "137 again, with OOMKilled false. This container was not short of memory. It was killed because it did not shut down when asked."
  - command: "docker run -d --init --name ts-quick alpine:3.22 sleep 3600 && docker stop ts-quick && docker inspect ts-quick --format 'exit={{.State.ExitCode}}'"
    output: |
      7d3b9e1f5a2c4d6e8f0a1b3c5d7e9f2a4b6c8d0e1f3a5b7c9d2e4f6a8b0c1d3e
      ts-quick
      exit=143
    narration: "The same command with --init stops at once and reports 143. Docker's small init process runs as PID 1 and passes the signal on, and sleep exits on SIGTERM as it normally would."
```

| `OOMKilled` | How it stopped | Cause | Fix |
|-------------|----------------|-------|-----|
| `true` | By itself | A process exceeded the container's memory limit | Raise `--memory`, or reduce what the process uses |
| `false` | `docker stop`, about 10 seconds | The main process ignored SIGTERM | Handle SIGTERM, or run with `--init` |
| `false` | `docker kill`, or `docker rm -f` | Someone sent SIGKILL directly | Nothing to fix |

The slow shutdown deserves an explanation, because it affects every deployment and restart. A process running as PID 1 gets special treatment from the kernel: signals it has not installed a handler for are ignored, including SIGTERM. Many programs never install one because outside a container they are never PID 1. Three things help:

- Run with `--init` (or `init: true` in Compose), as above
- Handle SIGTERM in the application, which also lets it finish requests and close connections
- Use the exec form `CMD ["myapp"]` in the Dockerfile. With the shell form `CMD myapp`, a shell starts your program, and on many base images that shell stays as PID 1 and does not pass signals on. Exec form makes your program PID 1, so it still needs a SIGTERM handler or `--init`

One more trap: `OOMKilled` is true if **any** process in the container was killed for memory, not only the main one. A container whose main process survives while a worker is killed stays `Up`, with `OOMKilled` already true. In a test, such a container was later stopped with `docker stop`, timed out, and showed `exit=137 oom=true`. To see when the kills happened, ask for the events:

```bash
docker events --since 1h --until 0s --filter container=ts-worker --filter event=oom
```

`--until 0s` makes the command print what it has and return. Without it, `docker events` keeps waiting for new events.

### It Exits at Once With Code 0

```bash
docker run --name ts-bg alpine:3.22 sh -c 'sleep 3600 &'
docker ps -a --filter name=ts-bg --format '{{.Status}}'
```

```text
Exited (0) 1 second ago
```

The command returns at once, and nothing failed. The main process started something in the background and finished, and the container ended with it. This is what happens when a service is started the way an init script would start it: with `service nginx start`, a trailing `&`, or a daemon that forks. Run the service in the foreground instead, such as `nginx -g 'daemon off;'`. The logs are empty in this case, which is itself a clue.

### Restart Loops

With a restart policy, a failing container is started again and again, and its status alternates:

```text
Restarting (1) Less than a second ago
```

The number in brackets is the last exit code. While a container is in this state you cannot exec into it:

```text
Error response from daemon: Container 1f745c48... is restarting, wait until the container is running
```

Docker waits longer before each attempt, starting at 100 ms and doubling up to one minute, so a loop gets slower as it goes on. The logs from every attempt are kept in one stream. Read the end of it, and count the attempts:

```bash
docker logs --tail 20 looper
docker inspect looper --format 'restarts={{.RestartCount}} policy={{.HostConfig.RestartPolicy.Name}}'
```

To hold the container still while you investigate, turn the policy off without removing anything:

```bash
docker update --restart no looper
```

The examples in this section leave five stopped containers behind. Remove them when you are done:

```bash
docker rm ts-api ts-worker ts-slow ts-quick ts-bg
```

```quiz
question: "A container stops during every deployment with exit code 137. Deployments take about ten seconds longer per container than expected. docker inspect shows OOMKilled=false. What is the most likely cause?"
type: multiple-choice
options:
  - text: "The main process ignores SIGTERM, so docker stop waits out its timeout and then kills it"
    correct: true
    feedback: "Correct! The ten second delay is the giveaway. docker stop sends SIGTERM, waits ten seconds, then sends SIGKILL, which gives 137. Run with --init or handle SIGTERM in the application, and the container will stop at once with 143 or 0."
  - text: "The container is running out of memory"
    feedback: "An out-of-memory kill would set OOMKilled to true, and it would happen under load, not exactly when the container is asked to stop."
  - text: "The application has a bug that makes it crash on shutdown"
    feedback: "A crash would produce the application's own exit code, or 139 for a segmentation fault. 137 means something outside the process sent SIGKILL."
  - text: "The memory limit is set too high"
    feedback: "A generous limit does not kill anything. And OOMKilled is false, so memory is not involved here."
```

---

## Looking Inside

### Logs

`docker logs` is the first stop, and a few flags make it far more useful on a busy container.

```bash
docker logs --tail 50 my-app          # the last 50 lines
docker logs --since 10m my-app        # the last ten minutes
docker logs -t --tail 5 my-app        # with timestamps
docker logs -f --tail 0 my-app        # follow new lines only
docker logs my-app 2>/dev/null        # stdout only, dropping stderr
```

Docker keeps the two output streams separate, so the last form is a quick way to split application output from errors.

If the logs are empty, check three things. The application may write to a file inside the container instead of to stdout. The process may have died before printing anything, as with an out-of-memory kill. Or the container may use a logging driver that cannot be read back, in which case Docker says so:

```text
Error response from daemon: configured logging driver does not support reading
```

### Configuration as Docker Sees It

Many problems are a mismatch between what you meant to pass and what the container received. `docker inspect` shows the container's real configuration. The full output is long, so ask for the part you need:

```bash
# Environment variables
docker inspect my-app --format '{{range .Config.Env}}{{println .}}{{end}}'

# Mounts: type, source, destination, and whether it is writable
docker inspect my-app --format '{{range .Mounts}}{{.Type}} {{.Source}} -> {{.Destination}} rw={{.RW}}{{println}}{{end}}'

# The command that is running
docker inspect my-app --format '{{.Path}} {{join .Args " "}}'

# Published ports
docker port my-app
```

A typo in a variable name, a bind mount pointing at the wrong host directory, or a read-only mount the application tries to write to all show up here in seconds.

### A Stopped Container Still Has Its Files

A stopped container cannot run commands, but its filesystem is intact until you remove it. That is another reason not to reach for `docker rm` first.

```bash
# What changed compared with the image: A added, C changed, D deleted
docker diff my-app

# Copy a file out
docker cp my-app:/var/log/app.log ./app.log

# Save the stopped container as an image, then open a shell in a copy of it
docker commit my-app my-app-debug
docker run --rm -it my-app-debug sh
```

The last pair is the way to explore a container that dies too fast to exec into. If the image's normal command is what crashes, bypass it:

```bash
docker run --rm -it --entrypoint sh my-app-debug
```

Remove the debug image when you are done with `docker rmi my-app-debug`.

### Containers With No Shell

Minimal production images often contain one binary and nothing else. There is no shell to exec into, and that is deliberate. You do not need one. A second container can join the first one's process and network namespaces and bring its own tools.

```terminal
title: Debugging a Container With No Shell
description: The whoami image holds a single binary. A throwaway BusyBox container supplies the tools and looks at it from the inside.
steps:
  - command: "docker run -d --name ts-web traefik/whoami:v1.11"
    output: "a4c8e1f3b5d7092e6a8c0f2b4d6e8a1c3f5b7d9e0a2c4f6b8d1e3a5c7f9b0d2e"
    narration: "A small web server built from scratch. The image contains the program and no operating system files."
  - command: "docker exec ts-web sh"
    output: 'OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH'
    narration: "There is no shell in the image, so exec has nothing to run. Read the end of the message: sh was not found."
  - command: "docker run --rm --pid container:ts-web --network container:ts-web busybox:1.37 ps"
    output: |
      PID   USER     TIME  COMMAND
          1 root      0:00 /whoami
          7 root      0:00 ps
    narration: "A BusyBox container that shares ts-web's process namespace can see its processes. PID 1 is the web server. The debug container is removed as soon as the command ends."
  - command: "docker run --rm --pid container:ts-web --network container:ts-web busybox:1.37 netstat -ltn"
    output: |
      Active Internet connections (only servers)
      Proto Recv-Q Send-Q Local Address           Foreign Address         State
      tcp        0      0 :::80                   :::*                    LISTEN
    narration: "Sharing the network namespace shows the server's listening sockets. It listens on port 80 on all interfaces."
  - command: "docker run --rm --pid container:ts-web --network container:ts-web busybox:1.37 wget -q -O - http://localhost:80/ | head -3"
    output: |
      Hostname: a4c8e1f3b5d7
      IP: 127.0.0.1
      IP: ::1
    narration: "localhost here is ts-web's own loopback interface, so this request tests the server from inside, with no published port or firewall in the way."
  - command: "docker run --rm --pid container:ts-web busybox:1.37 ls /proc/1/root/"
    output: |
      dev
      etc
      proc
      sys
      usr
      whoami
    narration: "/proc/1/root is the root filesystem of PID 1, which is the target container. You can read its files without a single tool being installed in it."
  - command: "docker rm -f ts-web"
    output: "ts-web"
    narration: "Remove the test container. The debug containers used --rm, so they are already gone."
```

The last step has one condition. If the target runs as a non-root user, a root debug container is refused with `Permission denied`. Start the debug container with the target's own user and group IDs, for example `--user 1000:1000`, or add `--cap-add SYS_PTRACE`.

### Health, Processes, and Resources

```bash
docker top my-app
docker stats --no-stream my-app
docker inspect my-app --format '{{.State.Health.Status}} failing={{.State.Health.FailingStreak}}'
```

`docker top` lists the container's processes from the host's side, which works on images with no `ps`. `docker stats --no-stream` prints one sample of CPU and memory use, including memory against the limit. A container close to its limit is the next out-of-memory kill.

A container with a health check shows its state in `docker ps` as `(healthy)`, `(unhealthy)`, or `(health: starting)`. An unhealthy container is still running: Docker reports the state and does not restart it. The output of the failing check is recorded, and it usually names the problem:

```bash
docker inspect my-app --format '{{range .State.Health.Log}}exit={{.ExitCode}} {{.Output}}{{end}}'
```

```text
exit=1 wget: can't connect to remote host: Connection refused
```

```command-builder
base: "docker logs"
description: "Build a docker logs command for a busy or failing container"
options:
  - flag: "--tail"
    type: text
    label: "Last N lines"
    explanation: "Start from the end. Without it you get the whole log from the beginning, which can be very long."
    placeholder: "100"
  - flag: "--since"
    type: text
    label: "Since"
    explanation: "Only lines newer than this. Takes a duration such as 10m or 2h, or a timestamp."
    placeholder: "10m"
  - flag: ""
    type: select
    label: "Timestamps"
    explanation: "Prefix each line with the time Docker received it. Useful when the application does not log times itself."
    choices:
      - ["", "No"]
      - ["-t", "Yes"]
  - flag: ""
    type: select
    label: "Follow"
    explanation: "Keep printing new lines until you press Ctrl+C."
    choices:
      - ["", "Print and exit"]
      - ["-f", "Follow new output"]
  - flag: ""
    type: text
    label: "Container (required)"
    explanation: "The container's name or ID. It can be a stopped container."
    placeholder: "my-app"
```

---

## Errors Before the Application Starts

Some failures come from Docker itself, before your process runs. They are printed by `docker run` or `docker compose up`, and the cause is in the last part of the message.

| The message ends with | Cause | What to do |
|-----------------------|-------|------------|
| `The container name "/api" is already in use` | A container with that name exists, possibly stopped | `docker ps -a`, then `docker rm api` |
| `Bind for 127.0.0.1:8080 failed: port is already allocated` | Another container has published that host port | `docker ps` and look at the PORTS column |
| `pull access denied ... repository does not exist or may require 'docker login'` | Misspelled image name, or a private image | Check the name, then `docker login` |
| `alpine:0.0.999: not found` | The image exists but the tag does not | Check the tag on the registry |
| `exec format error` | The image was built for another CPU architecture | `docker image inspect IMAGE --format '{{.Architecture}}'` |
| `exec /server: no such file or directory`, though the file is there | The program needs a loader or libraries that are missing from the image | Build a static binary, or use a base image with the right C library |
| `failed to connect to the docker API ... check if the path is correct and if the daemon is running`, or on older versions `Cannot connect to the Docker daemon ... Is the docker daemon running?` | The Docker daemon is stopped, or `DOCKER_HOST` points at the wrong place | `sudo systemctl status docker` |
| `permission denied while trying to connect to the docker API` (older versions: `... to the Docker daemon socket`) | Your user may not use the Docker socket | Add the user to the `docker` group and log in again |

Two rows need a note.

The architecture error appears when you run, for example, an `arm64` image on an `amd64` server that has no emulator set up. Docker Desktop includes emulation, so the same image can work on a laptop and fail on a server. Pull or build the image for the server's architecture.

The "no such file or directory" for a file that plainly exists is the most confusing message on the list. The kernel is reporting that it cannot find the program's **loader**, the helper that a dynamically linked binary names inside itself. It happens when a binary built on a glibc system such as Debian is copied into an Alpine or `scratch` image. A test image made by copying a dynamically linked BusyBox binary into `scratch` failed exactly this way, with exit code 255.

---

## Compose Projects

The same method applies, with Compose's own versions of the commands. They act on every service in the project, or on one if you name it.

```bash
docker compose ps -a                # every service, including stopped ones
docker compose logs --tail 50 db    # one service's logs
docker compose config               # the file as Compose understands it
```

`docker compose ps` has the same blind spot as `docker ps`, so use `-a`. When a service waits for another to become healthy and that one fails, the error names the dependency:

```text
dependency failed to start: container myproject-db-1 exited (1)
```

Go straight to the logs of the service it names:

```text
db-1  | FATAL: POSTGRES_PASSWORD is not set
```

`docker compose config` prints the configuration after variables are filled in and files are merged. Use it when a value is not what you expect, and to find syntax errors, which it reports with a line and column:

```text
mapping values are not allowed in this context
```

That message usually means a colon followed by a space in a value that is not quoted. Quote the value. Wrong indentation can produce the same message, so check the line it points at.

---

## Build Failures

BuildKit prints a failing build in three parts: the output of the step that failed, the Dockerfile with the failing line marked, and a one line summary. Read them in that order.

```text
 > [3/4] RUN apk add --no-cache nosuchpackage:
0.874 ERROR: unable to select packages:
0.874   nosuchpackage (no such package):
------
Dockerfile:3
--------------------
   1 |     FROM alpine:3.22
   2 |     RUN echo "step one ok"
   3 | >>> RUN apk add --no-cache nosuchpackage
   4 |     RUN echo "never runs"
--------------------
ERROR: failed to build: failed to solve: process "/bin/sh -c apk add --no-cache nosuchpackage" did not complete successfully: exit code: 1
```

The summary only says a command exited with code 1. The lines under `[3/4]` are that command's own output, and they hold the actual reason.

By default BuildKit collapses the output of steps that succeed. To see everything each step printed, and to rule out a cached result, rebuild with:

```bash
docker build --progress=plain --no-cache -t my-app .
```

### COPY Says a File Is Not Found

```text
ERROR: failed to build: failed to solve: failed to compute cache key: failed to calculate checksum of ref ...: "/requirements.txt": not found
```

This has two causes that produce the identical message. Either the file is not in the build context, which is the directory you passed to `docker build`, or it is there and a pattern in `.dockerignore` excludes it. Check both:

```bash
ls requirements.txt
cat .dockerignore
```

Paths in `COPY` are relative to the build context, not to the Dockerfile and not to your current directory.

### Reproduce the Failing Step by Hand

When a `RUN` step fails and the output is not enough, get a shell in the image as it was just before that step. Name the stage before the failure, build up to it, and run it:

```dockerfile
FROM alpine:3.22 AS base
RUN echo "step one ok" > /built.txt

FROM base AS final
RUN apk add --no-cache nosuchpackage
```

```bash
docker build --target base -t my-app-base .
docker run --rm -it my-app-base sh
```

Inside that shell you can run the failing command, try variations, and look at the filesystem, without waiting for a rebuild each time.

### The Build Works but Uses Old Results

Docker reuses a step's cached result when the instruction and its inputs have not changed. It cannot know that a command would give a different answer today. A step such as `RUN apt-get update` or `RUN curl ...` is cached like any other, so a rebuild can keep using package lists or downloads from weeks ago.

```bash
docker build --no-cache -t my-app .   # ignore the cache for every step
docker build --pull -t my-app .       # check for a newer base image
```

For how to order instructions so the cache helps instead of hurting, see [Dockerfile Best Practices](dockerfile-best-practices.md#layer-ordering-and-cache-optimization).

```quiz
question: "A build fails at 'COPY config.yml /app/' with \"/config.yml\": not found. Running ls in the project directory shows config.yml is there. What should you check next?"
type: multiple-choice
options:
  - text: "The .dockerignore file, for a pattern that matches config.yml"
    correct: true
    feedback: "Correct! A file excluded by .dockerignore is never sent to the builder, and the error is word for word the same as for a file that does not exist. A broad pattern such as *.yml is a common culprit."
  - text: "The file's permissions inside the image"
    feedback: "The file never reached the image. The build stopped while looking for it in the build context."
  - text: "Whether the base image contains config.yml"
    feedback: "COPY takes files from the build context on your machine, not from the base image."
  - text: "Whether the Docker daemon has enough memory"
    feedback: "A memory problem would not produce a 'not found' message naming one file."
```

---

## Disk Space

Docker deletes very little on its own. Some setups trim old build cache automatically, and nothing else is cleaned up for you. Stopped containers, old images, build cache, and logs accumulate until the disk is full, and a full disk causes failures that look unrelated: builds that stop halfway, databases that refuse writes, containers that will not start.

Start with the summary:

```bash
docker system df
```

```text
TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE
Images          24        6         9.81GB    7.2GB (73%)
Containers      11        4         212MB     180MB (84%)
Local Volumes   8         3         3.4GB     1.1GB (32%)
Build Cache     310       0         14.6GB    14.6GB
```

`RECLAIMABLE` is the most that cleaning up that type could free. Build cache is often the largest line and the safest to clear. For a per-item breakdown, add `-v`. To see how much each container has written to its own filesystem:

```bash
docker ps -a -s --format 'table {{.Names}}\t{{.Size}}'
```

The first figure is what the container itself has written. A large one means the application is writing data inside the container that belongs in a volume.

### Logs Are Not in That Summary

Container logs are stored on the host and `docker system df` does not count them. With the default `json-file` driver they are also never rotated, so one talkative container can fill a disk by itself. Find the file and its size:

```bash
docker inspect my-app --format '{{.LogPath}}'
sudo du -h "$(docker inspect my-app --format '{{.LogPath}}')"
```

Set a limit when you start a container:

```bash
docker run -d --name ts-limited --log-opt max-size=10m --log-opt max-file=3 alpine:3.22 sleep 3600
docker inspect ts-limited --format '{{json .HostConfig.LogConfig}}'
docker rm -f ts-limited
```

Or set it for every new container in `/etc/docker/daemon.json`, then restart Docker:

```json
{
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "10m",
    "max-file": "3"
  }
}
```

The daemon setting applies only to containers created after the restart. Existing containers keep their old setting until you create them again.

### Cleaning Up

Each kind of object has its own prune command. They differ a great deal in how much they can cost you.

| Command | Removes | Risk |
|---------|---------|------|
| `docker container prune` | All stopped containers | Low. Their logs and any files written inside them go too |
| `docker image prune` | Images with no tag that nothing uses | Low |
| `docker image prune -a` | Every image no container is using | Medium. They must be pulled or built again |
| `docker builder prune` | Dangling build cache, or all unused build cache with `-a` | Low. The next build is slower |
| `docker volume prune` | Unused anonymous volumes | Medium |
| `docker volume prune -a` | Every volume no container is using, named ones included | High. This is your data |
| `docker system prune` | Stopped containers, unused networks, untagged images, dangling build cache | Low |
| `docker system prune -a --volumes` | Everything `system prune` removes, plus every unused image and unused anonymous volumes | High |

!!! danger "A removed container does not protect its volume"
    Prune commands treat a volume as unused when no container refers to it. If you removed a database container meaning to create it again, its named volume is unused at that moment, and `docker volume prune -a` deletes it for good. Since Docker Engine 23, `docker volume prune` without `-a` removes only anonymous volumes, which is why the plain form is the safer habit. List what would go first with `docker volume ls --filter dangling=true`.

Every prune command asks for confirmation and accepts filters that narrow what it touches:

```bash
docker container prune --filter until=24h     # created more than a day ago
docker builder prune --filter until=168h      # build cache older than a week
docker image prune -a --filter until=720h     # unused images older than 30 days
```

For how volumes hold data and how to back them up before cleaning, see [Docker Volumes and Storage](volumes.md#cleaning-up-volumes).

```quiz
question: "A server's disk is full. docker system df shows 14 GB of build cache, 7 GB of reclaimable images, and 1 GB of reclaimable volumes. The server runs a database whose container was removed an hour ago for an upgrade. Which command frees the most space without risking data?"
type: multiple-choice
options:
  - text: "docker builder prune -a"
    correct: true
    feedback: "Correct! Build cache is the largest item and holds nothing that cannot be rebuilt. The only cost is a slower next build. If more space is needed, docker image prune -a is the next step, and it does not touch volumes either."
  - text: "docker system prune -a --volumes"
    feedback: "This frees the most, and it also removes anonymous volumes. With a database container removed an hour ago, anything that touches volumes is the wrong first move."
  - text: "docker volume prune -a"
    feedback: "The database's container is gone, so its named volume counts as unused. This command would delete the database."
  - text: "docker container prune"
    feedback: "Safe, but stopped containers are rarely where the space is. Here it would free a small fraction of what the build cache holds."
```

---

## Practice

````exercise
title: Diagnose Three Containers
difficulty: intermediate
scenario: |
  Start three containers that each fail in a different way:

  ```bash
  docker run -d --name ex-one --memory 32m --memory-swap 32m alpine:3.22 sh -c 'tail /dev/zero'
  docker run -d --name ex-two --restart on-failure:3 alpine:3.22 sh -c 'cat /config/app.conf'
  docker run -d --name ex-three alpine:3.22 sh -c 'sleep 3600 &'
  ```

  Wait ten seconds, then for each container:

  1. Find its status and exit code
  2. State why it is not running, in one sentence
  3. Name the command whose output proves it

  Then say what you would change to fix each one.
hints:
  - "Start with docker ps -a for all three. The exit codes already separate them: one is a signal, one is an application error, one is a success."
  - "For the first, the exit code alone is not proof. One field in docker inspect distinguishes an out-of-memory kill from other causes of the same code."
  - "The second has a restart policy. Its logs hold the output of every attempt, and docker inspect knows how many attempts there were."
  - "The third has empty logs and a clean exit. Think about what the main process was and when it finished."
solution: |
  ```bash
  docker ps -a --filter name=ex- --format 'table {{.Names}}\t{{.Status}}'
  ```

  ```text
  NAMES      STATUS
  ex-three   Exited (0) 12 seconds ago
  ex-two     Exited (1) 9 seconds ago
  ex-one     Exited (137) 12 seconds ago
  ```

  **ex-one** was killed for exceeding its 32 MB memory limit.

  ```bash
  docker inspect ex-one --format 'exit={{.State.ExitCode}} oom={{.State.OOMKilled}}'
  ```

  This prints `exit=137 oom=true`. The exit code says SIGKILL, and `OOMKilled` says the kernel sent it for memory. The logs are empty, because the process had no chance to write anything. Fix it by raising `--memory` or by making the process use less.

  **ex-two** could not find its configuration file, and Docker gave up after three restarts.

  ```bash
  docker logs ex-two
  docker inspect ex-two --format 'restarts={{.RestartCount}}'
  ```

  The logs show `cat: can't open '/config/app.conf': No such file or directory` four times: the first run and three restarts. `RestartCount` is 3. Fix it by mounting the configuration, for example `-v ./config:/config:ro`. A restart policy cannot repair a failure that happens the same way every time.

  **ex-three** did nothing wrong. Its main process was a shell that started `sleep` in the background and then finished, so the container ended with exit code 0.

  ```bash
  docker logs ex-three
  docker inspect ex-three --format '{{.Path}} {{join .Args " "}}'
  ```

  The logs are empty, and the command shows the trailing `&`. Fix it by running the process in the foreground: `sleep 3600` without the `&`.

  Clean up:

  ```bash
  docker rm ex-one ex-two ex-three
  ```
````

---

## Further Reading

- [docker container inspect](https://docs.docker.com/reference/cli/docker/container/inspect/) - the command reference, including Go template formatting
- [Start containers automatically](https://docs.docker.com/engine/containers/start-containers-automatically/) - restart policies and when they apply
- [Resource constraints](https://docs.docker.com/engine/containers/resource_constraints/) - memory limits and what happens when a container exceeds them
- [Configure logging drivers](https://docs.docker.com/engine/logging/configure/) - log rotation and the alternatives to `json-file`
- [Prune unused Docker objects](https://docs.docker.com/engine/manage-resources/pruning/) - what each prune command removes
- [Docker Engine troubleshooting](https://docs.docker.com/engine/daemon/troubleshoot/) - problems with the daemon itself

---

**Previous:** [Docker Security](security.md) | **Next:** [Docker in Production](production.md) | [Back to Index](README.md)
