---
description: "Configure Nginx access and error logs, write custom and JSON log formats, rotate logs safely, analyze them from the command line, and export metrics to Prometheus and Grafana."
difficulty: intermediate
time_estimate: "45 min"
prerequisites:
  - fundamentals
  - configuration
learning_outcomes:
  - "Write access log formats that record timing, upstream, and request ID fields, including JSON"
  - "Control what is logged and where, and read the error log at the right level"
  - "Rotate logs without losing lines, and verify that rotation works"
  - "Answer questions from logs with awk, jq, and GoAccess, and export stub_status metrics to Prometheus"
tags:
  - nginx
  - logging
  - monitoring
  - prometheus
  - observability
---
# Nginx Logging and Monitoring

Nginx writes down two things: every request it serves, and every problem it runs into. Those two logs answer most questions you will ever have about a web server, as long as they record the right fields, are kept long enough, and are somewhere you can search. This guide covers both logs, then the numbers Nginx can report about itself and how to graph and alert on them.

The examples were tested on Nginx 1.30 with the official `nginx:1.30` image, nginx-prometheus-exporter 1.5, Prometheus 3.5, and GoAccess 1.9.

---

## The Two Logs

| | Access log | Error log |
|---|------------|-----------|
| Directive | `access_log` | `error_log` |
| One line per | Request, written when the request finishes | Problem or event |
| Format | Yours to define with `log_format` | Fixed |
| Answers | Who asked for what, what they got, how long it took | Why a request failed |
| Default file in the packages | `/var/log/nginx/access.log` | `/var/log/nginx/error.log` |

The two are meant to be read together. The access log tells you that a request returned 502. The error log tells you that the backend refused the connection.

The stock configuration in the nginx.org packages sets both up at the top level:

```nginx
error_log  /var/log/nginx/error.log notice;

http {
    log_format  main  '$remote_addr - $remote_user [$time_local] "$request" '
                      '$status $body_bytes_sent "$http_referer" '
                      '"$http_user_agent" "$http_x_forwarded_for"';

    access_log  /var/log/nginx/access.log  main;
}
```

In the official Docker image those two files are symbolic links to `/dev/stdout` and `/dev/stderr`, so the logs go to `docker logs` and the container's logging driver. Nothing accumulates inside the container, and there is nothing to rotate there.

---

## Access Log Formats

