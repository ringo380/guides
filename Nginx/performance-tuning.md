---
description: "Tune Nginx by measuring first: workers and connection limits, keepalive, gzip and Brotli, request buffers, proxy and FastCGI caching, and honest benchmarking."
difficulty: advanced
time_estimate: "55 min"
prerequisites:
  - fundamentals
  - configuration
  - reverse-proxy-load-balancing
learning_outcomes:
  - "Measure a server with stub_status, timing logs, and wrk before and after each change"
  - "Size worker_processes, worker_connections, and the file descriptor limit, including inside containers"
  - "Choose compression settings from measured sizes and CPU cost, and serve pre-compressed files"
  - "Cache proxied and FastCGI responses safely, with a correct key, stale serving, and no leaks between users"
tags:
  - nginx
  - performance
  - caching
  - compression
  - benchmarking
---
# Nginx Performance Tuning

Nginx is fast with its default settings. Tuning rarely means making Nginx itself faster. It means finding the one limit your traffic is hitting, such as a connection ceiling, a slow backend, or CPU spent on compression, and moving that limit.

This guide builds on [Nginx Fundamentals](fundamentals.md), which covers `sendfile` and `open_file_cache`, and on [Reverse Proxy and Load Balancing](reverse-proxy-load-balancing.md), which covers upstream keepalive and proxy buffering. Those settings are not repeated here.

The examples were tested on Nginx 1.30. Every number below came from one test machine, with Nginx held to two CPU cores. Your numbers will differ, so use them to compare one setting against another, not as targets.

---

## Measure Before You Change Anything

A tuning change you cannot measure is a guess. Set up three things first: a status page, a log format with timings, and a load generator.

### The Status Page

