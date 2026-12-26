---
description: "Run Docker containers in production: restart policies, health checks, resource limits, graceful shutdown, log rotation, monitoring, safe updates, and when to move to an orchestrator."
difficulty: advanced
time_estimate: "50 min"
prerequisites:
  - fundamentals
  - compose
learning_outcomes:
  - "Choose a restart policy and predict what it does after a crash, a manual stop, and a reboot"
  - "Write health checks that gate startup order and deployments"
  - "Set memory, CPU, and process limits and confirm they are applied"
  - "Configure log rotation and pick a logging driver"
  - "Update a running service, measure the cost, and roll back"
  - "Decide when a single host with Compose is enough and when to use an orchestrator"
tags:
  - docker
  - containers
  - production
  - operations
---
# Docker in Production

A container that works on your laptop is not yet a service. In production it has to come back after a crash and after a reboot, report when it is broken, stay inside its share of the machine, shut down without dropping work, keep its logs from filling the disk, and be replaceable with a newer version. None of that happens by default. Each one is a setting, and this guide goes through them in the order you are likely to need them.

The examples were run on Docker Engine 29 with Compose v5. Most are Compose files, because that is how single-host deployments are usually described, and every setting has a `docker run` flag that does the same thing.

| Question | Setting | Default |
|----------|---------|---------|
| Does it come back after a crash or reboot? | Restart policy | Never restarted |
| Does anything notice when it hangs? | Health check | No check |
| Can it starve the rest of the host? | Resource limits | No limits |
| Does it finish its work when stopped? | Stop signal and grace period | Killed after 10 seconds |
| Will its logs fill the disk? | Logging driver and rotation | Unlimited |
| Can you tell what it is doing? | Monitoring | Nothing collected |
| Can you replace it safely? | Pinned image versions | Whatever the tag points at |

---

## Restart Policies

A **restart policy** tells Docker what to do when a container's main process exits. Without one, a crashed container stays down until someone starts it.

| Policy | After a crash (non-zero exit) | After a clean exit (code 0) | After you stop it | After the daemon or host restarts |
|--------|-------------------------------|-----------------------------|-------------------|-----------------------------------|
| `no` (default) | Stays down | Stays down | Stays down | Stays down |
| `on-failure[:N]` | Restarted, up to N times if given | Stays down | Stays down | Do not rely on it (see below) |
| `always` | Restarted | Restarted | Stays down | Started, even if you had stopped it |
| `unless-stopped` | Restarted | Restarted | Stays down | Started only if it was running before |

Set it with `--restart` on `docker run`, or `restart:` in a Compose file:

```yaml
services:
  web:
    image: nginx:1.30-alpine
    restart: unless-stopped
```

For a long-running service, `unless-stopped` is the usual choice. It differs from `always` in one case: a container you stopped on purpose stays stopped after a reboot. With `always`, a service you took down for maintenance comes back by itself the next time the daemon starts.

Use `on-failure` for jobs that are supposed to finish. A job that exits with code 0 is done and should not run again, which is exactly what `always` would make it do.

A few details decide whether a policy helps or hurts:

- **`on-failure` is not a boot policy.** Docker's documentation says an `on-failure` container is not started when the daemon restarts. A container that was killed during shutdown has a non-zero exit code, though, and may be started anyway. For anything that must come back after a reboot, use `unless-stopped`.
- **A manual stop is respected.** `docker stop` and `docker kill` both leave the container down under every policy. A process that is killed from inside, including by the kernel for running out of memory, counts as a crash and is restarted.
- **Restarts slow down.** Docker waits 100 ms before the first restart and doubles the wait each time, up to one minute. The wait resets once a container has stayed up for ten seconds.
- **A restart policy cannot fix a failure that repeats.** A container with a missing configuration file restarts forever, using CPU and filling logs. Watch the restart count: `docker inspect --format '{{.RestartCount}}' NAME`.
- **`--rm` and `--restart` cannot be combined.** Docker refuses with `conflicting options: cannot specify both --restart and --rm`.
- **The Docker service itself must start at boot**, or nothing comes back after a reboot. On a systemd host: `sudo systemctl enable docker`.

A restart policy reacts to the process exiting. It does nothing for a process that is still running but no longer working. That is what health checks are for.

```quiz
question: "You stop a container with docker stop for maintenance. The host reboots overnight. In the morning the container is running again. Which restart policy does it have?"
type: multiple-choice
options:
  - text: "always"
    correct: true
    feedback: "Correct! With always, a manual stop holds only until the daemon restarts. After that the container is started again. unless-stopped remembers that you stopped it and leaves it down."
  - text: "unless-stopped"
    feedback: "unless-stopped is the policy that would have kept it down. It starts a container after a reboot only if it was running before."
  - text: "on-failure"
    feedback: "A manual stop is not a failure, so on-failure has no reason to start the container again. It is meant for jobs, not for services that must return after a reboot."
  - text: "no"
    feedback: "With no policy the container would still be stopped in the morning."
```

