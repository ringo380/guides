---
description: "Docker networking in practice: bridge, host, and overlay drivers, container DNS, port publishing, multi-network isolation, and troubleshooting."
difficulty: intermediate
time_estimate: "40 min"
prerequisites:
  - fundamentals
  - compose
learning_outcomes:
  - "Choose between bridge, host, none, and overlay networks for a given workload"
  - "Explain how containers resolve each other by name and why the default bridge does not"
  - "Publish ports deliberately, including binding to localhost and accounting for host firewalls"
  - "Isolate services with multiple networks and diagnose connectivity failures methodically"
tags:
  - docker
  - containers
  - networking
  - devops
---
# Docker Networking

[**Docker networking**](https://docs.docker.com/engine/network/) decides which containers can talk to each other, which can reach the outside world, and which ports the outside world can reach. Most connectivity problems come down to three questions: which network is the container on, what name or address is the client using, and which interface is the server listening on. This guide gives you the model to answer all three.

---

## How Container Networking Works

Every container gets its own **network namespace**: a private set of interfaces, routes, and firewall rules. From inside the container, it looks like a separate machine with its own `eth0` and its own `localhost`.

On a bridge network, Docker connects that namespace to the host with a **veth pair** - a virtual cable with one end inside the container and the other plugged into a virtual switch (the bridge) on the host. Containers on the same bridge exchange traffic directly. Traffic leaving for the internet is NATed behind the host's address, and traffic coming in only reaches a container if you published a port for it (on Docker Engine 28.0.0 and later - see the version note under Port Publishing).

```mermaid
flowchart LR
    client["External client"]
    subgraph host["Docker host"]
        hostif["Host interface"]
        subgraph appnet["Bridge network app-net"]
            api["api - 172.18.0.3"]
            db["db - 172.18.0.2"]
        end
    end
    client -->|"host port 8080"| hostif
    hostif -->|"forwarded to api port 80"| api
    api -->|"db port 5432"| db
```

Two consequences follow from this model, and they explain a large share of real-world confusion:

- **`localhost` inside a container is the container itself.** It is not the host and not another container.
- **Published ports are for traffic entering from outside the network.** Containers on the same network reach each other on the container's own port, with nothing published.

---

## Network Drivers

A **driver** determines how a network behaves. You pick one with `docker network create -d <driver>` or, for `host` and `none`, with `docker run --network`.

| Driver | What it does | Typical use |
|--------|--------------|-------------|
| `bridge` | Private network on a single host with NAT to the outside | The default for almost everything on one machine |
| `host` | Container shares the host's network stack, no isolation | Performance-sensitive services, tools that need to see host interfaces |
| `none` | Loopback only, no external connectivity | Batch jobs that should never touch the network |
| `overlay` | One network spanning multiple Docker hosts | Swarm services across a cluster |
| `macvlan` / `ipvlan` | Containers appear as devices on your physical network | Legacy apps that need an address on the LAN |

`macvlan` and `ipvlan` only work on Linux hosts and are not available on Docker Desktop. Many cloud providers also block the extra MAC addresses that `macvlan` creates.

To see what exists on a host:

```bash
docker network ls
```

A fresh install has three networks: `bridge` (the default bridge), `host`, and `none`.

---

## Bridge Networks

There are two kinds of bridge network, and the difference matters more than any other detail in this guide.

The **default bridge** is the network named `bridge` that every container joins when you do not pass `--network`. A **user-defined bridge** is one you create yourself:

```bash
# Create a user-defined bridge network
docker network create app-net

# Start containers on it
docker run -d --name db --network app-net -e POSTGRES_PASSWORD=secret postgres:16
docker run -d --name api --network app-net my-api-image
```

| Behavior | Default `bridge` | User-defined bridge |
|----------|------------------|---------------------|
| Name resolution between containers | No (IP addresses only) | Yes, by container name and alias |
| Who is on it | Every container started without `--network` | Only containers you attach |
| Connect or disconnect a running container | No, the container must be recreated | Yes, with `docker network connect` |
| Per-network settings (subnet, MTU, options) | Daemon-wide, needs a Docker restart | Set at `docker network create` |

Because unrelated containers all land on the default bridge together, it offers no meaningful isolation between projects. Create a network per application and attach only the containers that belong to it. Compose does exactly this for you: each project gets its own user-defined bridge named `<project>_default`.

!!! tip "Pick your own subnet when you need to"
    Docker assigns each new bridge a subnet from its private address pools, usually starting at `172.17.0.0/16`. If that range collides with your office network or VPN, containers lose access to those hosts. Set it explicitly with `docker network create --subnet 10.10.0.0/24 app-net`.

---

## Container DNS

On a user-defined network, Docker runs an **embedded DNS server** for each container at `127.0.0.11`. It answers lookups for container names and aliases on the same network and forwards everything else to the DNS servers configured on the host.

A container is reachable by:

- its **container name** (`--name db`)
- any **network alias** you assign (`--network-alias database`)
- in Compose, its **service name**

Aliases are scoped to a network, so the same container can be `db` on one network and `primary` on another. If several containers share an alias on one network, lookups return all of their addresses, which gives you basic round-robin across replicas.

```bash
# Replace the earlier db container with one that has an alias
docker rm -f db

# Reachable as both "db" and "database" on app-net
docker run -d --name db --network app-net --network-alias database \
  -e POSTGRES_PASSWORD=secret postgres:16
```

The default bridge works differently. Containers there get a copy of the host's `/etc/resolv.conf` and no embedded DNS, so names of other containers do not resolve at all. The legacy `--link` flag used to work around this and is not worth learning for new setups.

```terminal
scenario: "Compare name resolution on a user-defined network and the default bridge"
steps:
  - command: "docker network create dns-demo"
    output: "7c1e0a9f4b2d8e6a5c3f1b0d9e8a7c6b5d4f3e2a1b0c9d8e7f6a5b4c3d2e1f0a"
    narration: "Docker prints the ID of the new network. With no driver specified, you get a bridge network."
  - command: "docker run -d --name dns-db --network dns-demo -e POSTGRES_PASSWORD=secret postgres:16"
    output: "3f9b2c7d1e8a4f6b0c5d9e2a7b1c8d3f6e0a4b9c2d7e1f8a3b6c0d5e9f2a7b1c"
    narration: "The database starts on dns-demo. No port is published, so nothing outside this network can reach it."
  - command: "docker run --rm --network dns-demo alpine ping -c 1 dns-db"
    output: "PING dns-db (172.18.0.2): 56 data bytes\n64 bytes from 172.18.0.2: seq=0 ttl=64 time=0.112 ms\n\n--- dns-db ping statistics ---\n1 packets transmitted, 1 packets received, 0% packet loss\nround-trip min/avg/max = 0.112/0.112/0.112 ms"
    narration: "A second container on the same network resolves the name 'dns-db' to the database container's address. The exact address and timing will differ on your machine."
  - command: "docker run --rm --network dns-demo alpine grep nameserver /etc/resolv.conf"
    output: "nameserver 127.0.0.11"
    narration: "This is the embedded DNS server. Every container on a user-defined network is pointed at it."
  - command: "docker run --rm alpine ping -c 1 dns-db"
    output: "ping: bad address 'dns-db'"
    narration: "Without --network the container joins the default bridge. The name does not resolve, because the default bridge has no embedded DNS and this container is not on dns-demo anyway."
  - command: "docker run --rm alpine grep nameserver /etc/resolv.conf"
    output: "nameserver 192.168.1.1"
    narration: "On the default bridge the container inherits the host's resolver settings instead. You will see whatever DNS server your own host uses."
  - command: "docker network inspect dns-demo --format '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{\"\\n\"}}{{end}}'"
    output: "dns-db 172.18.0.2/16"
    narration: "docker network inspect lists what is attached to a network. The --format flag trims the full JSON down to names and addresses."
```

---

## Port Publishing

Containers on a bridge network are unreachable from outside that network until you **publish** a port. Publishing maps a port on the host to a port in the container.

```bash
# HOST_PORT:CONTAINER_PORT
docker run -d --name web -p 8080:80 nginx:alpine
```

| Flag | Result |
|------|--------|
| `-p 8080:80` | Host port 8080 on all interfaces to container port 80 |
| `-p 127.0.0.1:8080:80` | Host port 8080 on loopback only |
| `-p 8080:80/udp` | UDP instead of the default TCP |
| `-p 80` | Container port 80 on a random free host port |
| `-P` | Every port the image `EXPOSE`s, each on a random free host port |

Check what a running container has published with `docker port`:

```bash
docker port web
# 80/tcp -> 0.0.0.0:8080
# 80/tcp -> [::]:8080
```

`EXPOSE` in a Dockerfile does not publish anything. It is documentation for whoever runs the image, plus the list that `-P` reads. A port can be published without being exposed and exposed without being published.

### Published Means Public

With no address in the flag, Docker binds the port on every host interface, IPv4 and IPv6. On a server with a public address, `-p 5432:5432` puts your database on the internet.

!!! warning "Docker's rules run ahead of ufw"
    On Linux, Docker programs its own packet-filtering rules for published ports, and that traffic is forwarded before the rules your host firewall front end manages. A port blocked in `ufw` is still reachable if a container publishes it. Bind to `127.0.0.1` for anything that should stay local, and put custom filtering in the `DOCKER-USER` chain, which Docker leaves for you. That chain exists with the iptables backend, which is the default; Docker Engine 29 added an opt-in nftables backend that has no `DOCKER-USER` chain, so check the packet-filtering docs in Further Reading if you have switched.

For services that only a reverse proxy or an SSH tunnel on the same host needs to reach, bind to loopback:

```bash
docker run -d --name db -p 127.0.0.1:5432:5432 \
  -e POSTGRES_PASSWORD=secret postgres:16
```

One version note: on Docker Engine releases older than 28.0.0, a port published to `127.0.0.1` could still be reached by other machines on the same local network segment, and a machine with a route to the bridge subnet could reach a container's unpublished ports directly by its container IP. Since 28.0.0 Docker drops that direct-routed traffic by default. If you rely on loopback binding on a shared network, check `docker version` and upgrade.

The better default is to publish as little as possible. A database that only your application container talks to needs no `-p` flag at all - put both on the same user-defined network and connect to `db:5432`.

---

## Host and None Networks

With `--network host`, the container skips network isolation and uses the host's network stack directly. A server listening on port 80 in the container is listening on port 80 of the host.

```bash
docker run -d --name web --network host nginx:alpine
```

There is no NAT and no port mapping, so `-p` flags have no effect in this mode and Docker discards them with a warning. You also lose the per-container port space: two host-network containers cannot both listen on port 80.

Host networking is native on Docker Engine for Linux. On Docker Desktop it requires version 4.34 or later and has to be turned on under **Settings > Resources > Network**. Even then, containers still run inside Docker Desktop's virtual machine. The feature forwards TCP and UDP ports between the container and your Mac or Windows machine, but the container does not see the machine's real network interfaces, and tools that need them will not work as they do on Linux.

`--network none` goes the other way and gives the container a loopback interface and nothing else:

```bash
docker run --rm --network none alpine ip addr
```

Use it for jobs that process local files and have no reason to send or receive anything.

---

## Reaching the Host from a Container

A service running on the host itself - a database you installed with a package manager, a dev server on your laptop - is not at `localhost` from a container's point of view.

Docker Desktop provides the name `host.docker.internal`, which resolves to the host from any container. Docker Engine on Linux does not define it automatically. Add it yourself with the special `host-gateway` value (Docker Engine 20.10 or later):

```bash
docker run --rm --add-host=host.docker.internal:host-gateway \
  alpine ping -c 1 host.docker.internal
```

In Compose, the equivalent is:

```yaml
services:
  app:
    image: my-api-image
    extra_hosts:
      - "host.docker.internal:host-gateway"
```

The host service must also accept the connection. Something bound only to `127.0.0.1` on the host will refuse traffic arriving from the Docker bridge, so it needs to listen on the bridge gateway address or on all interfaces. On Linux, a host firewall that denies incoming traffic (such as `ufw` with its default policy) also blocks these connections until you allow traffic from the Docker bridge subnet.

---

## Connecting Containers Across Networks

A container can belong to several networks at once. That lets you build tiers: a proxy that can reach the application, an application that can reach the database, and no path from the proxy to the database.

```bash
docker network create frontend
docker network create backend

docker run -d --name db --network backend -e POSTGRES_PASSWORD=secret postgres:16
docker run -d --name web --network backend my-api-image
docker run -d --name nginx --network frontend -p 80:80 nginx:alpine

# Attach the running web container to a second network
docker network connect frontend web
```

`web` now has an interface on each network. `nginx` can reach `web`, `web` can reach `db`, and `nginx` cannot resolve or route to `db`. Detach with `docker network disconnect frontend web`.

Docker Engine 25.0 and later also accept `--network` more than once on `docker run`. `docker network connect` works on every version, and on containers that are already running.

### Internal Networks

Adding `--internal` creates a network with no route to the outside. Containers on it can talk to each other but not to other networks or the internet, which is a good fit for databases and queues. The Docker host itself can still reach them by IP address. To make the `backend` network above internal, create it with the flag from the start:

```bash
docker network create --internal backend
```

A container attached only to an internal network has no default route, so it cannot download packages or call external APIs. Do not count on reaching it through a published port either - give it a second, non-internal network if something outside has to connect.

### The Same Layout in Compose

Compose expresses this with a top-level `networks:` section. The example extends the two-network layout from the [Compose guide](compose.md) with an alias and an internal backend.

```code-walkthrough
title: "Tiered Networks in compose.yml"
description: "A proxy, an application, and a database split across a public-facing network and an internal one."
code: |
  services:
    nginx:
      image: nginx:alpine
      ports:
        - "80:80"
      networks:
        - frontend

    web:
      build: .
      networks:
        frontend: {}
        backend:
          aliases:
            - api

    db:
      image: postgres:16
      environment:
        POSTGRES_PASSWORD: secret
      networks:
        - backend

  networks:
    frontend:
    backend:
      internal: true
annotations:
  - line: 4
    text: "The only published port in the stack. nginx is the single entry point from outside; everything else is reached through it."
  - line: 6
    text: "nginx joins frontend only. It can resolve and reach 'web', but 'db' is on a network nginx is not part of, so the name does not even resolve."
  - line: 11
    text: "The mapping form of 'networks' lets you set per-network options. web joins both networks and is the only service that bridges the two tiers."
  - line: 14
    text: "An alias is an extra DNS name on one network. Containers on backend can reach this service as 'web' or 'api'; containers on frontend only know it as 'web'."
  - line: 21
    text: "db joins backend only and publishes no ports. It is reachable at db:5432 from web and from nowhere else."
  - line: 24
    text: "Top-level 'networks' declares the networks Compose creates. The real names are prefixed with the project name, for example myproject_frontend."
  - line: 27
    text: "'internal: true' removes the route to the outside world. Containers that are only on backend cannot make outbound connections, which limits what a compromised database container can do."
```

---

## Overlay Networks

Bridge networks stop at the edge of one host. An **overlay network** spans several Docker hosts by tunneling container traffic between them with VXLAN, so a container on one machine can reach a container on another by name.

Overlay networks require [**Swarm mode**](https://docs.docker.com/engine/swarm/), even if you only use it for the networking:

```bash
# On the first host
docker swarm init

# Create an overlay network that standalone containers may also join
docker network create -d overlay --attachable app-overlay
```

Without `--attachable`, only Swarm services can use the network. With it, a plain `docker run --network app-overlay` works on any node in the swarm.

The hosts need to reach each other on these ports:

| Port | Protocol | Purpose |
|------|----------|---------|
| 2377 | TCP | Swarm cluster management |
| 7946 | TCP and UDP | Node-to-node discovery |
| 4789 | UDP | VXLAN data traffic |

Overlay traffic between hosts is not encrypted by default. Add `--opt encrypted` at creation time to turn on IPsec encryption for the data path, at some cost in throughput. If your whole stack runs on one host, you do not need an overlay network - a user-defined bridge is simpler and faster.

---

## Troubleshooting

Work from the outside in. Each step either finds the problem or rules out a layer.

**1. Confirm the container is running and on the network you expect.**

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}\t{{.Networks}}'
```

**2. Check name resolution from the client container.**

```bash
docker exec api getent hosts db
```

`getent` ships in most Debian, Ubuntu, and Alpine based images. On minimal or distroless images with no shell tools, use the debugging container in step 4.

**3. Check the port from the client's side.** Use the container port, not the published host port. If the client image has `nc` (Alpine and BusyBox images do), a zero-I/O connect test answers the question quickly:

```bash
docker exec api nc -zv db 5432
```

If the image has no `nc`, run the same command from the debugging container in step 4.

**4. Look inside the target's network namespace.** Many production images contain no network tools, and installing them into a running container is a bad habit. Start a throwaway container that shares the target's network namespace instead. [**netshoot**](https://github.com/nicolaka/netshoot) is an image packed with `ss`, `dig`, `curl`, `tcpdump`, and similar tools:

```bash
docker run --rm -it --network container:api nicolaka/netshoot
```

`--network container:<name>` puts the new container in the same namespace as `api`: same interfaces, same `localhost`, same listening sockets.

| Symptom | Likely cause | What to check |
|---------|--------------|---------------|
| `bad address` or `could not resolve host` | Containers are on different networks, or on the default bridge | `docker network inspect <network>` on both sides |
| `connection refused` between containers | Server is listening on `127.0.0.1` in its own container, or the client is using the wrong port | `ss -ltn` in the server's namespace |
| Works by container name but not through the published port | Server bound to loopback, or wrong container port in `-p` | `docker port <container>` |
| `port is already allocated` on start | Another container holds the host port | `docker ps` |
| `address already in use` on start | A process on the host holds the port | `ss -ltnp` on the host |
| Reachable from the host but not from other machines | Published to `127.0.0.1`, or blocked upstream of the host | `docker port <container>` |
| No outbound internet from a container | Network is `--internal`, or its subnet overlaps a VPN or LAN range | `docker network inspect <network>` |

The second row deserves a closer look, because it catches almost everyone once. Many frameworks listen on `127.0.0.1` by default in development mode. Inside a container that address is private to the container, so neither other containers nor published ports can reach it.

```terminal
scenario: "Diagnose a published port that does not answer"
steps:
  - command: "docker run -d --name api -p 8000:8000 my-api-image"
    output: "9d4e7a1c5b8f2e6a0d3c7b1f4e8a2d5c9b6f0e3a7d1c4b8e2f5a9d6c0b3e7f1a"
    narration: "The API container starts and port 8000 is published on the host."
  - command: "curl http://localhost:8000/health"
    output: "curl: (56) Recv failure: Connection reset by peer"
    narration: "The host port accepts the connection and then drops it. Depending on your setup you may see 'Empty reply from server' instead. Either way, something is listening on the host side but nothing answers behind it."
  - command: "docker port api"
    output: "8000/tcp -> 0.0.0.0:8000\n8000/tcp -> [::]:8000"
    narration: "The mapping is correct, so the problem is not the -p flag. Next, look at what the process inside the container is listening on."
  - command: "docker run --rm --network container:api nicolaka/netshoot ss -ltn"
    output: "State   Recv-Q  Send-Q  Local Address:Port  Peer Address:Port  Process\nLISTEN  0       2048        127.0.0.1:8000       0.0.0.0:*"
    narration: "netshoot joins the api container's network namespace and lists its listening sockets. The server is bound to 127.0.0.1, which only accepts connections from inside the container itself."
  - command: "docker rm -f api"
    output: "api"
    narration: "Remove the misconfigured container so the name and host port are free."
  - command: "docker run -d --name api -p 8000:8000 my-api-image uvicorn app.main:app --host 0.0.0.0 --port 8000"
    output: "1b6f3e9a2d7c4f8b0e5a1d6c9f3b7e2a4d8c0f5b9e1a6d3c7f2b8e4a0d5c9f1b"
    narration: "Start it again with the server told to listen on all interfaces. The flag shown is for uvicorn; other servers have an equivalent bind or host setting."
  - command: "curl http://localhost:8000/health"
    output: "{\"status\":\"ok\"}"
    narration: "The request now reaches the application. Binding to 0.0.0.0 inside a container is the normal setting - on Docker Engine 28.0.0 and later, what is reachable from outside is still controlled by which ports you publish."
```

For a starting point on new networks, this builder covers the options you will reach for most often:

```command-builder
description: Build a docker network create command
base: "docker network create"
options:
  - flag: ""
    type: select
    label: "Driver"
    explanation: "bridge is the default and stays on one host. overlay spans hosts and requires Swarm mode."
    choices:
      - ["", "bridge (default)"]
      - ["-d overlay", "overlay"]
      - ["-d overlay --attachable", "overlay, attachable by standalone containers"]
  - flag: ""
    type: select
    label: "Outside access"
    explanation: "An internal network has no route to the outside world"
    choices:
      - ["", "Normal (outbound allowed)"]
      - ["--internal", "Internal only"]
  - flag: "--subnet"
    type: text
    label: "Subnet (optional)"
    placeholder: "10.10.0.0/24"
    explanation: "Set the address range yourself to avoid clashing with a VPN or LAN"
  - flag: ""
    type: text
    label: "Network name"
    placeholder: "app-net"
    explanation: "The name you pass to --network when starting containers"
```

---

## Interactive Quizzes

```quiz
question: "Two containers, api and db, were both started with plain docker run and no --network flag. Why does api fail to connect to the hostname db?"
type: multiple-choice
options:
  - text: "Containers on the default bridge network cannot exchange traffic at all"
    feedback: "They can reach each other by IP address. What is missing is name resolution."
  - text: "The default bridge network has no embedded DNS, so container names do not resolve"
    correct: true
    feedback: "Correct! Only user-defined networks get Docker's embedded DNS server at 127.0.0.11. Create a network with docker network create and attach both containers to it."
  - text: "The db container needs a published port before other containers can reach it"
    feedback: "Published ports are for traffic from outside the network. Containers on the same network connect directly to the container port."
  - text: "Container names only resolve when the containers are started by Compose"
    feedback: "Compose works because it creates a user-defined network for the project. You get the same behavior from docker run with --network."
```

```quiz
question: "A Linux server has ufw set to deny incoming traffic on port 5432. You run a PostgreSQL container with -p 5432:5432. Can another machine connect to the database?"
type: multiple-choice
options:
  - text: "No, ufw blocks the connection before it reaches Docker"
    feedback: "Docker programs its own forwarding rules for published ports, and that traffic does not pass through the rules ufw manages."
  - text: "Yes, published ports are handled by Docker's own rules and are not filtered by ufw"
    correct: true
    feedback: "Correct! With no address in the -p flag the port is bound on all interfaces and Docker's rules let the traffic through. Publish to 127.0.0.1:5432:5432 or drop the -p flag and use a shared network."
  - text: "Only if the image's Dockerfile contains EXPOSE 5432"
    feedback: "EXPOSE is documentation and feeds the -P flag. It has no effect on whether an explicitly published port is reachable."
  - text: "Only if the container uses --network host"
    feedback: "Host networking does not use port publishing at all. The -p flag on a bridge network is what opens the port here."
```

```quiz
question: "api and db share a user-defined network. The db container was started with -p 5433:5432. Which address should api use to connect?"
type: multiple-choice
options:
  - text: "localhost:5433"
    feedback: "Inside the api container, localhost is the api container itself. Nothing is listening there."
  - text: "db:5433"
    feedback: "5433 is the port on the host. Between containers on the same network you use the container's own port."
  - text: "db:5432"
    correct: true
    feedback: "Correct! Container-to-container traffic goes straight to the container port over the shared network. The published host port only matters to clients outside that network."
  - text: "host.docker.internal:5432"
    feedback: "That name points at the host, and the host is publishing the database on 5433, not 5432. Going through the host is also unnecessary when both containers share a network."
```

---

```exercise
title: "Put a Database Behind an Internal Network"
difficulty: intermediate
scenario: |
  You are deploying a small stack by hand with the Docker CLI. The web server must be reachable from the host only, and the database must be reachable only from containers on its own internal network - with no port published on the host, and not from containers on the web server's public-facing network.

  1. Create a network named `edge` and an internal network named `data`
  2. Run `postgres:16` as a container named `db` on `data` only, with no published ports
  3. Run `nginx:alpine` as a container named `web` on `edge`, published on host port 8080 and bound to loopback only
  4. Attach the running `web` container to `data` as well
  5. Show that a throwaway `alpine` container on `edge` cannot resolve `db`
  6. Show that a throwaway `alpine` container on `data` can resolve `db` but cannot reach an outside address such as `1.1.1.1`
hints:
  - "docker network create takes --internal to remove the route to the outside"
  - "To bind a published port to loopback, put the address first: -p 127.0.0.1:HOST_PORT:CONTAINER_PORT"
  - "docker network connect <network> <container> attaches a container that is already running"
  - "docker run --rm --network <network> alpine ping -c 1 <target> is a quick way to test both name resolution and reachability"
solution: |
  # 1. Two networks, one of them internal
  docker network create edge
  docker network create --internal data

  # 2. Database on the internal network only
  docker run -d --name db --network data \
    -e POSTGRES_PASSWORD=secret postgres:16

  # 3. Web server on edge, published to loopback only
  docker run -d --name web --network edge \
    -p 127.0.0.1:8080:80 nginx:alpine

  # 4. Give web a second interface on the data network
  docker network connect data web

  # 5. From edge, the name db does not resolve
  docker run --rm --network edge alpine ping -c 1 db
  # ping: bad address 'db'

  # 6. From data, db resolves and answers...
  docker run --rm --network data alpine ping -c 1 db

  # ...but there is no route to the outside
  docker run --rm --network data alpine ping -c 1 -W 2 1.1.1.1

  # The web server answers on the host's loopback address
  curl -I http://127.0.0.1:8080

  # Clean up
  docker rm -f web db
  docker network rm edge data
```

---

## Further Reading

- [Docker Networking Overview](https://docs.docker.com/engine/network/) - official introduction to drivers, DNS, and published ports
- [Bridge Network Driver](https://docs.docker.com/engine/network/drivers/bridge/) - full list of differences between the default and user-defined bridges
- [Port Publishing and Mapping](https://docs.docker.com/engine/network/port-publishing/) - bind addresses, direct routing, and gateway modes
- [Packet Filtering and Firewalls](https://docs.docker.com/engine/network/packet-filtering-firewalls/) - how Docker's rules interact with iptables, nftables, and ufw
- [Overlay Network Driver](https://docs.docker.com/engine/network/drivers/overlay/) - multi-host networking, attachable networks, and encryption
- [Networking in Compose](https://docs.docker.com/compose/how-tos/networking/) - default project networks, custom networks, and external networks
- [netshoot](https://github.com/nicolaka/netshoot) - a container image of network debugging tools

---

**Previous:** [Dockerfile Best Practices](dockerfile-best-practices.md) | **Next:** [Docker Volumes and Storage](volumes.md) | [Back to Index](README.md)