The [**`stub_status`**](https://nginx.org/en/docs/http/ngx_http_stub_status_module.html) module reports live connection counts. It is compiled into the packages from nginx.org and most distributions.

```nginx
server {
    listen 127.0.0.1:8081;

    location = /basic_status {
        stub_status;
        access_log off;
    }
}
```

```bash
curl -s http://127.0.0.1:8081/basic_status
```

```text
Active connections: 1
server accepts handled requests
 449 449 411313
Reading: 0 Writing: 1 Waiting: 0
```

| Field | Meaning |
|-------|---------|
| `Active connections` | Open client connections, including idle keepalive ones |
| `accepts` | Connections accepted since Nginx started |
| `handled` | Connections actually handled. If this is lower than `accepts`, Nginx dropped connections because a limit such as `worker_connections` was reached |
| `requests` | Total requests. `requests / handled` is the average number of requests per connection, which shows whether keepalive is working |
| `Reading` | Connections where Nginx is reading the request header |
| `Writing` | Connections where Nginx is reading the request body, running the request, or writing the response. A proxied request waiting on the backend counts here |
| `Waiting` | Idle keepalive connections |

In the output above, 449 connections carried 411,313 requests. That is about 916 requests per connection, so keepalive was doing its job.

### A Log Format With Timings

The default log format does not record how long a request took. Add one that does:

```nginx
# http context
log_format timed '$remote_addr "$request" $status $body_bytes_sent '
                 'rt=$request_time urt=$upstream_response_time '
                 'cache=$upstream_cache_status';

access_log /var/log/nginx/access.log timed;
```

```text
198.51.100.7 "GET /report HTTP/1.1" 200 19 rt=0.243 urt=0.243 cache=MISS
198.51.100.7 "GET /report HTTP/1.1" 200 19 rt=0.000 urt=- cache=HIT
```

`$request_time` runs from the first byte Nginx reads from the client to the last byte it sends. `$upstream_response_time` is the part spent waiting for the backend. Comparing the two tells you where the time went:

- **Both large**: the backend is slow. No Nginx setting fixes that except caching.
- **`rt` much larger than `urt`**: the time went to the client's network, or to Nginx reading a large upload.
- **`urt` is `-`**: Nginx answered without contacting the backend, from a cache or a static file.

### A Load Generator

[**`wrk`**](https://github.com/wg/wrk) opens a fixed number of keepalive connections and sends requests as fast as the server answers.

```bash
wrk -t2 -c16 -d30s --latency http://127.0.0.1/
```

That runs 2 threads with 16 connections for 30 seconds and prints latency percentiles. Read the percentiles, not only the requests per second. A change that raises throughput while the 99th percentile doubles has made things worse for real users.

```command-builder
base: wrk
description: "Build a wrk load test. Run it from a different machine than the server when you can."
options:
  - flag: "-t"
    type: text
    label: "Threads"
    placeholder: "2"
    explanation: "Threads wrk uses to generate load. Use no more than the CPU cores on the machine running wrk."
  - flag: "-c"
    type: text
    label: "Open connections"
    placeholder: "64"
    explanation: "Total keepalive connections, shared across the threads. This is your simulated concurrency."
  - flag: "-d"
    type: text
    label: "Duration"
    placeholder: "30s"
    explanation: "How long to run. Short runs measure warm-up effects. Use at least 30 seconds for a number you plan to act on."
  - flag: ""
    type: select
    label: "Latency percentiles"
    explanation: "Prints the 50th, 75th, 90th, and 99th percentile response times."
    choices:
      - ["--latency", "Show percentiles"]
      - ["", "Summary only"]
  - flag: ""
    type: select
    label: "Compression"
    explanation: "wrk sends no Accept-Encoding header on its own, so Nginx will not compress unless you add one."
    choices:
      - ["", "Do not ask for compression"]
      - ["-H 'Accept-Encoding: gzip'", "Ask for gzip"]
  - flag: ""
    type: text
    label: "URL"
    placeholder: "http://192.0.2.10/"
    explanation: "The URL to request. wrk requests this one URL repeatedly."
```

!!! warning "ApacheBench sends HTTP/1.0"
    `ab` is installed almost everywhere, but it speaks HTTP/1.0. Nginx does not compress responses to HTTP/1.0 clients by default, so `ab -H 'Accept-Encoding: gzip'` measures uncompressed responses and reports nothing wrong. It also opens a new connection per request unless you pass `-k`. Use `wrk` or a similar HTTP/1.1 tool for anything involving compression or keepalive.

Three rules keep a benchmark honest:

1. **Change one thing at a time**, and keep the result from before the change.
2. **Generate load from another machine** when possible. On the same machine, the load generator competes with Nginx for CPU.
3. **Test what users request.** A benchmark of a 3-byte response says little about a site that serves 200 KB pages from a database.

---

## Workers and Connections

### worker_processes

`worker_processes auto;` starts one worker per CPU core that Nginx detects. On a normal server that is the right number.

Containers need a second look. Nginx asks the C library how many processors are online. It does not read the container's CPU limits. On a 24-core test host:

| Container CPU setting | Workers on `nginx:1.30` (Debian) | Workers on `nginx:1.30-alpine` |
|-----------------------|----------------------------------|--------------------------------|
| None | 24 | 24 |
| `docker run --cpus=2` (a time quota) | 24 | 24 |
| `docker run --cpuset-cpus=0-1` (pinned cores) | 24 | 2 |

Only the Alpine image noticed the pinned cores, because its C library counts the cores the process may run on. Neither image noticed the quota.

With a quota of two CPUs, 24 workers share two cores' worth of time and spend part of it switching between each other. In a container with any CPU restriction, which includes a Kubernetes CPU limit, set `worker_processes` to the limit rounded up instead of `auto`. The official Docker images can do this for you: start one with the environment variable `NGINX_ENTRYPOINT_WORKER_PROCESSES_AUTOTUNE=1`, and its entrypoint script writes the number into the configuration. That produced 2 workers on both images.

### worker_connections

[**`worker_connections`**](https://nginx.org/en/docs/ngx_core_module.html#worker_connections) is the maximum number of connections one worker may hold open. The compiled-in default is 512, and the nginx.org packages set 1024.

The count covers every connection, not only clients. A proxied request uses two: one to the client and one to the backend. A server that proxies everything can therefore serve about half as many concurrent requests as the setting suggests.

When a worker runs out, Nginx first closes idle keepalive connections to make room, and logs a warning:

```text
[warn] 30#30: 16 worker_connections are not enough, reusing connections
```

If no idle connection is left to close, new connections are dropped and the message becomes an alert:

```text
[alert] 30#30: 16 worker_connections are not enough
```

Either line in the error log means the limit is too low for your traffic.

### File Descriptors

Every connection needs a file descriptor, and so does every open file and log. If `worker_connections` is higher than the process's open file limit, Nginx says so at startup and in `nginx -t`:

```text
nginx: [warn] 4096 worker_connections exceed open file resource limit: 1024
```

Raise the limit for worker processes with `worker_rlimit_nofile`:

```nginx
worker_processes auto;
worker_rlimit_nofile 16384;

events {
    worker_connections 8192;
}
```

Set `worker_rlimit_nofile` to about twice `worker_connections`. That leaves room for the backend connection that each proxied request opens, plus log files and cached file handles.

Check what a running worker actually got:

```bash
grep 'open files' /proc/$(pgrep -f 'nginx: worker' | head -1)/limits
```

```text
Max open files            16384                16384                files
```

!!! tip "When the limit will not rise"
    Nginx can raise the limit past the hard limit only when it has the privilege to do so. A Docker container does not grant that privilege by default, and the error log shows `setrlimit(RLIMIT_NOFILE, 8192) failed (1: Operation not permitted)`. Raise the container's own limit instead, with `docker run --ulimit nofile=16384:16384`. Under systemd, `LimitNOFILE=` in the unit file sets the limit that Nginx starts with.

### The Listen Queue

Connections that have finished the TCP handshake wait in a queue until a worker accepts them. On Linux, Nginx asks for a queue of 511. The kernel caps it at `net.core.somaxconn`, which is 4096 on kernels since 5.4 and was 128 before that.

```bash
ss -ltn 'sport = :80'
```

```text
State  Recv-Q Send-Q Local Address:Port  Peer Address:Port
LISTEN 0      511          0.0.0.0:80         0.0.0.0:*
```

`Send-Q` is the queue size and `Recv-Q` is how many connections are waiting right now. A `Recv-Q` that sits near `Send-Q` under load means workers cannot accept fast enough. Raise the queue only after you have seen that, with `listen 80 backlog=4096;`. A longer queue does not make workers faster. It only lets more clients wait instead of being dropped.

Two related directives come up in most tuning articles:

| Directive | Default | What it does |
|-----------|---------|--------------|
| `multi_accept` | `off` | When on, a worker accepts every waiting connection at once instead of one per event loop pass. It can help with very high connection rates and makes load between workers less even. |
| `listen ... reuseport` | off | Gives each worker its own listening socket, and the kernel spreads new connections across them. It reduces contention on machines with many cores and many short connections. |

Leave both at their defaults unless a benchmark of your own traffic shows a gain.

---

## Client Keepalive and Timeouts

Opening a connection costs a TCP handshake, and a TLS handshake on top for HTTPS. Keepalive lets one connection carry many requests.

The cost is easy to measure. This is the same server, returning a 3-byte response over plain HTTP, with keepalive on and then off:

| Setting | Requests per second | Median latency |
|---------|---------------------|----------------|
| `keepalive_timeout 65;` | 312,593 | 41 microseconds |
| `keepalive_timeout 0;` | 69,440 | 103 microseconds |

That is 4.5 times the throughput without TLS involved. With HTTPS the gap is wider, because each new connection also pays for a handshake.

Three directives control client keepalive:

| Directive | Default | What it limits |
|-----------|---------|----------------|
| `keepalive_timeout` | `75s` | How long an idle connection stays open |
| `keepalive_requests` | `1000` | Requests served on one connection before Nginx closes it. The default was 100 before Nginx 1.19.10 |
| `keepalive_time` | `1h` | Total lifetime of one connection. Added in Nginx 1.19.10 |

The defaults suit most sites. Two situations call for a change:

- **Nginx sits behind a load balancer.** Set `keepalive_timeout` longer than the load balancer's own idle timeout. If Nginx closes an idle connection first, the load balancer may send a request down a connection that no longer exists and return a 502 to the client.
- **Memory is tight and clients are many.** An idle connection costs little, but not nothing. Lowering `keepalive_timeout` to 15 or 30 seconds frees connections sooner.

Timeouts for slow clients work differently from what their names suggest:

| Directive | Default | What it measures |
|-----------|---------|------------------|
| `client_header_timeout` | `60s` | Time to receive the complete request header |
| `client_body_timeout` | `60s` | Time between two successive reads of the request body, not the whole upload |
| `send_timeout` | `60s` | Time between two successive writes to the client, not the whole download |

Because the body and send timeouts restart on every read or write, a large transfer over a slow link does not time out as long as data keeps moving. Lowering them to 10 or 15 seconds drops stalled clients sooner and rarely affects real users.

Keepalive to backends is a separate setting with its own traps. See [Upstream Keepalive](reverse-proxy-load-balancing.md#upstream-keepalive).

---

## Compression

Compression trades CPU time for bytes on the wire. The [Configuration guide](configuration.md#gzip-compression) shows the basic directives. This section covers how to choose the level and how to avoid paying the CPU cost at all.

### What Each Level Costs

This table comes from serving one 66 KB JavaScript file with [**`gzip`**](https://nginx.org/en/docs/http/ngx_http_gzip_module.html) at each level, with Nginx held to two cores:

| `gzip_comp_level` | Bytes sent | Share of original | Requests per second |
|-------------------|------------|-------------------|---------------------|
| gzip off | 65,980 | 100% | 133,353 |
| 1 (the default) | 18,080 | 27.4% | 4,504 |
| 4 | 15,184 | 23.0% | 3,322 |
| 5 | 14,483 | 22.0% | 2,645 |
| 6 | 14,263 | 21.6% | 1,921 |
| 9 | 14,143 | 21.4% | 620 |

Three things stand out:

- **Level 1 does most of the work.** It removes 73% of the bytes.
- **Levels 4 and 5 are the useful middle.** Level 5 sends 20% fewer bytes than level 1 for about 60% of the throughput.
- **Level 9 is a bad trade.** Compared with level 6, it saves 120 bytes on this file and cuts throughput by two thirds.

The drop from 133,353 to 4,504 requests per second looks alarming, but it measures a server doing nothing except compressing one file over a local network. On a real network the smaller response reaches the user sooner, and most servers have CPU to spare. If yours does not, the next section removes the cost.

A reasonable starting point:

```nginx
# http context
gzip on;
gzip_comp_level 5;
gzip_min_length 1024;
gzip_proxied any;
gzip_vary on;
gzip_types text/css text/plain text/xml application/javascript
           application/json application/xml image/svg+xml;
```

### Defaults That Turn Compression Off

Several defaults make compression silently do nothing. Each of these was confirmed by testing:

| Situation | What happens | Fix |
|-----------|--------------|-----|
| The request carries a `Via` header, because it came through a CDN or another proxy | No compression. `gzip_proxied` defaults to `off` | `gzip_proxied any;` |
| The client speaks HTTP/1.0, as `ab` does, and as an Nginx older than 1.29.7 in front of this one does by default | No compression. `gzip_http_version` defaults to `1.1` | Set `proxy_http_version 1.1;` on the front proxy. It is the default from 1.29.7 |
| The response is tiny | It is compressed anyway. `gzip_min_length` defaults to 20, and a 150-byte file came back as 151 bytes | `gzip_min_length 1024;` |
| The content type is not listed | Only `text/html` is compressed by default | List types in `gzip_types` |

When Nginx compresses a response on the fly, it changes a strong `ETag` such as `"6b32142e-101bc"` into a weak one, `W/"6b32142e-101bc"`, because the bytes no longer match the original file.

### Pre-Compressed Files

Static assets do not change between requests, so compressing them on every request wastes CPU. Compress them once, at build time, and let [**`gzip_static`**](https://nginx.org/en/docs/http/ngx_http_gzip_static_module.html) serve the result:

```bash
gzip -9 -k /var/www/site/assets/app.js
```

The `-k` option keeps the original file beside the new `app.js.gz`. It needs gzip 1.6 or later.

```nginx
location /assets/ {
    gzip_static on;
}
```

When a client that accepts gzip asks for `app.js`, Nginx sends `app.js.gz` straight from disk. Clients that do not accept gzip get the original file, so keep both. `gzip_static` obeys `gzip_proxied` and `gzip_http_version` too, so the defaults in the table above send the original file to a CDN as well.

On the same test, the pre-compressed file was 14,153 bytes, as small as level 9, and Nginx served it at 176,465 requests per second. That is faster than serving the uncompressed file, because there are fewer bytes to send. The module is included in the nginx.org packages. Check a different build with `nginx -V 2>&1 | grep -o http_gzip_static`.

### Brotli

[**Brotli**](https://github.com/google/ngx_brotli) compresses text better than gzip. On the same JavaScript file:

| Method | Bytes | Compared with gzip at a similar cost |
|--------|-------|---------------------------------------|
| gzip level 6 | 14,263 | - |
| Brotli quality 5 | 13,524 | 5% smaller |
| gzip level 9 | 14,143 | - |
| Brotli quality 11 | 12,024 | 15% smaller |

Brotli is not part of Nginx itself. On the official `nginx:1.30` image, the directive is rejected:

```text
nginx: [emerg] unknown directive "brotli" in /etc/nginx/conf.d/b.conf:1
```

You need the third-party `ngx_brotli` module, which some distributions package as a loadable module. Recent Debian and Ubuntu releases ship it as `libnginx-mod-http-brotli-filter` and `libnginx-mod-http-brotli-static`. Once it is loaded, the directives mirror the gzip ones:

```nginx
# http context, with the ngx_brotli module loaded
brotli on;
brotli_comp_level 5;
brotli_types text/css text/plain application/javascript application/json image/svg+xml;
brotli_static on;
```

Keep gzip configured as well. Browsers only ask for Brotli over HTTPS, and Nginx picks Brotli when the client accepts both. Quality 11 is slow and belongs only in a build step that writes `.br` files for `brotli_static`.

---

## Request Buffers

Nginx reads each request into fixed-size buffers. When a request does not fit, Nginx either writes it to disk or rejects it. The error log and the status code tell you which buffer was too small.

| Directive | Default | When it is too small |
|-----------|---------|----------------------|
| `client_header_buffer_size` | `1k` | Nothing visible. Nginx moves to the large buffers below |
| `large_client_header_buffers` | `4 8k` | A request line over 8k gets `414 Request-URI Too Large`. A single header line over 8k, usually `Cookie`, gets `400 Request Header Or Cookie Too Large` |
| `client_body_buffer_size` | `8k` on x86-64, which is two memory pages | The body is written to a temporary file, and a warning is logged |
| `client_max_body_size` | `1m` | `413 Request Entity Too Large`. See [Request Limits](ssl-tls-security.md#request-limits) |

In testing, a 5,000-byte cookie was accepted and a 9,000-byte cookie was refused with the 400 above. The fix for that one is a larger buffer size, not more buffers:

```nginx
# http or server context
large_client_header_buffers 4 16k;
```

A request body larger than `client_body_buffer_size` produces this line for every such request:

```text
[warn] 31#31: *468 a client request body is buffered to a temporary file /var/cache/nginx/client_temp/0000000010, client: 198.51.100.7, server: , request: "POST /api/upload HTTP/1.1", host: "example.com"
```

For file uploads of many megabytes, that is the correct behavior. You do not want them held in memory. For an API that receives 100 KB JSON bodies on every call, the disk write is wasted work. Raise the buffer in that location only:

```nginx
location /api/ {
    client_body_buffer_size 256k;
    proxy_pass http://127.0.0.1:8080;
}
```

The same pattern exists on the response side. A backend response that outruns the client spills to disk with `an upstream response is buffered to a temporary file`, and a backend header larger than `proxy_buffer_size` fails with `upstream sent too big header` and a 502. The buffers involved are covered in [Server-Sent Events and Streaming](reverse-proxy-load-balancing.md#server-sent-events-and-streaming).

!!! warning "Buffers are allocated per connection"
    A buffer setting is memory that every connection in that context may use. Raising `client_body_buffer_size` to `1m` in the `http` context lets 5,000 concurrent uploads use 5 GB. Raise buffers in the narrowest `location` that needs them.

---

## Caching Proxied Responses

Every setting so far makes Nginx do the same work more efficiently. A cache removes the work. If the backend takes 200 milliseconds to build a page and the page is the same for every visitor, Nginx can build it once and serve the stored copy.

### A Working Cache

```code-walkthrough
title: A Proxy Cache That Is Safe to Turn On
description: One cache zone and one location. The response is stored for anonymous visitors only, and a stale copy is served when the backend is slow or down.
language: nginx
code: |
  proxy_cache_path /var/cache/nginx/app levels=1:2 keys_zone=app:10m
                   max_size=1g inactive=60m use_temp_path=off;

  server {
      listen 80;
      server_name example.com;

      location / {
          proxy_pass http://127.0.0.1:8080;

          proxy_cache app;
          proxy_cache_key $scheme$host$request_uri;
          proxy_cache_valid 200 301 10s;

          proxy_cache_bypass $cookie_session $http_authorization;
          proxy_no_cache $cookie_session $http_authorization;

          proxy_cache_lock on;
          proxy_cache_use_stale error timeout updating
                                http_500 http_502 http_503 http_504;
          proxy_cache_background_update on;

          add_header X-Cache-Status $upstream_cache_status always;
      }
  }
annotations:
  - line: 1
    text: "Where the cache lives on disk. keys_zone names a shared memory zone, here 'app' with 10 MB, that holds the index of cached keys. One megabyte holds about 8,000 keys. levels=1:2 spreads files across two levels of subdirectories so no directory grows huge."
  - line: 2
    text: "max_size caps the disk used. inactive=60m removes an entry nobody has requested for an hour, whether or not it is still fresh. use_temp_path=off writes new entries directly inside the cache directory instead of copying them from a separate temporary path."
  - line: 11
    text: "Turns caching on for this location, using the zone defined above. Without this line the zone exists but nothing is stored."
  - line: 12
    text: "What makes two requests the same. This key includes the host name the client asked for and the full original URI with its query string."
  - line: 13
    text: "How long a response stays fresh when the backend does not say. This applies to 200 and 301 only. Other status codes are not cached unless the backend sends its own lifetime."
  - line: 15
    text: "Do not answer from the cache when the request has a session cookie or an Authorization header. Any value that is not empty and not '0' triggers the bypass."
  - line: 16
    text: "Do not store the response to such a request either. The two directives are a pair. With only this one, a logged-in user would still be served a page cached for an anonymous visitor."
  - line: 18
    text: "When many requests arrive for a missing entry, send one to the backend and make the rest wait for its result."
  - line: 19
    text: "Serve the expired copy when the backend errors, times out, or answers with one of the listed 5xx codes, and also while a fresh copy is being fetched."
  - line: 21
    text: "With 'updating' above, this fetches the fresh copy in the background. The request that found the expired entry gets the old copy at once instead of waiting."
  - line: 23
    text: "Reports what the cache did with each request. 'always' adds the header to error responses too. Remove it, or restrict it, if you do not want to expose it publicly."
```

The cache directory must exist and be writable by the worker user. The nginx.org packages create `/var/cache/nginx` for this purpose.

### Watching It Work

The backend in this session takes 200 milliseconds to answer and numbers each response it builds.

```terminal
title: Cache Status, Request by Request
description: The walkthrough configuration above, in front of a backend that takes 200 ms per response. The -w option prints the X-Cache-Status header and the total time. It needs curl 7.84 or later.
steps:
  - command: "curl -s -o /dev/null -w '%header{x-cache-status} %{time_total}s\\n' http://localhost/report"
    output: "MISS 0.203114s"
    narration: "Nothing is stored yet, so Nginx asks the backend and waits the full 200 ms. The response is saved on the way through."
  - command: "curl -s -o /dev/null -w '%header{x-cache-status} %{time_total}s\\n' http://localhost/report"
    output: "HIT 0.000689s"
    narration: "Served from the cache in under a millisecond. The backend never saw this request."
  - command: "sleep 12; curl -s -w '%header{x-cache-status} %{time_total}s\\n' http://localhost/report"
    output: |
      backend response 1
      STALE 0.000655s
    narration: "The entry expired after 10 seconds. Because of proxy_cache_use_stale updating and the background update, this client still gets the old copy immediately while Nginx fetches a new one behind the scenes."
  - command: "sleep 1; curl -s -w '%header{x-cache-status} %{time_total}s\\n' http://localhost/report"
    output: |
      backend response 2
      HIT 0.000702s
    narration: "The background fetch finished, so the cache now holds the second response the backend built."
  - command: "curl -s -o /dev/null -H 'Cookie: session=abc123' -w '%header{x-cache-status} %{time_total}s\\n' http://localhost/report"
    output: "BYPASS 0.202240s"
    narration: "A request with a session cookie skips the cache and goes to the backend. Its response is not stored, so the next anonymous visitor does not see it."
  - command: "sudo awk '{split($NF,a,\"=\"); s[a[2]]++} END {for (k in s) print s[k], k}' /var/log/nginx/access.log | sort -rn"
    output: |
      2 HIT
      1 STALE
      1 MISS
      1 BYPASS
    narration: "With the timed log format from earlier, the last field of each line is the cache status. Counting them gives the hit ratio: here 3 of 5 requests were answered without waiting for the backend."
```

The status values you will see:

| Status | Meaning |
|--------|---------|
| `MISS` | Not in the cache. Fetched from the backend |
| `HIT` | Served from the cache |
| `EXPIRED` | In the cache but too old. Fetched again, and this client waited |
| `STALE` | Too old, but served anyway because of `proxy_cache_use_stale` |
| `UPDATING` | Too old, and another request is already fetching a new copy, so this client got the old one |
| `REVALIDATED` | Too old, but the backend confirmed with a `304` that it has not changed. Needs `proxy_cache_revalidate on;` |
| `BYPASS` | The cache was skipped because of `proxy_cache_bypass` |

### What Nginx Refuses to Cache

A response is stored only when Nginx knows how long it is valid and nothing in it looks private. These rules were each confirmed by testing:

- **No lifetime, no caching.** Without `proxy_cache_valid`, a response is cached only if the backend sends `Cache-Control: max-age` or `Expires`. A location with `proxy_cache` and nothing else reports `MISS` forever.
- **The backend's headers win.** A response with `Cache-Control: max-age=3` is kept for 3 seconds even when `proxy_cache_valid` says something else. The `X-Accel-Expires` header overrides both.
- **`Set-Cookie` blocks caching.** So do `Cache-Control: private`, `no-cache`, and `no-store`, and a `Vary: *` header. This is the most common reason a cache that looks configured never hits, because many frameworks set a cookie on every response.
- **Only `GET` and `HEAD` are cached** unless you change `proxy_cache_methods`.

`proxy_ignore_headers Set-Cookie Cache-Control;` overrides the header checks. Use it only together with `proxy_hide_header Set-Cookie;`, and only on locations where you are certain the response is the same for everyone. Otherwise the first visitor's session cookie is stored and handed to everybody else.

Lifetimes are counted in whole seconds. An entry with a 2-second lifetime may be served for almost 3.

### The Cache Key

Looking inside a cache file shows the key it was stored under. With the default key, a request for `/shop/page` in a location that does `proxy_pass http://app/;` is stored as:

```text
KEY: http://app/page
```

The default key is built from the *backend* address and the rewritten URI, not from what the client asked for. Two locations, or two `server` blocks for different sites, that share a zone and proxy to the same backend path will share cache entries. In testing, a request to `/s/p` was answered with a page cached from `/u/p`.

Setting the key yourself removes the surprise:

```nginx
proxy_cache_key $scheme$host$request_uri;
```

The key must contain everything that changes the response. If the backend returns a different page by language cookie or by device type, and that value is not in the key, some users get the wrong variant. The reverse also matters: every distinct query string is its own entry, so tracking parameters such as `?utm_source=...` fill the cache with copies of the same page.

### Cache Stampedes

When a popular entry is missing, every request that arrives before it is stored goes to the backend. Twenty simultaneous requests for a cold URL produced this:

| Setting | Requests that reached the backend |
|---------|-----------------------------------|
| `proxy_cache_lock off;` (the default) | 20 |
| `proxy_cache_lock on;` | 1 |

With the lock on, the other 19 requests wait and are then served from the cache. A waiting request gives up after `proxy_cache_lock_timeout`, 5 seconds by default, and goes to the backend itself. The response to that request is not stored.

The lock covers a missing entry. For an expired one, `proxy_cache_use_stale updating;` does the same job: one request refreshes the entry while the rest receive the old copy.

### Serving Stale Content When the Backend Fails

With the backend stopped and the cached entry expired, the difference between two locations was:

| Configuration | Response |
|---------------|----------|
| `proxy_cache_valid` only | `504` after the connect timeout. A backend that refuses the connection gives an immediate `502` instead |
| With `proxy_cache_use_stale error timeout http_502 http_503 http_504;` | `200` from the cache, status `STALE` |

A page that is a minute old is almost always better than an error page. Stale serving only helps for URLs already in the cache, and only until `inactive` removes them.

### Microcaching

Even content that changes constantly can be cached for one second. Under load, a one-second cache turns thousands of backend requests into one per second per URL.

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_cache app;
    proxy_cache_key $scheme$host$request_uri;
    proxy_cache_valid 200 1s;
    proxy_cache_lock on;
    proxy_cache_use_stale updating;
}
```

Measured with 16 connections against the 200-millisecond backend for 4 seconds:

| Configuration | Requests per second | Backend requests in 4 seconds |
|---------------|---------------------|-------------------------------|
| No cache | 55 | about 220 |
| `proxy_cache_valid 200 1s;` | 102,753 | 3 |

The same safety rules apply. Add the `proxy_cache_bypass` and `proxy_no_cache` pair for anything personalized.

### Storage and Cleanup

`proxy_cache_valid` and `inactive` are easy to confuse. The first decides when an entry is too old to serve without checking. The second decides when the file is deleted for not being requested. An expired entry stays on disk, which is what makes stale serving and revalidation possible.

A **cache manager** process appears next to the workers when a cache is configured. It deletes inactive entries and trims the least recently used ones when the cache passes `max_size`.

```bash
ps -eo user,args | grep '[n]ginx:'
```

```text
root     nginx: master process nginx -g daemon off;
nginx    nginx: worker process
nginx    nginx: worker process
nginx    nginx: cache manager process
```

For a short time after startup you will also see a `cache loader process`. It reads the files already on disk into the index and then exits.

Open source Nginx has no purge command. To clear everything, delete the files under the cache path. No reload is needed: a request whose file is gone is treated as a miss and fetched again. Index entries for URLs that nobody requests again stay in memory until `inactive` removes them.

To refresh one URL, send a request that triggers `proxy_cache_bypass` but not `proxy_no_cache`. In testing, such a request replaced the stored copy with the new response. That needs a bypass condition of its own, such as a header that only your deploy script sends. A session cookie in the walkthrough configuration does not refresh anything, because it is in both lists.

### FastCGI Caching

Applications served through PHP-FPM use the same cache with a different prefix. Every `proxy_cache_*` directive has a `fastcgi_cache_*` twin.

```nginx
# http context
fastcgi_cache_path /var/cache/nginx/php levels=1:2 keys_zone=php:10m
                   max_size=1g inactive=60m use_temp_path=off;

# inside the location that has fastcgi_pass
fastcgi_cache php;
fastcgi_cache_key $scheme$request_method$host$request_uri;
fastcgi_cache_valid 200 10s;
add_header X-Cache-Status $upstream_cache_status always;
```

One difference matters: `fastcgi_cache_key` has no default. If you leave it out, Nginx only warns:

```text
nginx: [warn] no "fastcgi_cache_key" for "fastcgi_cache" in /etc/nginx/nginx.conf:19
```

PHP pages that call `session_start()` are never cached with this configuration, which is what you want. PHP sends `Set-Cookie`, `Cache-Control: no-store, no-cache, must-revalidate`, and an `Expires` date in 1981 with them, and Nginx honors all three.

---

## A Tuning Order That Works

Work from the top. Each step is cheaper and safer than the one after it.

1. **Measure.** Enable `stub_status` and the timed log format. Record a baseline with `wrk`.
2. **Read the error log.** `worker_connections are not enough`, `buffered to a temporary file`, and `upstream timed out` each name the limit you hit.
3. **Fix the connection ceiling.** Set `worker_connections` and `worker_rlimit_nofile`, and set `worker_processes` by hand in a container with a CPU limit.
4. **Confirm keepalive works** on both sides: `requests / handled` on the status page for clients, and [upstream keepalive](reverse-proxy-load-balancing.md#upstream-keepalive) for backends.
5. **Compress sensibly.** Level 4 or 5 on the fly, pre-compressed files for static assets, and `gzip_proxied any` behind a CDN.
6. **Cache what is the same for everyone.** Start with a short lifetime, the bypass pair, and stale serving.
7. **Measure again**, and keep the change only if the numbers improved.

---

## Interactive Quizzes

```quiz
question: "An Nginx server proxies every request to a backend. It runs 1 worker with 'worker_connections 1024;'. Roughly how many requests can be in progress at the same time?"
type: multiple-choice
options:
  - text: "1024, one per connection"
    feedback: "That would be right for static files. A proxied request also holds a connection to the backend, and that connection counts against the same limit."
  - text: "About 512, because each proxied request uses a client connection and a backend connection"
    correct: true
    feedback: "Correct! worker_connections counts every connection the worker holds, including those to backends. Each in-flight proxied request needs two, so the practical ceiling is about half the setting."
  - text: "2048, because connections are counted separately for clients and backends"
    feedback: "There is one pool per worker, and both kinds of connection draw from it."
  - text: "It depends only on the file descriptor limit"
    feedback: "The descriptor limit must be high enough, but worker_connections is its own ceiling and is reached first here."
```

```quiz
question: "A location has proxy_cache and 'proxy_cache_valid 200 10m;', but X-Cache-Status shows MISS on every request. The backend is a web framework with default settings. What is the most likely cause?"
type: multiple-choice
options:
  - text: "The keys_zone is too small"
    feedback: "A full zone evicts old entries. It would not stop every response from being stored."
  - text: "proxy_cache_lock is off"
    feedback: "The lock only controls how many requests reach the backend for a missing entry. Responses are stored either way."
  - text: "The backend sends a Set-Cookie header on every response"
    correct: true
    feedback: "Correct! Nginx will not store a response that carries Set-Cookie, or Cache-Control with private, no-cache, or no-store. Many frameworks set a session cookie for every visitor. Check with curl -sI against the backend directly."
  - text: "proxy_cache_valid must be at least one hour"
    feedback: "Any lifetime works, down to one second."
```

```quiz
question: "Your site serves versioned JavaScript and CSS files that never change after a deploy. CPU is the bottleneck. Which compression setup sends the fewest bytes for the least CPU?"
type: multiple-choice
options:
  - text: "gzip on with gzip_comp_level 9"
    feedback: "Level 9 compresses every response again on every request. In the test above it cut throughput by two thirds compared with level 6 and saved under 1% more bytes."
  - text: "gzip on with gzip_comp_level 1"
    feedback: "That is the cheapest on-the-fly option, but it still spends CPU per request and sends about 28% more bytes than a level 9 file."
  - text: "Compress the files once during the build and serve them with gzip_static on"
    correct: true
    feedback: "Correct! The CPU cost is paid once at build time, so you can afford the highest level. Nginx then sends the .gz file straight from disk, which in testing was faster than serving the uncompressed original."
  - text: "gzip off, because compression always costs more than it saves"
    feedback: "The uncompressed file was 4.7 times larger. On a real network those bytes cost users far more time than the server saves."
```

````exercise
title: Fix a Server From Its Symptoms
difficulty: advanced
scenario: |
  An Nginx server with 4 CPU cores sits behind a CDN that adds a `Via` header to every request. Nginx proxies everything to an application on `127.0.0.1:8080`. The current configuration has `worker_processes auto;`, `worker_connections 1024;`, and `gzip on;` with a sensible `gzip_types` list, and nothing else tuned.

  You are given four symptoms:

  1. At peak, the error log shows `[alert] 1024 worker_connections are not enough`. The workers' open file limit is 1024.
  2. `curl -H 'Accept-Encoding: gzip'` straight to the server returns a compressed page, but pages fetched through the CDN arrive uncompressed.
  3. Every `POST` to `/api/events` logs `a client request body is buffered to a temporary file`. The bodies are JSON, up to about 200 KB.
  4. A few users with many cookies get `400 Request Header Or Cookie Too Large`. Their `Cookie` header is up to 12 KB.

  Write the configuration changes that fix all four. Show the main context, the `events` block, the `http` context lines, and the locations.
hints:
  - "Each proxied request holds two connections, and every connection needs a file descriptor. Two directives have to rise together."
  - "Nginx treats a request with a Via header as proxied, and one gzip directive decides whether proxied requests are compressed."
  - "The request body buffer can be raised for one location without changing it for the whole server."
  - "For large headers, the size of each buffer matters, not how many there are. One header line must fit in one buffer."
solution: |
  ```nginx
  worker_processes auto;
  worker_rlimit_nofile 16384;

  events {
      worker_connections 8192;
  }

  http {
      gzip on;
      gzip_proxied any;
      gzip_vary on;
      gzip_types text/css text/plain application/javascript application/json;

      large_client_header_buffers 4 16k;

      server {
          listen 80;
          server_name example.com;

          location /api/events {
              client_body_buffer_size 256k;
              proxy_pass http://127.0.0.1:8080;
          }

          location / {
              proxy_pass http://127.0.0.1:8080;
          }
      }
  }
  ```

  **Symptom 1.** `worker_connections 8192` raises the ceiling, and `worker_rlimit_nofile 16384` gives each worker two descriptors per connection, because a proxied request holds one connection to the client and one to the application. Raising only `worker_connections` would produce the `exceed open file resource limit` warning instead.

  **Symptom 2.** `gzip_proxied any` compresses responses for requests that carry a `Via` header. The default, `off`, is why the CDN received uncompressed pages. `gzip_vary on` adds `Vary: Accept-Encoding` so the CDN stores compressed and uncompressed copies separately.

  **Symptom 3.** `client_body_buffer_size 256k` keeps the 200 KB bodies in memory. It is set only in `/api/events`, so other locations keep the small default.

  **Symptom 4.** `large_client_header_buffers 4 16k` lets a single header line be up to 16 KB. Raising the count instead, to `8 8k`, would not help, because the 12 KB cookie still would not fit in one 8 KB buffer.

  Check the result with `nginx -t`, reload, and watch the error log through the next peak.
````

---

## Further Reading

- [Nginx Core Module Reference](https://nginx.org/en/docs/ngx_core_module.html) - `worker_processes`, `worker_connections`, `worker_rlimit_nofile`, and the other main-context directives
- [Nginx HTTP Core Module Reference](https://nginx.org/en/docs/http/ngx_http_core_module.html) - keepalive, timeout, and client buffer directives with their defaults
- [Nginx Proxy Module Reference](https://nginx.org/en/docs/http/ngx_http_proxy_module.html) - every `proxy_cache_` directive, including the rules for which responses are cached
- [Nginx FastCGI Module Reference](https://nginx.org/en/docs/http/ngx_http_fastcgi_module.html) - the `fastcgi_cache_` equivalents
- [Nginx Gzip Module Reference](https://nginx.org/en/docs/http/ngx_http_gzip_module.html) - compression levels, `gzip_proxied` values, and `gzip_types`
- [A Guide to Caching with NGINX](https://blog.nginx.org/blog/nginx-caching-guide) - the Nginx team's walkthrough of cache configuration and common questions
- [ngx_brotli](https://github.com/google/ngx_brotli) - the Brotli module, with build instructions and directive reference
- [wrk](https://github.com/wg/wrk) - the load generator used in this guide, including Lua scripting for custom requests

---

**Previous:** [SSL/TLS and Security](ssl-tls-security.md) | **Next:** [Logging and Monitoring](logging-monitoring.md) | [Back to Index](README.md)