A [**`log_format`**](https://nginx.org/en/docs/http/ngx_http_log_module.html#log_format) is a name and a string of variables. It is defined once in the `http` block and used by any number of `access_log` directives. If you name no format, Nginx uses the built-in `combined` format, which is the same as `main` above without the last field.

A line in that format looks like this:

```text
127.0.0.1 - - [15/Jan/2028:10:37:21 +0000] "GET /missing?x=1 HTTP/1.1" 404 153 "-" "curl/8.14.1"
```

It tells you the client address, the time, the request line, the status, the response size, the referring page, and the browser. It does not tell you how long the request took, which backend handled it, or anything that lets you find the same request in your application's logs.

### Fields Worth Adding

| Variable | Records |
|----------|---------|
| `$request_time` | Seconds from the first byte read from the client to the last byte sent, with millisecond resolution |
| `$upstream_response_time` | Seconds spent receiving the response from the backend |
| `$upstream_connect_time` | Seconds spent establishing the connection to the backend |
| `$upstream_header_time` | Seconds until the backend's response headers arrived |
| `$upstream_addr` | Which backend server handled the request |
| `$upstream_status` | The status the backend returned, which can differ from what the client got |
| `$upstream_cache_status` | `HIT`, `MISS`, and so on, when proxy caching is on |
| `$request_id` | A random 32-character ID that Nginx generates for each request |
| `$host` | The site that was requested, for a log shared by several sites |
| `$request_length` | Bytes received from the client, including the body |
| `$ssl_protocol`, `$ssl_cipher` | The TLS version and cipher that were negotiated |

A format built from those:

```nginx
log_format timed '$remote_addr [$time_local] "$request" $status $body_bytes_sent '
                 'rt=$request_time uht=$upstream_header_time '
                 'urt=$upstream_response_time us=$upstream_status '
                 'ua=$upstream_addr id=$request_id';
```

Naming each field (`rt=`, `urt=`) costs a few bytes per line and saves you from counting columns later. Other guides in this section define a shorter format with the same name. Two formats cannot share a name, so keep one.

Here is what it recorded for three requests through a proxy:

```text
127.0.0.1 [15/Jan/2028:10:39:47 +0000] "GET /slow/ HTTP/1.1" 200 15 rt=0.701 uht=0.401 urt=0.701 us=200 ua=127.0.0.1:9003 id=8bdb6d761cbe742fdcc7f5a2cca9017f
127.0.0.1 [15/Jan/2028:10:39:28 +0000] "GET /app/x HTTP/1.1" 200 4 rt=0.001 uht=-, 0.000 urt=0.000, 0.000 us=502, 200 ua=127.0.0.1:9009, 127.0.0.1:9001 id=ec9be2269af4ffd10e1c90ccf49bae66
127.0.0.1 [15/Jan/2028:10:39:28 +0000] "GET /nope HTTP/1.1" 404 153 rt=0.000 uht=- urt=- us=- ua=- id=ab72cc1d984c00bc69d100426e2eaa25
```

Each line shows something the default format hides:

- **The first** took 0.7 seconds, and all of it was the backend. Headers arrived after 0.4 seconds and the body took the rest. Nginx added nothing.
- **The second** has two values in each upstream field. Nginx tried `127.0.0.1:9009`, got a failure, and retried on `127.0.0.1:9001`, which answered. The client saw a normal 200 and never knew. Without these fields, neither would you.
- **The third** never went to a backend, so the upstream fields are `-`.

When `$request_time` is much larger than `$upstream_response_time`, the time usually went to the client side: a slow upload, or a slow connection receiving the response. It can also be Nginx itself, such as a `limit_req` delay.

### Request IDs

`$request_id` becomes useful when you pass it along. Send it to the backend, and have the application write it in its own logs:

```nginx
location /app/ {
    proxy_set_header X-Request-ID $request_id;
    add_header X-Request-ID $request_id always;
    proxy_pass http://app/;
}
```

Now one ID finds the request in the Nginx access log and in the application log, and the `add_header` line gives it to the client too, so a user can quote it in a bug report. An `add_header` in a location replaces any that the location would inherit from the `server` block, so repeat those here if you set security headers there.

### JSON Logs

If the logs are headed to a log system such as Loki, Elasticsearch, or a cloud logging service, write them as JSON and skip writing parsers. The `escape=json` parameter makes Nginx escape quotes and backslashes in variable values so the output is always valid:

```nginx
log_format json escape=json '{'
    '"time":"$time_iso8601",'
    '"remote_addr":"$remote_addr",'
    '"request_id":"$request_id",'
    '"method":"$request_method",'
    '"uri":"$request_uri",'
    '"status":$status,'
    '"bytes":$body_bytes_sent,'
    '"request_time":$request_time,'
    '"upstream_time":"$upstream_response_time",'
    '"user_agent":"$http_user_agent"'
'}';
```

```json
{"time":"2028-01-15T10:37:21+00:00","remote_addr":"127.0.0.1","request_id":"5d92abab3a7c2693117d9074e72877bd","method":"GET","uri":"/missing?x=1","status":404,"bytes":153,"request_time":0.000,"upstream_time":"","user_agent":"agent \"quoted\" \\ back"}
```

Two details in that format matter:

- **Quote anything that can be empty or a list.** `$status`, `$body_bytes_sent`, and `$request_time` are a single number for any normal request, so they can go unquoted and arrive as numbers. `$upstream_response_time` is empty for a request with no backend and `0.000, 0.000` after a retry. Unquoted, either one produces a line that is not valid JSON.
- **Without `escape=json`, a quote in a header breaks the line.** The default escaping writes `"` as `\x22`, which is safe in a plain log and not valid inside a JSON string.

---

## Controlling What Gets Logged

[**`access_log`**](https://nginx.org/en/docs/http/ngx_http_log_module.html#access_log) can appear in the `http`, `server`, and `location` blocks. A block that sets its own does not inherit the ones above it. Several `access_log` lines at the same level all apply, so one request can be written to more than one file.

```nginx
server {
    access_log /var/log/nginx/shop.access.log timed;
    access_log /var/log/nginx/shop.json.log json;

    location = /healthz {
        access_log off;
        return 200 "ok\n";
    }
}
```

`access_log off` on a health check endpoint is the most common use. A load balancer that checks every two seconds writes 43,200 lines a day that nobody will read.

### Logging Only Some Requests

The `if=` parameter writes the line only when a variable is neither empty nor `0`. Combine it with `map` to keep a small file of failures next to the full log:

```nginx
map $status $is_error {
    ~^[23]  0;
    default 1;
}

server {
    access_log /var/log/nginx/access.log timed;
    access_log /var/log/nginx/errors-only.log timed if=$is_error;
}
```

The `map` goes in the `http` block. Requests that end in a 2xx or 3xx status set `$is_error` to `0` and are skipped in the second file. Everything else is written to both, including a WebSocket upgrade's `101`. Add `~^1 0;` to the map if you serve WebSockets.

### Buffering

By default Nginx writes each line as the request finishes. On a busy server that is a lot of small writes. A buffer collects lines in memory and writes them together:

```nginx
access_log /var/log/nginx/access.log timed buffer=32k flush=5s;
```

Lines are written when the buffer fills or after 5 seconds, whichever comes first. In a test, three requests left the file at 0 bytes, and all three lines appeared six seconds later.

That delay is the cost. `tail -f` runs behind, and lines still in the buffer are lost if the server loses power. Do not buffer a log you watch live while debugging.

### Sending Logs to syslog

Both logs can go to a syslog server instead of, or as well as, a file:

```nginx
access_log syslog:server=127.0.0.1:514,tag=nginx,severity=info timed;
error_log  syslog:server=127.0.0.1:514,tag=nginx_error warn;
```

Messages are sent over UDP unless the server is a `unix:` socket path, so delivery is not guaranteed. A log agent that reads the file and ships it, as described in [Log Management](../Linux Essentials/log-management.md), is more reliable than this when you cannot afford to lose lines.

### One File per Site

The file name can contain variables, which gives every virtual host its own log from a single line:

```nginx
access_log /var/log/nginx/sites/$host.log timed;
open_log_file_cache max=100 inactive=1m valid=30s;
```

It comes with three conditions, and a test run hit two of them before it worked:

1. **The worker user must be able to create files in the directory.** With a fixed name, the master process opens the file as root. With a variable, a worker opens it for each write, as the `nginx` user. The first attempt failed with `open() "/var/log/nginx/sites/localhost.log" failed (13: Permission denied)`.
2. **The request's `root` directory must exist**, even for a proxied location that never uses it. Otherwise Nginx logs `testing "/etc/nginx/html" existence failed` and writes nothing.
3. **Without `open_log_file_cache`, the file is opened and closed for every request.** Buffering is also not available. With the cache, a file stays open for up to the `valid` time, so after a rotation Nginx can keep writing to the renamed file for that long.

`$host` comes from the client. Nginx rejects a `Host` header that contains a slash with a 400 before anything is logged, so it cannot be used to write outside the directory, but anyone can still create one small file per made-up host name. Use a variable you control, such as `$server_name`, when the server is reachable from the internet.

---

## The Error Log

[**`error_log`**](https://nginx.org/en/docs/ngx_core_module.html#error_log) takes a file and a minimum level. Messages at that level and above are written.

| Level | What you see | When to use it |
|-------|--------------|----------------|
| `emerg`, `alert`, `crit` | Nginx cannot start, or cannot do something basic such as open a log file | Never as the setting. You would miss ordinary errors |
| `error` | A request failed: file not found, backend refused, upstream timed out | The default when you give no level |
| `warn` | Something worked but deserves a look: a response buffered to disk, a backend temporarily disabled | A good production setting |
| `notice` | Worker processes starting and stopping, reloads, signals | What the nginx.org packages ship with |
| `info` | Clients closing connections, and other routine events | Short investigations |
| `debug` | Every step of processing every request | One client at a time. See below |

It can be set at the top level, and again in `http`, `server`, and `location` blocks to send one site's errors to its own file.

### Reading an Error Line

```text
2028/01/15 10:39:28 [error] 29#29: *1 connect() failed (111: Connection refused) while connecting to upstream, client: 127.0.0.1, server: , request: "GET /app/x HTTP/1.1", upstream: "http://127.0.0.1:9009/x", host: "localhost"
```

| Part | Meaning |
|------|---------|
| `[error]` | The level |
| `29#29` | Process ID and thread ID of the worker |
| `*1` | Connection number. Every line for the same connection carries it, so `grep '\*1 '` collects them |
| `connect() failed (111: Connection refused)` | What went wrong, with the operating system's error |
| `while connecting to upstream` | What Nginx was doing at the time |
| `client`, `request`, `upstream`, `host` | Which request, and which backend address |

The messages you will meet most often:

| Message | Usual cause |
|---------|-------------|
| `connect() failed (111: Connection refused) while connecting to upstream` | The backend is not running, or is listening on a different address or port |
| `upstream timed out (110: Connection timed out) while reading response header from upstream` | The backend took longer than `proxy_read_timeout` |
| `no live upstreams while connecting to upstream` | Every server in the `upstream` block has been marked failed |
| `upstream server temporarily disabled` | One server failed and is being skipped for `fail_timeout`. Logged at `warn` |
| `open() "..." failed (2: No such file or directory)` | A request for a file that does not exist. Mostly scanners and missing favicons |
| `open() "..." failed (13: Permission denied)` | The worker user cannot read the file or pass through one of its parent directories |
| `client intended to send too large body` | The upload is bigger than `client_max_body_size` |
| `access forbidden by rule` | A `deny` directive matched |

Missing-file errors can drown out the rest. `log_not_found off;` in a location stops Nginx from logging them there, which is reasonable for `/favicon.ico` and nowhere else. The 404 still appears in the access log.

### Debug Logging

The `debug` level records every step Nginx takes: each header read, each location tested, each phase run. It needs a binary built with `--with-debug`. Check with `nginx -V 2>&1 | grep -o with-debug`. The nginx.org packages and the official image include a second binary, `nginx-debug`, for this.

A single request for a static file produced 113 debug lines in a test, so never turn it on for everyone. [`debug_connection`](https://nginx.org/en/docs/ngx_core_module.html#debug_connection) limits it to the clients you name and leaves the level alone for the rest:

```nginx
error_log /var/log/nginx/error.log warn;

events {
    debug_connection 203.0.113.50;
    debug_connection 10.0.0.0/24;
}
```

Use your own address, reproduce the problem, and take the directive out again. If you leave it in and run the ordinary binary, Nginx still starts, and logs `"debug_connection" is ignored, you need to rebuild nginx using --with-debug option` at `warn`.

---

## Log Rotation

Nginx never rotates its own logs. It keeps appending to the same file until something moves the file away and tells Nginx to open a new one. On most servers that something is [**`logrotate`**](https://github.com/logrotate/logrotate), and the Nginx packages install a configuration for it.

```code-walkthrough
title: The logrotate Configuration for Nginx
description: The file the nginx.org package installs as /etc/logrotate.d/nginx. Distribution packages differ slightly in the numbers.
language: text
code: |
  /var/log/nginx/*.log {
      daily
      missingok
      rotate 52
      compress
      delaycompress
      notifempty
      create 640 nginx adm
      sharedscripts
      postrotate
          if [ -f /run/nginx.pid ]; then
              kill -USR1 `cat /run/nginx.pid`
          fi
      endscript
  }
annotations:
  - line: 1
    text: "Which files to rotate. A log you write somewhere else, such as a per-site directory, is not covered until you add its path here."
  - line: 2
    text: "Rotate once a day. logrotate itself is started daily by a systemd timer or cron job, so this cannot be more often without changing that too."
  - line: 4
    text: "Keep 52 old files and delete the oldest. With daily rotation that is 52 days. Set it from how far back you need to look and how much disk you have."
  - line: 5
    text: "Compress rotated files with gzip. Access logs usually shrink to a tenth of their size or less."
  - line: 6
    text: "Leave the most recent rotated file uncompressed until the next run. Nginx may still be writing to it for a moment after the rename, and yesterday's log is the one you read most."
  - line: 7
    text: "Skip the rotation when the file is empty."
  - line: 8
    text: "After renaming the old file, create a new empty one with this mode, owner, and group. Mode 640 keeps the log away from ordinary users, and the adm group is how administrators read it without sudo."
  - line: 9
    text: "Run the postrotate script once for all matching files, not once per file."
  - line: 12
    text: "The step that matters. USR1 tells the Nginx master process to reopen its log files. Without it, Nginx keeps writing to the renamed file."
```

That last step is where rotation goes wrong. Renaming a file does not change where an open file handle points. Until Nginx reopens its logs, new lines keep going into `access.log.1`, and the new `access.log` stays empty.

```terminal
title: Rotating a Log by Hand
description: A running server that writes to /var/log/nginx/lab-main.log, which holds three requests so far.
steps:
  - command: "mv /var/log/nginx/lab-main.log /var/log/nginx/lab-main.log.1"
    output: ""
    narration: "This is what logrotate does first: rename the file. Nginx is not told."
  - command: "curl -s -o /dev/null localhost/a; ls /var/log/nginx/ | grep lab-main; wc -l < /var/log/nginx/lab-main.log.1"
    output: |
      lab-main.log.1
      4
    narration: "A new request went into the renamed file, which now has four lines. No new lab-main.log exists. Nginx is still holding the old file open."
  - command: "nginx -s reopen"
    output: ""
    narration: "nginx -s reopen sends USR1 to the master process, the same signal the logrotate script sends with kill. It prints nothing when it works. A notice line goes to the error log."
  - command: "curl -s -o /dev/null localhost/b; ls /var/log/nginx/ | grep lab-main; wc -l < /var/log/nginx/lab-main.log"
    output: |
      lab-main.log
      lab-main.log.1
      1
    narration: "Nginx created a new lab-main.log, and the next request went there. No request was lost and no connection was dropped."
```

Check a configuration before relying on it. `logrotate -d` prints what would happen without doing it, and `logrotate -f` forces a rotation now:

```bash
sudo logrotate -d /etc/logrotate.d/nginx
sudo logrotate -f /etc/logrotate.d/nginx
ls -l /var/log/nginx/
```

After the forced run, each log should have a `.1` file beside it, and the new files should grow when you send a request. If the `.1` file is the one growing, the `postrotate` step failed, and a common cause is a PID file somewhere other than `/run/nginx.pid`.

!!! warning "Do not use copytruncate for Nginx"
    `copytruncate` copies the log and then empties the original, for programs that cannot reopen their files. Lines written between the copy and the truncation are lost, and Nginx does not need it. Use `create` with the `USR1` signal.

---

## Answering Questions from the Logs

A log that is only read during an outage is being wasted. These commands answer the usual questions in a few seconds.

For the default `combined` format, where fields are separated by spaces, [**`awk`**](https://www.gnu.org/software/gawk/manual/gawk.html) can count by column, as covered in [Text Processing](../Linux Essentials/text-processing.md#awk). Field 1 is the client address, 7 is the path, and 9 is the status:

```bash
# Requests per status code
awk '{print $9}' /var/log/nginx/access.log | sort | uniq -c | sort -rn

# The ten busiest client addresses
awk '{print $1}' /var/log/nginx/access.log | sort | uniq -c | sort -rn | head -10

# Every request that ended in a 5xx
awk '$9 >= 500 {print $4, $7, $9}' /var/log/nginx/access.log
```

The first one, on a small test log:

```text
     10 200
      2 400
      1 502
      1 404
```

Column numbers change with the format, which is the reason to label fields. With `rt=` in the line, the slowest requests can be found without knowing the position:

```bash
awk '{for (i = 1; i <= NF; i++) if ($i ~ /^rt=/) {sub("rt=", "", $i); print $i, $5}}' \
    /var/log/nginx/access.log | sort -rn | head -10
```

JSON logs are easier still. [**`jq`**](https://jqlang.org/) reads the field names directly:

```bash
# Failed requests, grouped by status and path
jq -r 'select(.status >= 400) | [.status, .uri] | @tsv' /var/log/nginx/access.json.log \
    | sort | uniq -c | sort -rn

# Average request time
jq -s 'map(.request_time) | add / length' /var/log/nginx/access.json.log
```

```text
      2 502	/app/x
      1 404	/nope
      1 404	/favicon.ico
```

### Watching Live

`tail -f` follows a log as it is written, and a filter keeps it readable:

```bash
tail -f /var/log/nginx/access.log | awk '$9 >= 400'
tail -f /var/log/nginx/error.log
```

Use `tail -F` with a capital F if the watch needs to survive a rotation. It notices when the file is replaced and follows the new one.

For more than a filter, [**GoAccess**](https://goaccess.io/) reads an access log and shows a live dashboard in the terminal: requests per hour, top paths, status codes, slowest requests, visitors.

```bash
# Debian and Ubuntu. Other distributions package it under the same name
sudo apt install goaccess
goaccess /var/log/nginx/access.log --log-format=COMBINED
goaccess /var/log/nginx/access.log --log-format=COMBINED -o /tmp/report.html
```

The second form writes a single HTML file you can open in a browser. `COMBINED` matches the default Nginx format. A custom format needs a matching `--log-format` string, described in the GoAccess manual.

---

## Metrics

Logs describe individual requests. **Metrics** are numbers sampled over time: how many connections are open right now, how many requests per second. They are cheap to store for months and are what graphs and alerts are built from.

### stub_status

Open source Nginx has one built-in source of metrics, the `stub_status` module. It is compiled into the nginx.org packages and the official image.

```nginx
server {
    listen 127.0.0.1:8080;

    location = /status {
        stub_status;
        access_log off;
        allow 127.0.0.1;
        deny all;
    }
}
```

```text
Active connections: 1
server accepts handled requests
 42 42 42
Reading: 0 Writing: 1 Waiting: 0
```

[Performance Tuning](performance-tuning.md) explains each number. In short: three counters since startup (connections accepted, connections handled, requests) and the current state of open connections. Keep the page private. It is not secret, but it tells a stranger how busy you are.

### Exporting to Prometheus

[**Prometheus**](https://prometheus.io/docs/introduction/overview/) collects metrics by fetching a text page from each thing it monitors, every few seconds. Nginx does not produce that format itself. The [**nginx-prometheus-exporter**](https://github.com/nginx/nginx-prometheus-exporter), maintained by the Nginx team, is a small program that reads `stub_status` and republishes it on port 9113.

```mermaid
flowchart LR
    A[Nginx stub_status] -->|read on each scrape| B[Exporter :9113]
    B -->|scraped every 15s| C[Prometheus]
    C --> D[Grafana dashboards]
    C --> E[Alert rules]
```

Run the exporter next to Nginx and point it at the status page:

```bash
docker run -d --name mon-exporter -p 9113:9113 \
    nginx/nginx-prometheus-exporter:1.5 \
    --nginx.scrape-uri=http://nginx-host:8080/status
```

The address must be one the exporter can reach. That means the `listen` address of the status server as well as its `allow` list: the example above listens only on `127.0.0.1`, which an exporter in a container or on another host cannot reach. Remove the container with `docker rm -f mon-exporter` when you are done. Then tell Prometheus about it in `prometheus.yml`:

```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: nginx
    static_configs:
      - targets: ['exporter-host:9113']
```

```terminal
title: From stub_status to a Query
description: Nginx, the exporter, and Prometheus are running. The server has handled 42 requests so far.
steps:
  - command: "curl -s exporter-host:9113/metrics | grep '^nginx' | grep -v build_info"
    output: |
      nginx_connections_accepted 42
      nginx_connections_active 1
      nginx_connections_handled 42
      nginx_connections_reading 0
      nginx_connections_waiting 0
      nginx_connections_writing 1
      nginx_http_requests_total 42
      nginx_up 1
    narration: "The exporter's whole output for Nginx: the seven stub_status numbers under Prometheus names, plus nginx_up. Each fetch of this page makes the exporter read the status page once."
  - command: "curl -s -G prometheus-host:9090/api/v1/query --data-urlencode 'query=nginx_up' | jq -c '.data.result[0] | [.metric.job, .value[1]]'"
    output: '["nginx","1"]'
    narration: "Prometheus has scraped the exporter and stored the value. nginx_up is 1 when the exporter's last read of the status page worked."
  - command: "docker stop mon-nginx > /dev/null; curl -s exporter-host:9113/metrics | grep '^nginx' | grep -v build_info"
    output: "nginx_up 0"
    narration: "With Nginx stopped, the exporter still answers, but nginx_up is 0 and the other metrics are gone. An alert on nginx_up == 0 catches a dead server."
```

### Queries and Alerts

The counters only ever go up, so the useful form is their rate of change:

| Question | PromQL |
|----------|--------|
| Requests per second | `rate(nginx_http_requests_total[5m])` |
| Connections open now | `nginx_connections_active` |
| Idle keepalive connections | `nginx_connections_waiting` |
| Connections dropped at a limit | `rate(nginx_connections_accepted[5m]) - rate(nginx_connections_handled[5m])` |
| Is Nginx answering | `nginx_up` |

A starting set of alerts:

| Alert when | Why |
|------------|-----|
| `nginx_up == 0` for 1 minute | Nginx is down, or the status page is unreachable |
| The scrape target itself is down (`up{job="nginx"} == 0`) | The exporter died. Without this, a dead exporter looks like silence |
| Dropped connections above 0 | `worker_connections` has been reached. A file descriptor limit does not show here. It appears in the error log as `accept4() failed (24: Too many open files)` |
| Request rate far outside its usual range | A traffic spike, an attack, or a sudden absence of users |

For graphs, add Prometheus to [**Grafana**](https://grafana.com/docs/grafana/latest/) as a data source: under **Connections**, choose **Data sources**, add **Prometheus**, and enter its URL, such as `http://prometheus-host:9090`. The exporter's repository has a ready-made dashboard as a JSON file in its `grafana/` directory. Import it under **Dashboards**, **New**, **Import**, and pick the data source you just added. It graphs the request rate, the connection states, and `nginx_up`.

### What stub_status Cannot Tell You

Look at the list of metrics again. There are no status codes, no response times, and nothing per site or per path. `stub_status` cannot tell you that half your requests are returning 500.

That information is in the access log, and there are three common ways to turn it into metrics:

- **Have the log system do it.** If JSON logs already go to Loki or Elasticsearch, both can graph and alert on status codes and request times.
- **Run a log-reading exporter.** Tools such as `mtail` or the Grok exporter tail the access log and publish counters and histograms for Prometheus.
- **Use a third-party module.** The VTS module adds per-server and per-upstream metrics to open source Nginx, at the cost of compiling it in. NGINX Plus has an equivalent API built in.

Whichever you choose, the two numbers worth having are the rate of 5xx responses and a high percentile of `$request_time`. Those are what your users feel.

---

## Interactive Quizzes

```quiz
question: "An access log line shows rt=4.812 and urt=0.045 for a file upload. Where did the time go?"
type: multiple-choice
options:
  - text: "The backend was slow to respond"
    feedback: "The backend took 0.045 seconds. urt is the time spent on the backend's response."
  - text: "Receiving the request from the client"
    correct: true
    feedback: "Correct! $request_time starts at the first byte from the client and ends at the last byte sent back. The backend accounts for 0.045 seconds, so nearly all of the 4.8 seconds was the client uploading over a slow connection."
  - text: "Nginx was waiting for a free worker"
    feedback: "Nginx does not queue requests for workers in a way that shows up here. The gap between the two timers is time spent talking to the client."
  - text: "Writing the log line to disk"
    feedback: "The log line is written after the request finishes and is not part of $request_time."
```

```quiz
question: "After logrotate runs, access.log is empty and access.log.1 keeps growing. What happened?"
type: multiple-choice
options:
  - text: "The create line has the wrong owner, so Nginx cannot write the new file"
    feedback: "A permission problem would show as an error in the error log, and nothing would grow. Here Nginx is writing successfully, to the old file."
  - text: "Nginx was never told to reopen its logs, so it is still writing to the renamed file"
    correct: true
    feedback: "Correct! Renaming a file does not affect a process that has it open. The postrotate step must send USR1 to the master process, and it did not. A wrong PID file path in the script is a common cause."
  - text: "delaycompress is keeping the old file active"
    feedback: "delaycompress only postpones compression. It does not decide which file Nginx writes to."
  - text: "The access log is buffered and has not flushed yet"
    feedback: "A buffer delays lines by a few seconds. It would not send them to a different file."
```

```quiz
question: "A dashboard built on nginx-prometheus-exporter shows a normal request rate and nginx_up at 1. Users report that most pages return 500. Why did monitoring miss it?"
type: multiple-choice
options:
  - text: "The scrape interval is too long to catch errors"
    feedback: "A shorter interval would not help. The data is not there to scrape."
  - text: "stub_status counts requests but has no status codes, so failed requests look the same as successful ones"
    correct: true
    feedback: "Correct! The exporter publishes connection counts and a request counter. A 500 is still a handled request. Error rates have to come from the access log or a module that tracks status codes."
  - text: "nginx_up should have dropped to 0"
    feedback: "nginx_up only says whether the status page could be read. Nginx is running and answering, so it stays at 1."
  - text: "Prometheus drops metrics when the error rate is high"
    feedback: "Prometheus stores whatever it scrapes. It has no knowledge of the application's error rate."
```

````exercise
title: Find the Slow Backend
difficulty: intermediate
scenario: |
  A site is proxied to two application servers in an `upstream` block. Users report that some pages take several seconds, but not every time. The access log uses the default format, so it shows nothing about timing or which server answered.

  1. Write a `log_format` named `diag` that adds the total request time, the backend's response time, the backend address, and the backend status to the client address, time, request line, and status. Label each added field.
  2. Use it for the site's access log, and stop the `/healthz` location from being logged.
  3. Write a command that lists the ten slowest requests from that log, with the backend address beside each.
  4. The site's logs are in `/var/log/nginx/sites/`, which the packaged logrotate configuration does not cover. Write a logrotate file that rotates them daily, keeps 14 old copies, compressed, and tells Nginx to reopen its logs.
hints:
  - "The variables are $request_time, $upstream_response_time, $upstream_addr, and $upstream_status."
  - "Labels such as rt= and ua= let a command find a field by name instead of by column number."
  - "awk can loop over the fields of a line and pick out the ones that start with a label."
  - "The signal that makes Nginx reopen its log files is USR1, sent to the process whose ID is in /run/nginx.pid."
solution: |
  ```nginx
  # 1. In the http block
  log_format diag '$remote_addr [$time_local] "$request" $status '
                  'rt=$request_time urt=$upstream_response_time '
                  'ua=$upstream_addr us=$upstream_status';

  # 2. In the server block
  access_log /var/log/nginx/sites/shop.access.log diag;

  location = /healthz {
      access_log off;
      return 200 "ok\n";
  }
  ```

  ```bash
  # 3. Ten slowest requests, with the backend that served each
  awk '{rt = ""; ua = ""
        for (i = 1; i <= NF; i++) {
            if ($i ~ /^rt=/) rt = substr($i, 4)
            if ($i ~ /^ua=/) ua = substr($i, 4)
        }
        print rt, ua, $5}' /var/log/nginx/sites/shop.access.log | sort -rn | head -10
  ```

  ```text
  # 4. /etc/logrotate.d/nginx-sites
  /var/log/nginx/sites/*.log {
      daily
      rotate 14
      missingok
      notifempty
      compress
      delaycompress
      create 0640 nginx adm
      sharedscripts
      postrotate
          if [ -f /run/nginx.pid ]; then
              kill -USR1 "$(cat /run/nginx.pid)"
          fi
      endscript
  }
  ```

  **The format** labels every added field. If one backend address keeps appearing beside the large `rt` values, that server is the slow one. If `rt` is large and `urt` is small, the backend is fine and the time is most likely going to the client connection.

  **The command** finds `rt=` and `ua=` by name, so it keeps working if you add fields later. `$5` is the request path in this format. On a request that Nginx retried, `ua=` holds a list, and the command shows only the first server that was tried.

  **The logrotate file** is separate from the packaged one so a package upgrade does not overwrite it. The `if` form matters: a bare `[ -f ... ] && kill` returns a failure when Nginx is stopped, and logrotate reports the script as failed. Test it with `sudo logrotate -d /etc/logrotate.d/nginx-sites`, then force one run with `-f` and confirm that the new file is the one that grows.
````

---

## Further Reading

- [ngx_http_log_module](https://nginx.org/en/docs/http/ngx_http_log_module.html) - `access_log`, `log_format`, and `open_log_file_cache` reference
- [Nginx variable index](https://nginx.org/en/docs/varindex.html) - every variable you can put in a log format
- [Configuring Logging](https://docs.nginx.com/nginx/admin-guide/monitoring/logging/) - the Nginx admin guide on both logs
- [A debugging log](https://nginx.org/en/docs/debugging_log.html) - debug builds, `debug_connection`, and logging to memory
- [logrotate manual](https://man7.org/linux/man-pages/man8/logrotate.8.html) - every directive, with examples
- [nginx-prometheus-exporter](https://github.com/nginx/nginx-prometheus-exporter) - flags, metrics list, and the Grafana dashboard
- [Prometheus Alerting Rules](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/) - how to write the alerts sketched above
- [GoAccess Manual](https://goaccess.io/man) - custom log formats and real-time HTML reports

---

**Previous:** [Performance Tuning](performance-tuning.md) | [Back to Index](README.md)