---

## Health Checks

Docker knows whether a container's process is running. It does not know whether the application inside is answering. A **health check** is a command Docker runs inside the container on a schedule. Exit code 0 means healthy, and 1 means unhealthy.

```yaml
services:
  web:
    image: nginx:1.30-alpine
    healthcheck:
      test: ["CMD-SHELL", "wget -q -O /dev/null http://localhost/ || exit 1"]
      interval: 30s
      timeout: 3s
      retries: 3
      start_period: 20s
      start_interval: 1s
```

| Option | Meaning | Default |
|--------|---------|---------|
| `interval` | Time between checks | 30s |
| `timeout` | How long one check may take before it counts as failed | 30s |
| `retries` | Consecutive failures before the container is `unhealthy` | 3 |
| `start_period` | Startup time during which failures do not count | 0s |
| `start_interval` | Time between checks during the start period | 5s |

With the defaults, a container that starts in two seconds is still reported as `starting` until the first check runs 30 seconds later. `start_interval` fixes that by checking more often while the container starts. In a test with the settings above, the container was reported healthy two seconds after it started. `start_interval` needs Docker Engine 25 or later.

The same check can be written into the image with a `HEALTHCHECK` instruction, covered in [Dockerfile Best Practices](dockerfile-best-practices.md#healthcheck). A check in the Compose file overrides the one in the image.

### What Docker Does With the Result

Less than you might expect. On a single host, Docker **reports** the health state and does not act on it. An unhealthy container keeps running and is not restarted. In a test, a container that turned unhealthy was still running with a restart count of 0, under a restart policy or without one.

The state is still useful in three places:

- **Startup order.** `depends_on` with `condition: service_healthy` holds a service back until its dependency is healthy.
- **Deployments.** `docker compose up -d --wait` returns only when every service is running and healthy, and fails if one does not get there.
- **Orchestrators.** Docker Swarm replaces a task whose container becomes unhealthy. Kubernetes ignores Docker health checks and uses its own probes.

Save this as `compose.yaml` in an empty directory named `healthlab`. The `db` service stands in for a database that needs four seconds before it is ready:

```yaml
services:
  web:
    image: nginx:1.30-alpine
    depends_on:
      db:
        condition: service_healthy

  db:
    image: alpine:3.22
    command: ["sh", "-c", "sleep 4; touch /tmp/ready; sleep 3600"]
    healthcheck:
      test: ["CMD", "test", "-f", "/tmp/ready"]
      interval: 1s
      retries: 10
    stop_grace_period: 1s
```

```terminal
title: Health Checks Gate Startup and Deployment
description: The web service waits for the database's health check, and the same check decides whether the deployment command succeeds.
steps:
  - command: "docker compose up -d --wait"
    output: |
      [+] up 3/3
       ✔ Network healthlab_default Created     0.0s
       ✔ Container healthlab-db-1  Healthy     5.6s
       ✔ Container healthlab-web-1 Healthy     5.5s
    narration: "Compose starts db, waits for its health check to pass, and only then starts web. The --wait flag makes the command itself block until everything is up, so the next line of a deploy script runs against a working stack. This took about six seconds."
  - command: "docker compose ps --format 'table {{.Service}}\\t{{.Status}}'"
    output: |
      SERVICE   STATUS
      db        Up 5 seconds (healthy)
      web       Up Less than a second
    narration: "db shows its health state. web has no health check, so Docker only knows that its process is running."
  - command: "docker compose down"
    output: |
      [+] down 3/3
       ✔ Container healthlab-web-1 Removed     0.3s
       ✔ Container healthlab-db-1  Removed     1.2s
       ✔ Network healthlab_default Removed     0.2s
    narration: "Remove the stack. Now edit compose.yaml: in the db health check, change /tmp/ready to /tmp/never and retries to 3. The check can no longer pass."
  - command: "docker compose up -d --wait; echo \"exit code: $?\""
    output: |
      [+] up 3/3
       ✔ Network healthlab_default Created                              0.0s
       ✘ Container healthlab-db-1  Error dependency db failed to start  3.8s
       ✔ Container healthlab-web-1 Created                              0.1s
      dependency failed to start: container healthlab-db-1 is unhealthy
      exit code: 1
    narration: "After three failed checks db is unhealthy. Compose gives up, names the service, and returns a non-zero exit code. A deploy script stops here instead of reporting success."
  - command: "docker compose ps -a --format 'table {{.Service}}\\t{{.Status}}'"
    output: |
      SERVICE   STATUS
      db        Up 3 seconds (unhealthy)
      web       Created
    narration: "db is unhealthy and still running: Docker reports the state and leaves the container alone. web was created and never started, because its condition was never met."
  - command: "docker compose down"
    output: |
      [+] down 3/3
       ✔ Container healthlab-web-1 Removed     0.3s
       ✔ Container healthlab-db-1  Removed     1.2s
       ✔ Network healthlab_default Removed     0.2s
    narration: "Clean up."
```

### Writing a Good Check

- **Test the application, not the process.** `pgrep nginx` passes while the server returns errors. Request a real endpoint.
- **Keep it cheap.** It runs every interval for the life of the container.
- **Check only this service.** A web health check that queries the database marks every web container unhealthy when the database is down, and an orchestrator then replaces healthy containers for no benefit.
- **Use a tool the image has.** The check runs inside the container. Minimal images often have no `curl`, and a missing tool looks the same as a failing service.
- **Set `timeout` well under `interval`.** The default timeout of 30 seconds lets one hung check hide a problem for a long time.

To see why a check fails, read its recorded output as shown in [Docker Troubleshooting](troubleshooting.md#health-processes-and-resources).

---

## Resource Limits

By default a container may use all of the host's memory and CPU. One leak or one busy loop then becomes everybody's outage. Limits turn a host-wide failure into a failure of one container.

```yaml
services:
  web:
    image: nginx:1.30-alpine
    deploy:
      resources:
        limits:
          cpus: "0.50"
          memory: 256M
          pids: 100
        reservations:
          memory: 128M
```

The `deploy.resources` keys are applied by plain `docker compose up`, with no Swarm involved. The older service-level keys `mem_limit`, `cpus`, and `pids_limit` set the same limits and still work.

| Limit | `docker run` flag | When it is reached |
|-------|-------------------|--------------------|
| Memory | `--memory 256m` | The kernel kills a process in the container (exit code 137, `OOMKilled`) |
| CPU | `--cpus 0.5` | The container is slowed down, never killed |
| Processes | `--pids-limit 100` | New processes and threads fail to start |
| Memory reservation | `--memory-reservation 128m` | A soft limit: when the host is short of memory, the kernel reclaims from this container down toward it. Not a guarantee |

Memory is the limit that matters most, because exceeding it is fatal. A CPU limit only slows the container, and the process limit makes new processes fail to start. Set it from what the service uses under real load plus headroom, not from a guess. `docker stats` shows current use against the limit.

On a host with swap, a container may use as much swap again as its memory limit. To prevent that, set the swap limit to the same value as the memory limit: `--memory-swap` on `docker run`, or `memswap_limit` in a Compose service.

```terminal
title: Applying and Checking Limits
description: A container with memory, CPU and process limits, checked from outside and from inside.
steps:
  - command: "docker run -d --name prod-limits --memory 256m --memory-swap 256m --cpus 0.5 --pids-limit 100 alpine:3.22 sh -c 'while :; do :; done'"
    output: "c41e7a9b2d5f8036a1c4e7b9d2f5a8c0e3b6d9f1a4c7e0b3d6f9a2c5e8b1d4f7"
    narration: "The container runs a busy loop that would use a whole CPU core if allowed. Setting --memory-swap to the same value as --memory stops it from using swap on top of its memory limit."
  - command: "docker stats --no-stream --format 'table {{.Name}}\\t{{.CPUPerc}}\\t{{.MemUsage}}\\t{{.PIDs}}' prod-limits"
    output: |
      NAME          CPU %     MEM USAGE / LIMIT   PIDS
      prod-limits   49.88%    1.41MiB / 256MiB    1
    narration: "The loop is held at about 50% of one core, and memory use is shown against the 256 MiB limit. With no memory limit, the LIMIT column shows the host's total memory."
  - command: "docker inspect prod-limits --format 'memory={{.HostConfig.Memory}} cpus={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}}'"
    output: "memory=268435456 cpus=500000000 pids=100"
    narration: "inspect shows the limits Docker applied: memory in bytes, CPU in billionths of a core. A value of 0 means no limit. This is the quick way to audit containers someone else started."
  - command: "docker exec prod-limits cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max /sys/fs/cgroup/pids.max"
    output: |
      268435456
      50000 100000
      100
    narration: "Inside the container, the cgroup files hold the real limits. cpu.max reads as 50,000 microseconds of CPU time per 100,000 microsecond period, which is half a core. These paths are for cgroup v2, the default on current distributions."
  - command: "docker exec prod-limits sh -c 'nproc; grep MemTotal /proc/meminfo'"
    output: |
      24
      MemTotal:       32535508 kB
    narration: "The traditional places to look still show the whole host: 24 CPUs and 32 GB. A program that sizes its thread pool or cache from these numbers will plan for far more than it is allowed to use."
  - command: "docker update --cpus 1 prod-limits && docker inspect prod-limits --format 'cpus={{.HostConfig.NanoCpus}}'"
    output: |
      prod-limits
      cpus=1000000000
    narration: "docker update changes limits on a running container without restarting it. The change lasts until the container is created again, so put the new value in your Compose file as well."
  - command: "docker rm -f prod-limits"
    output: "prod-limits"
    narration: "Remove the test container."
```

The fifth step is the one that causes real outages. A runtime that reads the host's CPU count or memory size may start too many workers or grow its heap past the limit, and then gets killed for running out of memory even though the application has no leak. Check whether your runtime reads its cgroup limits. Current Java and .NET runtimes do. nginx with `worker_processes auto` and Python's `os.cpu_count()` count the host's CPUs. Where the runtime does not adjust, set worker counts and heap sizes explicitly.

For the security side of limits, including why `--pids-limit` stops fork bombs, see [Docker Security](security.md#limit-resources).

```quiz
question: "A container has --cpus 0.5 and --memory 256m. Under heavy load it tries to use two full cores and 400 MB of memory. What happens?"
type: multiple-choice
options:
  - text: "It is slowed to half a core, and a process in it is killed when memory use reaches 256 MB"
    correct: true
    feedback: "Correct! The two limits behave differently. CPU is throttled, so the container runs slower and keeps going. Memory cannot be throttled, so the kernel kills a process, which shows up as exit code 137 with OOMKilled set."
  - text: "It is killed as soon as it tries to use more than half a core"
    feedback: "Going over a CPU limit never kills a container. The scheduler simply gives it no more CPU time until the next period."
  - text: "It is slowed down on both CPU and memory until load drops"
    feedback: "CPU works that way. Memory does not: once the limit is reached and nothing can be freed, the kernel kills a process."
  - text: "Docker moves it to a host with more capacity"
    feedback: "Docker Engine runs containers on one host and does not move them. Limits are enforced where the container is."
```

---

## Graceful Shutdown

Every deployment, restart, and reboot stops your containers. Whether in-flight requests complete or are cut off depends on what happens in the seconds after Docker asks the container to stop.

`docker stop` sends the container's stop signal to its main process, SIGTERM unless the image says otherwise, waits for the grace period, and then sends SIGKILL. The default grace period is 10 seconds. Three settings control this:

```yaml
services:
  worker:
    image: my-worker:1.4.2
    init: true
    stop_grace_period: 30s
    stop_signal: SIGTERM
```

- **`stop_grace_period`** is how long the process gets to finish. Set it a little longer than your longest normal request or job step. In a test, a process that needed three seconds to drain stopped after four seconds with exit code 0 under a 20 second grace period. It used only the time it needed.
- **`stop_signal`** is for programs that shut down gracefully on a different signal. Official images usually set it for you: the `nginx` image declares `SIGQUIT`, which is nginx's graceful shutdown. Check with `docker image inspect IMAGE --format '{{.Config.StopSignal}}'`.
- **`init: true`** runs a small init process as PID 1 that forwards signals to your program. Without it, a program that has not installed its own SIGTERM handler ignores the signal, waits out the whole grace period, and is killed.

A container that always takes exactly the grace period to stop and exits with code 137 is not shutting down gracefully. [Docker Troubleshooting](troubleshooting.md#exit-code-137-has-three-causes) shows how to confirm it.

The application has work to do as well. On SIGTERM it should stop accepting new work, finish what is in progress, close its connections, and exit. No Docker setting can do that part for it.

---

## Logging

Write logs to stdout and stderr, not to files inside the container. Docker captures both streams and hands them to a **logging driver**. That keeps log handling out of the image, and it means the same image works with whatever log system the host uses.

### Rotation

The default driver, `json-file`, never rotates. A busy container will fill the disk given enough time. Set a rotation policy before anything else:

```yaml
x-logging: &default-logging
  driver: local
  options:
    max-size: "10m"
    max-file: "3"

services:
  web:
    image: nginx:1.30-alpine
    logging: *default-logging
  api:
    image: my-api:2.1.0
    logging: *default-logging
```

The `x-logging` block is a YAML anchor: define the settings once and reuse them in every service. With these values each container keeps at most three files of 10 MB.

To make rotation the default for every new container on the host, set it in `/etc/docker/daemon.json` and restart Docker:

```json
{
  "log-driver": "local",
  "log-opts": {
    "max-size": "10m",
    "max-file": "3"
  }
}
```

Daemon settings apply only to containers created afterwards. Existing containers keep what they were created with.

### Choosing a Driver

| Driver | Where logs go | Notes |
|--------|---------------|-------|
| `json-file` | JSON files on the host | The default. No rotation unless you set `max-size` |
| `local` | Compact files on the host | Rotates by default (20 MB, 5 files) and compresses old files |
| `journald` | The systemd journal | Query with `journalctl CONTAINER_NAME=web` |
| `syslog` | A syslog server | Local or remote |
| `fluentd`, `gelf`, `splunk` | A log collector | Fluentd, Graylog, Splunk |
| `awslogs`, `gcplogs` | A cloud logging service | CloudWatch Logs, Google Cloud Logging |

For a single host, `local` is the simplest safe choice. It differs from `json-file` in two ways that matter. Its files are in an internal format and are not meant to be read by other tools, so a log shipper that tails Docker's JSON files needs `json-file`. And `docker inspect` reports no `LogPath` for it, so the log size check in the [troubleshooting guide](troubleshooting.md#logs-are-not-in-that-summary) does not apply.

`docker logs` works with every driver in this table. For drivers that send logs elsewhere, Docker keeps a small local cache so the command can still show recent lines.

### When the Log Destination Is Down

A remote driver adds a dependency. Two failure modes are worth knowing before they happen.

**The container will not start.** With the `fluentd` driver and no Fluentd listening, `docker run` fails:

```text
failed to initialize logging driver: dial tcp 127.0.0.1:24224: connect: connection refused
```

A log collector outage then stops your deployments, and it stops containers from restarting after a crash. The `fluentd-async` option makes the driver connect in the background instead.

**The application stalls.** By default, log delivery is **blocking**: when the driver cannot keep up, the application's writes to stdout wait. A slow log destination becomes a slow application. The alternative is non-blocking delivery through a buffer:

```yaml
    logging:
      driver: fluentd
      options:
        fluentd-async: "true"
        mode: non-blocking
        max-buffer-size: 4m
```

In non-blocking mode, messages are dropped when the buffer is full. You are choosing between losing log lines and stalling the service, and for most services losing lines is the better failure.

---

## Monitoring

You need to know three things about a production container: whether it is up, how much of its limits it is using, and what happened to it recently. Docker answers all three from the command line, and the same data feeds monitoring systems.

### Current State

```bash
docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}'
```

```text
NAME      CPU %     MEM USAGE / LIMIT   MEM %
web       0.02%     11.3MiB / 256MiB    4.41%
api       3.10%     201MiB / 256MiB     78.52%
```

`MEM %` is use as a share of the container's limit. A service that sits near 100% is the next out-of-memory kill. Without `--no-stream`, the display refreshes until you press Ctrl+C.

### What Happened

Docker records an event for everything that happens to a container. Three event types cover most production questions:

```bash
docker events --since 24h --until 0s \
  --filter event=die --filter event=oom --filter event=health_status \
  --format '{{.Actor.Attributes.name}} {{.Action}} {{index .Actor.Attributes "exitCode"}}'
```

```text
api oom
api die 137
api health_status: healthy
worker die 3
```

Read as a timeline, this says `api` was killed for memory and came back, and `worker` exited with an application error. The daemon keeps only the last 256 events in memory and loses them when it restarts. On a host with health checks, which generate events on every run, that can be a few minutes of history. For history you need a system that collects them.

### Metrics for a Monitoring System

Checking by hand does not scale past a few containers, and nobody is watching at night. A monitoring system collects the numbers and alerts on them. The common pieces are:

- **Daemon metrics.** Docker can expose its own metrics in Prometheus format. Add `"metrics-addr": "127.0.0.1:9323"` to `/etc/docker/daemon.json` and restart Docker. These describe the engine, such as container counts by state and health check failures.
- **Per-container metrics.** [**cAdvisor**](https://github.com/google/cadvisor) runs as a container and exports CPU, memory, network, and disk figures for every container on the host, also in Prometheus format. It needs broad read access to the host to do that, so treat it as a privileged component.
- **An outside check.** Nothing running on the host can report that the host is down. Have something elsewhere request your service's public endpoint.

Whatever you use, alert on these four: a container that is not running, a rising restart count, memory use near the limit, and an unhealthy state that lasts.

---

## Deploying Updates

### Pin What You Run

`image: nginx:latest` means "whatever that tag points at when this host next pulls". Two hosts can run different versions from the same file, and a redeploy can change the version without anyone deciding to. Use a specific version tag, and make it a variable so a deployment is a one-line change:

```yaml
services:
  web:
    image: nginx:${WEB_TAG:-1.30-alpine}
    ports:
      - "127.0.0.1:8080:80"
```

Compose reads `WEB_TAG` from the environment or from a `.env` file beside `compose.yaml`. To see which images a file resolves to without starting anything:

```bash
docker compose config --images
```

A tag can still be moved to a different image by whoever publishes it. A **digest** cannot. It identifies the exact image content:

```bash
docker image inspect nginx:1.30-alpine --format '{{index .RepoDigests 0}}'
```

```text
nginx@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce
```

Use that whole string as the `image:` value when you need a guarantee that every host runs identical bytes. Tagging strategies for your own images are covered in [Dockerfile Best Practices](dockerfile-best-practices.md#tagging-strategy).

### Update and Roll Back

```bash
docker compose pull
docker compose up -d --wait
```

`pull` downloads the new images while the old containers keep running. `up -d` then compares each service with its definition and recreates only the ones that changed. Services whose image and configuration are the same are reported as `Running` and left alone.

To update one service and leave its dependencies untouched:

```bash
docker compose up -d --no-deps web
```

Rolling back is the same operation with the previous tag. That is the main reason to pin versions and keep the last few images on the host: the old version is one command away. A variable given on the command line lasts for that command only, so record the tag you settle on in `.env`, or the next plain `docker compose up -d` deploys the default again.

```bash
WEB_TAG=1.29-alpine docker compose up -d --wait
```

### The Gap

Recreating a container means stopping the old one and starting the new one. In between, nothing is listening. In a test that requested the page ten times a second while `docker compose up -d` replaced an nginx container, 5 of 80 requests failed, a gap of about half a second. A service that takes 20 seconds to start has a gap of 20 seconds.

For many internal services that is acceptable, especially with a client that retries. If it is not, you need two copies running during the update, and a single Compose service with a published port cannot do that. Scaling it fails on the second container:

```text
Bind for 127.0.0.1:8080 failed: port is already allocated
```

Only one container can own a host port. Running several copies means removing the published port from the service and putting a reverse proxy in front that owns the port and spreads requests across them. At that point you are building by hand what an orchestrator provides.

---

## Orchestration Overview

An **orchestrator** runs containers across one or more hosts and keeps them in the state you declared: this many copies, this version, replaced when they fail.

| | Compose on one host | Docker Swarm | Kubernetes |
|---|---------------------|--------------|------------|
| Hosts | One | One or more | One or more |
| Replaces a failed container | With a restart policy | Yes | Yes |
| Replaces an unhealthy container | No | Yes | Yes, with its own probes |
| Survives a host failure | No | Yes, with several nodes | Yes, with several nodes |
| Rolling updates | No | Built in | Built in |
| Configuration | Compose file | Stack file, an older Compose format | Its own manifests |
| Effort to run | Low | Moderate | High, less if managed by a cloud provider |

### Docker Swarm

[**Swarm mode**](https://docs.docker.com/engine/swarm/) is built into Docker Engine. You describe a **service** and how many replicas it should have, and Swarm keeps that many running across the nodes. These commands show the shape of it. They put the host into swarm mode and publish port 8080 on every interface, so try them on a test machine:

```bash
docker swarm init
docker service create --name web --replicas 3 --publish 8080:80 --update-delay 10s nginx:1.29-alpine
docker service update --image nginx:1.30-alpine web
docker service rollback web

# Undo everything
docker service rm web
docker swarm leave --force
```

The `update` replaces one replica at a time and waits between them, so the service keeps answering throughout. A published port is handled by Swarm's routing mesh, which accepts connections on every node and passes them to a healthy replica. That removes the one-port, one-container problem from the previous section.

A stack of services is deployed from a file with `docker stack deploy -c compose.yaml myapp`. The file looks like a Compose file but uses the older version 3 format: `build`, `restart`, and `depends_on` conditions are ignored, and restart behavior and limits go under `deploy`. Images must come from a registry every node can reach. Swarm is a reasonable step up when you already have Compose files and need rolling updates or a few hosts.

### Kubernetes

[**Kubernetes**](https://kubernetes.io/docs/concepts/overview/) is the most widely used orchestrator and the most capable. It adds autoscaling, fine-grained network and access policy, and a very large ecosystem. It also has its own configuration format, concepts, and operational cost. Most teams that use it run a managed service from a cloud provider instead of operating the control plane themselves.

### Staying on One Host

A single host with Compose is a legitimate production setup, and often the right one. It is enough when a short outage during updates or a host reboot is acceptable, the workload fits on one machine, and you have backups and a tested way to rebuild the host. Move to an orchestrator when one of those stops being true, not before.

On a single host, one daemon setting helps: **live restore** keeps containers running while the Docker daemon itself is stopped or upgraded.

```json
{
  "live-restore": true
}
```

Without it, restarting the daemon stops every container. Live restore is meant for short interruptions: Docker supports it across patch-release upgrades, not major ones, and during a long outage a container that logs heavily can block once its log buffer fills. It applies to standalone containers and cannot be used together with Swarm mode.

```quiz
question: "A team runs one web service with Compose on a single host. Updates cause about 15 seconds of failed requests while the new container starts, and that is no longer acceptable. What is the underlying constraint?"
type: multiple-choice
options:
  - text: "Only one container can hold the published host port, so the old and new versions cannot both serve traffic during the update"
    correct: true
    feedback: "Correct! Compose replaces a container by stopping the old one and starting the new one. Overlapping them needs something in front that owns the port and routes to both, which is a reverse proxy you manage yourself or an orchestrator's routing."
  - text: "The restart policy is set to unless-stopped and should be always"
    feedback: "Restart policies decide what happens after a container exits by itself. They have no effect on how an update replaces a container."
  - text: "The health check interval is too long"
    feedback: "A shorter start interval makes Docker notice sooner that the new container is ready. It does not serve requests while the application is still starting."
  - text: "The memory limit slows the new container's startup"
    feedback: "Memory limits do not slow a process down. And a faster start would shorten the gap without removing it."
```

---

## Putting It Together

One service with every setting from this guide applied:

```code-walkthrough
title: A Production Compose Service
description: Each block answers one of the questions from the start of this guide.
language: yaml
code: |
  x-logging: &default-logging
    driver: local
    options:
      max-size: "10m"
      max-file: "3"

  services:
    web:
      image: nginx:${WEB_TAG:-1.30-alpine}
      init: true
      restart: unless-stopped
      ports:
        - "127.0.0.1:8080:80"
      healthcheck:
        test: ["CMD-SHELL", "wget -q -O /dev/null http://localhost/ || exit 1"]
        interval: 30s
        timeout: 3s
        retries: 3
        start_period: 20s
        start_interval: 1s
      stop_grace_period: 20s
      logging: *default-logging
      deploy:
        resources:
          limits:
            cpus: "0.50"
            memory: 256M
            pids: 100
annotations:
  - line: 1
    text: "A YAML anchor holding the logging settings. Every service that references it gets the same rotation policy, and you change it in one place."
  - line: 2
    text: "The local driver rotates and compresses by default. The explicit limits keep each container to about 30 MB of logs."
  - line: 9
    text: "A pinned version, read from WEB_TAG with a default. Deploying or rolling back is a change to one variable."
  - line: 10
    text: "A small init process becomes PID 1 and forwards signals, so docker stop reaches the application."
  - line: 11
    text: "Restart after a crash and after a reboot, but respect a deliberate docker stop."
  - line: 13
    text: "Published on loopback only. A reverse proxy on the host terminates TLS and forwards here, and the container is never exposed directly."
  - line: 14
    text: "The health check requests the page the service exists to serve, using a tool the image contains."
  - line: 17
    text: "A short timeout. A check that hangs counts as a failure after three seconds instead of thirty."
  - line: 20
    text: "During the first 20 seconds, checks run every second and failures do not count, so the container is reported healthy as soon as it is ready."
  - line: 21
    text: "Time to finish in-flight requests before SIGKILL. The nginx image already declares SIGQUIT as its stop signal, which is its graceful shutdown."
  - line: 22
    text: "The alias applies the logging settings defined at the top."
  - line: 25
    text: "Hard limits. CPU is throttled at half a core, memory use beyond 256 MB gets a process killed, and at most 100 processes or threads can exist."
```

### Production Checklist

**Images**

- Every image uses a specific version tag or a digest, never `latest`
- The previous version's image is still on the host for rollback

**Availability**

- Every long-running service has `restart: unless-stopped`, and jobs use `on-failure`
- The Docker service is enabled at boot
- Every service has a health check that tests the application
- `depends_on` uses `condition: service_healthy` where order matters
- Deploy scripts use `docker compose up -d --wait` and stop on failure

**Resources**

- Every service has a memory limit based on measured use
- CPU and process limits are set where one service could starve others
- The application's worker counts and heap sizes fit inside its limits

**Shutdown**

- The application handles SIGTERM, or the service has `init: true`
- `stop_grace_period` is longer than the longest normal request or job step

**Logs and monitoring**

- Applications log to stdout and stderr
- Log rotation is configured for every container
- Something alerts when a container is down, restarting, unhealthy, or near its memory limit
- An outside check requests the public endpoint

**Data and recovery**

- Persistent data is in named volumes and backed up, with a restore that has been tested
- The Compose files and configuration are in version control
- You have rebuilt the host from scratch at least once

Hardening against attack is a separate list: see the [Security Checklist](security.md#security-checklist).

```command-builder
base: "docker run -d"
description: "Build a docker run command with production settings"
options:
  - flag: "--name"
    type: text
    label: "Container name"
    explanation: "A fixed name makes logs, events and monitoring readable."
    placeholder: "web"
  - flag: "--restart"
    type: select
    label: "Restart policy"
    explanation: "What Docker does when the main process exits, and after a reboot."
    choices:
      - ["unless-stopped", "unless-stopped (services)"]
      - ["on-failure:3", "on-failure:3 (jobs)"]
      - ["always", "always"]
      - ["", "None"]
  - flag: "--memory"
    type: text
    label: "Memory limit"
    explanation: "Hard limit. A process in the container is killed if it is exceeded."
    placeholder: "256m"
  - flag: "--cpus"
    type: text
    label: "CPU limit"
    explanation: "Number of cores the container may use. Fractions are allowed."
    placeholder: "0.5"
  - flag: "--pids-limit"
    type: text
    label: "Process limit"
    explanation: "Maximum number of processes and threads."
    placeholder: "100"
  - flag: ""
    type: select
    label: "Init process"
    explanation: "Runs a small init as PID 1 so stop signals reach the application."
    choices:
      - ["--init", "Yes"]
      - ["", "No"]
  - flag: "--stop-timeout"
    type: text
    label: "Stop grace period (seconds)"
    explanation: "How long docker stop waits before sending SIGKILL. The default is 10."
    placeholder: "30"
  - flag: ""
    type: select
    label: "Logging"
    explanation: "The default json-file driver never rotates. Pick a rotation policy."
    choices:
      - ["--log-driver local --log-opt max-size=10m --log-opt max-file=3", "local, 3 x 10 MB"]
      - ["--log-driver json-file --log-opt max-size=10m --log-opt max-file=3", "json-file, 3 x 10 MB"]
      - ["--log-driver journald", "journald"]
      - ["", "Daemon default"]
  - flag: ""
    type: text
    label: "Image (required)"
    explanation: "Use a specific version tag or a digest."
    placeholder: "nginx:1.30-alpine"
```

---

## Practice

````exercise
title: Make a Compose Service Production-Ready
difficulty: advanced
scenario: |
  This Compose file runs, and it has none of the settings a production service needs:

  ```yaml
  services:
    web:
      image: nginx:latest
      ports:
        - "8080:80"
  ```

  Rewrite it so that the service:

  1. Runs a pinned image version
  2. Comes back after a crash and after a reboot, but stays down if you stop it
  3. Reports whether nginx is answering, and is reported healthy within a few seconds of starting
  4. Cannot use more than 128 MB of memory, a quarter of a CPU core, or 100 processes
  5. Keeps at most 15 MB of logs
  6. Gets 15 seconds to finish requests when stopped
  7. Is reachable only from the host itself

  Then start it with a command that fails if the service does not become healthy, and confirm the memory limit and the logging settings were applied.
hints:
  - "Seven requirements map to seven settings: image, restart, healthcheck, deploy.resources.limits, logging, stop_grace_period, and the host address in ports."
  - "The nginx alpine image has no curl. BusyBox wget is there: wget -q -O /dev/null http://localhost/ returns non-zero when the request fails."
  - "For a fast first health result, set start_period and start_interval. Without them the first check runs a full interval after start."
  - "15 MB of logs is max-size multiplied by max-file. The limits you applied are visible in docker inspect under HostConfig."
solution: |
  ```yaml
  services:
    web:
      image: nginx:1.30-alpine
      restart: unless-stopped
      ports:
        - "127.0.0.1:8080:80"
      healthcheck:
        test: ["CMD-SHELL", "wget -q -O /dev/null http://localhost/ || exit 1"]
        interval: 30s
        timeout: 3s
        retries: 3
        start_period: 15s
        start_interval: 1s
      stop_grace_period: 15s
      logging:
        driver: local
        options:
          max-size: "5m"
          max-file: "3"
      deploy:
        resources:
          limits:
            cpus: "0.25"
            memory: 128M
            pids: 100
  ```

  Start it and wait for the health check:

  ```bash
  docker compose up -d --wait
  docker compose ps --format 'table {{.Service}}\t{{.Status}}'
  ```

  `up --wait` returns once the service is healthy and exits non-zero if it never is. The status shows `(healthy)`.

  Confirm what was applied:

  ```bash
  docker inspect "$(docker compose ps -q web)" --format 'memory={{.HostConfig.Memory}} cpus={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}} restart={{.HostConfig.RestartPolicy.Name}}'
  docker inspect "$(docker compose ps -q web)" --format '{{json .HostConfig.LogConfig}}'
  ```

  The first prints `memory=134217728 cpus=250000000 pids=100 restart=unless-stopped`. The second prints the `local` driver with `max-size` 5m and `max-file` 3.

  Notes on the choices:

  - `unless-stopped` and not `always`, because requirement 2 says a manual stop must hold after a reboot
  - `127.0.0.1:8080:80` binds the published port to loopback. Without the address, Docker publishes on every interface
  - The process limit has to leave room for nginx's workers. The image starts one per host CPU, so 100 is too low on a machine with close to 100 cores
  - The image's stop signal is already SIGQUIT, nginx's graceful shutdown, so only the grace period needs setting

  Clean up:

  ```bash
  docker compose down
  ```
````

---

## Further Reading

- [Start containers automatically](https://docs.docker.com/engine/containers/start-containers-automatically/) - restart policies in detail
- [Resource constraints](https://docs.docker.com/engine/containers/resource_constraints/) - every memory and CPU option
- [Configure logging drivers](https://docs.docker.com/engine/logging/configure/) - drivers, delivery modes, and daemon defaults
- [Collect Docker metrics with Prometheus](https://docs.docker.com/engine/daemon/prometheus/) - the daemon metrics endpoint
- [Use Compose in production](https://docs.docker.com/compose/how-tos/production/) - Docker's own guidance for Compose deployments
- [Swarm mode overview](https://docs.docker.com/engine/swarm/) - services, replicas, and rolling updates
- [Live restore](https://docs.docker.com/engine/daemon/live-restore/) - keeping containers running during daemon downtime

---

**Previous:** [Docker Troubleshooting](troubleshooting.md) | [Back to Index](README.md)
