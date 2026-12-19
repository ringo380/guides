---
description: "Python networking from sockets up: TCP clients and servers, urllib, retries with requests, httpx, concurrent requests with asyncio, an API command-line tool, and a signed webhook receiver."
difficulty: intermediate
time_estimate: "55 min"
prerequisites:
  - files-and-apis
  - error-handling-and-debugging
learning_outcomes:
  - "Write TCP clients and servers with the socket and socketserver modules and frame messages correctly"
  - "Choose between urllib, requests, and httpx, and configure timeouts and retries on each"
  - "Run many HTTP requests concurrently with asyncio and httpx without overloading the server"
  - "Build a command-line API client with useful exit codes and a webhook receiver that verifies signatures"
tags:
  - python
  - programming
  - networking
  - http
  - asyncio
---
# Networking and HTTP

**Version:** 0.1
**Year:** 2026

---

## Copyright Notice

Copyright (c) 2025-2026 Ryan Thomas Robson / Robworks Software LLC. Licensed under [CC BY-NC-ND 4.0](../../LICENSE-CONTENT). You may share this material for non-commercial purposes with attribution, but you may not distribute modified versions.

---

[Working with Files and APIs](files-and-apis.md) showed how to call a REST API with `requests`: GET and POST, headers, sessions, a first pagination loop, and the three exceptions to catch. That is enough for a script that makes a handful of calls to a healthy service.

This guide covers what comes before and after that. It starts underneath HTTP, with the sockets every network library is built on, so that timeouts, refused connections, and half-read responses stop being mysterious. Then it moves up: retries and pagination, [**`httpx`**](https://www.python-httpx.org/) as an alternative to `requests`, running hundreds of requests at once with `asyncio`, a command-line tool for an API, and a server that receives webhooks safely.

The examples were run on Python 3.13 on Linux with `requests` 2.34 and `httpx` 0.28. Operating system error text such as `[Errno 111] Connection refused` is the Linux wording. macOS and Windows raise the same exception classes with different numbers and messages, which is one more reason to catch the class and not match on the text. One behavior differs: Windows can take a couple of seconds to report a refused connection, so with a short timeout you may see `TimeoutError` where Linux reports `ConnectionRefusedError`.

---

## The Layers Under an HTTP Request

One call to `requests.get()` passes through several layers, and each one is a Python module you can use directly:

```mermaid
flowchart TD
    A["Your script"] --> B["HTTP client (requests, httpx, urllib)"]
    B --> C["TLS (ssl module)"]
    C --> D["TCP socket (socket module)"]
    D --> E["Kernel network stack"]
```

A failure can come from any layer, and the exception tells you which. A name that does not resolve and a refused connection come from the socket layer. A certificate problem comes from TLS. A `404` comes from HTTP, after everything below it worked.

---

## Sockets

A **socket** is one end of a network connection. The [**`socket`**](https://docs.python.org/3/library/socket.html) module is a thin wrapper around the operating system's socket calls, and a TCP socket gives you a reliable, ordered stream of bytes in each direction. It does not give you messages, text, or any structure. Those are your job, or the job of a protocol like HTTP.

### A Server to Practice Against

You need something to connect to. The [**`socketserver`**](https://docs.python.org/3/library/socketserver.html) module handles the accept loop for you. This server reads lines and sends each one back in upper case. Save it as `upper_server.py` and leave it running in a second terminal:

```python
import socketserver


class UpperHandler(socketserver.StreamRequestHandler):
    def handle(self):
        for line in self.rfile:
            self.wfile.write(line.upper())


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    with Server(("127.0.0.1", 9000), UpperHandler) as server:
        server.serve_forever()
```

One `UpperHandler` is created per connection. `StreamRequestHandler` wraps the connection in two file objects, `self.rfile` for reading and `self.wfile` for writing, so the handler can loop over lines as if the client were a file. The loop ends when the client closes the connection. `ThreadingTCPServer` runs each handler in its own thread, so one slow client does not block the others.

The address `127.0.0.1` means the server only accepts connections from the same machine. Binding to `0.0.0.0` accepts them from every network the machine is on, which you should only do on purpose.

`allow_reuse_address = True` matters when you restart the server. Without it, a restart shortly after a client was connected can fail with `OSError: [Errno 98] Address already in use`, because the kernel keeps the old connection's address reserved for a short time after it closes.

### A TCP Client

`socket.create_connection()` resolves the host name, opens a TCP connection, and returns a connected socket:

```python
import socket

with socket.create_connection(("127.0.0.1", 9000), timeout=5) as sock:
    sock.sendall(b"hello\n")
    print(sock.recv(1024))
```

```text
b'HELLO\n'
```

Three details in those four lines matter:

- **Sockets carry bytes, not strings.** Encode text before sending (`"hello\n".encode()`) and decode what you receive.
- **Use `sendall()`, not `send()`.** `send()` may transmit only part of your data and returns how many bytes it took. `sendall()` keeps going until everything is sent or an error occurs.
- **The `with` block closes the socket.** An unclosed socket holds a file descriptor and leaves the other end waiting.

### recv Returns What Has Arrived

The argument to `recv(1024)` is a maximum, not a request for 1024 bytes. `recv` returns as soon as *some* data is available, and TCP does not preserve the boundaries of the sender's writes. This script uses `socket.socketpair()`, which returns two sockets already connected to each other, to show a sender that writes one logical message in two parts:

```python
import socket
import threading
import time


def sender(conn):
    conn.sendall(b"status=ok;")
    time.sleep(0.2)
    conn.sendall(b"load=0.42\n")
    conn.close()


a, b = socket.socketpair()
threading.Thread(target=sender, args=(a,)).start()
print(b.recv(1024))
print(b.recv(1024))
print(b.recv(1024))
```

```text
b'status=ok;'
b'load=0.42\n'
b''
```

The first `recv` returned half a message. Code that calls `recv` once and parses the result works on a fast local network and breaks on a slow one. The third call shows the other rule: **an empty bytes object means the peer closed the connection**. It is the only end-of-stream signal you get, and a loop that ignores it spins forever.

Because TCP is a stream, both sides have to agree on where a message ends. That agreement is called **framing**, and there are two common choices:

| Framing | How it works | Used by |
|---------|-------------|---------|
| Delimiter | Each message ends with a marker such as `\n` | SMTP, Redis, HTTP headers |
| Length prefix | Each message starts with its size in bytes | TLS records, HTTP bodies (`Content-Length`), most binary protocols |

For newline-delimited protocols, let Python do the buffering. `sock.makefile()` wraps the socket in a file object whose `readline()` keeps calling `recv` until a full line has arrived:

```python
with socket.create_connection(("127.0.0.1", 9000), timeout=5) as sock:
    with sock.makefile("rb") as reader:
        sock.sendall(b"first\nsecond\n")
        print(reader.readline())
        print(reader.readline())
```

```text
b'FIRST\n'
b'SECOND\n'
```

Length-prefixed framing needs a loop of your own, and the first exercise at the end of this guide builds one.

### Timeouts and Failures

A socket has no timeout unless you give it one. With no timeout, `recv` on a connection whose other end has gone silent waits forever, and your script hangs with no error to report.

The `timeout=5` passed to `create_connection()` applies to the connection attempt and stays on the socket for every later `recv` and `sendall`. Change it at any point with `sock.settimeout(seconds)`.

Every socket failure is an `OSError`, and the subclass says what happened:

| Exception | Meaning | Usual cause |
|-----------|---------|-------------|
| `socket.gaierror` | The host name did not resolve | Typo in the name, DNS outage |
| `ConnectionRefusedError` | The host answered and rejected the connection | Nothing is listening on that port |
| `TimeoutError` | No answer within the timeout | Firewall dropping packets, host down, server overloaded |
| `ConnectionResetError` | The peer closed the connection abruptly | Server crashed or restarted mid-conversation |

```python
import socket

for target in [("127.0.0.1", 9), ("no-such-host.invalid", 80), ("192.0.2.1", 80)]:
    try:
        socket.create_connection(target, timeout=2).close()
    except OSError as err:
        print(f"{target[0]}: {type(err).__name__}: {err}")
```

```text
127.0.0.1: ConnectionRefusedError: [Errno 111] Connection refused
no-such-host.invalid: gaierror: [Errno -2] Name or service not known
192.0.2.1: TimeoutError: timed out
```

A refusal is fast, because the remote kernel replies immediately. A timeout is slow by definition, and it is the failure that needs a limit. `192.0.2.1` is an address reserved for documentation that never answers, so the third attempt waits the full two seconds. [Error Handling and Debugging](error-handling-and-debugging.md) covers where these classes sit in the exception hierarchy.

### Names and TLS

`create_connection()` hides two steps you sometimes need to see. The first is name resolution. `socket.getaddrinfo("example.com", 443)` returns every address the name resolves to, IPv4 and IPv6, and `create_connection()` tries them in order until one connects. When a service works from one machine and not another, printing that list on both is a quick way to find a stale DNS record.

The second is encryption. The [**`ssl`**](https://docs.python.org/3/library/ssl.html) module wraps a connected socket in TLS:

```python
import socket
import ssl

context = ssl.create_default_context()
with socket.create_connection(("example.com", 443), timeout=5) as raw:
    with context.wrap_socket(raw, server_hostname="example.com") as tls:
        print(tls.version())
```

```text
TLSv1.3
```

`ssl.create_default_context()` verifies the server's certificate against the system's trusted authorities and checks that it matches `server_hostname`. A failure raises `ssl.SSLError`, which is also an `OSError`. Always start from the default context. Code that disables verification to "make the error go away" has removed the only thing that proves you are talking to the right server. The [TLS/SSL Fundamentals](../../Security/tls-ssl-fundamentals.md) guide explains what is being verified.

---

## HTTP Is Text on a Socket

HTTP/1.x is a text protocol layered on a TCP connection: the client sends a request line, headers, and a blank line, and the server answers in the same shape. The standard library can serve it with [**`http.server`**](https://docs.python.org/3/library/http.server.html), which builds on `socketserver`.

The rest of this guide needs an API to call, and a public one would make the examples depend on someone else's uptime. Save this as `practice_api.py` and leave it running. It serves a small host inventory with pagination, a slow endpoint, an endpoint that fails two calls out of three, and a redirect:

```python
import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

HOSTS = ["web1", "web2", "web3", "db1", "db2", "cache1", "queue1"]
PAGE_SIZE = 3
flaky_calls = 0


class API(BaseHTTPRequestHandler):
    def reply(self, status, payload, headers=()):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        global flaky_calls
        url = urlsplit(self.path)
        if url.path == "/hosts":
            page = int(parse_qs(url.query).get("page", ["1"])[0])
            start = (page - 1) * PAGE_SIZE
            more = start + PAGE_SIZE < len(HOSTS)
            self.reply(200, {"items": HOSTS[start:start + PAGE_SIZE],
                             "next": page + 1 if more else None})
        elif url.path.startswith("/hosts/"):
            name = url.path.removeprefix("/hosts/")
            if name not in HOSTS:
                self.reply(404, {"error": f"no such host: {name}"})
                return
            time.sleep(0.5)
            status = "degraded" if name == "db2" else "ok"
            self.reply(200, {"name": name, "status": status})
        elif url.path == "/flaky":
            flaky_calls += 1
            if flaky_calls % 3:
                self.reply(503, {"error": "try again"}, [("Retry-After", "1")])
            else:
                self.reply(200, {"calls": flaky_calls})
        elif url.path == "/old-hosts":
            self.reply(301, {}, [("Location", "/hosts")])
        else:
            self.reply(404, {"error": "not found"})


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 8000), API) as server:
        server.serve_forever()
```

The structure is the same as the upper-case server. `BaseHTTPRequestHandler` parses the request line and headers, then calls the method named after the HTTP verb: `do_GET`, `do_POST`, and so on. A response is a status, headers, a blank line (`end_headers()`), and the body written to `self.wfile`. The `Content-Length` header is the length-prefix framing from the previous section: it tells the client how many body bytes to read.

Now send it a request by hand, with nothing but a socket:

```python
import socket

with socket.create_connection(("127.0.0.1", 8000), timeout=5) as sock:
    sock.sendall(b"GET /hosts HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
    data = b""
    while chunk := sock.recv(4096):
        data += chunk
print(data.decode())
```

```text
HTTP/1.0 200 OK
Server: BaseHTTP/0.6 Python/3.13.5
Date: Tue, 18 Jan 2028 15:04:05 GMT
Content-Type: application/json
Content-Length: 46

{"items": ["web1", "web2", "web3"], "next": 2}
```

That is a complete HTTP exchange. Lines end with `\r\n`, a blank line separates headers from the body, and with HTTP/1.0 the server closes the connection when it is done, which is why the `recv` loop can read until it gets `b""`. Everything an HTTP library adds (connection reuse, redirects, compression, TLS, JSON decoding) is built on this.

!!! warning "http.server is for development"
    The Python documentation states that `http.server` is not recommended for production because it only implements basic security checks. Use it for practice servers, tests, and tools bound to `127.0.0.1`. For anything reachable from a network, put a real application server behind a reverse proxy such as [Nginx](../../Nginx/reverse-proxy-load-balancing.md).

The same module has a command-line mode that serves a directory of files, which is handy for moving a file between machines or giving a script something to fetch. With no `--bind` option it listens on every network interface, so anyone who can reach the machine can browse the directory. Bind to `127.0.0.1` unless you mean to share it:

```command-builder
base: python3 -m http.server
description: Serve a directory over HTTP for quick tests and file transfers
options:
  - flag: ""
    type: text
    label: "Port"
    placeholder: "8000"
    explanation: "The port to listen on. The default is 8000. Ports below 1024 need root."
  - flag: ""
    type: select
    label: "Listen on"
    explanation: "--bind restricts the server to one address. 127.0.0.1 and ::1 accept connections from this machine only."
    choices:
      - ["--bind 127.0.0.1", "This machine only (127.0.0.1)"]
      - ["", "All interfaces (the default)"]
      - ["--bind ::1", "This machine only, IPv6"]
  - flag: "--directory"
    type: text
    label: "Directory to serve"
    placeholder: "/srv/files"
    explanation: "Serve this directory instead of the current one. Every file under it is readable by clients, including dotfiles."
  - flag: ""
    type: select
    label: "Protocol"
    explanation: "HTTP/1.1 lets clients reuse one connection for many requests. The --protocol option needs Python 3.11 or newer."
    choices:
      - ["", "HTTP/1.0 (the default)"]
      - ["--protocol HTTP/1.1", "HTTP/1.1"]
```

---

## HTTP with Only the Standard Library

Sometimes you cannot install packages: a minimal container, a locked-down server, a script that must run with whatever Python is present. [**`urllib.request`**](https://docs.python.org/3/library/urllib.request.html) is always there.

```python
import json
import urllib.error
import urllib.request

request = urllib.request.Request(
    "http://127.0.0.1:8000/hosts?page=3",
    headers={"Accept": "application/json"},
)
try:
    with urllib.request.urlopen(request, timeout=5) as response:
        print(response.status, json.load(response))
except urllib.error.HTTPError as err:
    print(f"server said {err.code}: {err.read().decode()}")
except urllib.error.URLError as err:
    print(f"could not connect: {err.reason}")
```

```text
200 {'items': ['queue1'], 'next': None}
```

It behaves differently from `requests` in ways that matter:

- **A 4xx or 5xx status raises `HTTPError`** without you asking. The exception object is also the response, so `err.code` and `err.read()` give you the status and the error body.
- **Connection failures raise `URLError`**, with the underlying `OSError` in `err.reason`. `HTTPError` is a subclass of `URLError`, so catch it first.
- **A read that times out raises a plain `TimeoutError`**, not a `URLError`. Catch `OSError` if you want one clause for every network failure, because both `URLError` and `TimeoutError` inherit from it.
- **There is no default timeout**, the same as raw sockets. Always pass one.

To send JSON, encode it yourself and pass `data=json.dumps(payload).encode()`, a `Content-Type` header, and `method="POST"` to `Request`. That extra work is why most code uses a third-party client when it can.

---

## requests Beyond the Basics

The earlier guide set `timeout=10` on every call. That single number hides two different limits, and you can set them separately with a tuple:

```python
response = requests.get(url, timeout=(3, 10))   # (connect, read)
```

The **connect timeout** is how long to wait for the TCP connection. A healthy server on a working network answers in milliseconds, so keep it short. The **read timeout** is the longest gap between bytes from the server, not a limit on the whole response. A large download that keeps trickling in never trips it.

### Retries with Backoff

Networks drop packets and services restart. A request that fails once often succeeds a second later, so production clients retry. A bare retry loop makes an outage worse, because every client hammers the struggling server at once. The fix is **backoff**: wait longer after each failure.

`requests` gets this from `urllib3`, the library underneath it. Describe the policy with a `Retry` object and attach it to a session:

```python
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

retry = Retry(total=4, backoff_factor=0.5, status_forcelist=[502, 503, 504])
adapter = HTTPAdapter(max_retries=retry)

session = requests.Session()
session.mount("http://", adapter)
session.mount("https://", adapter)

response = session.get("http://127.0.0.1:8000/flaky", timeout=(3, 10))
print(response.status_code, response.json())
```

```text
200 {'calls': 3}
```

The practice API answered `503` twice and the session retried without any loop in your code. A plain `requests.get()` to the same URL returns the first `503` and stops. The settings mean:

- **`total=4`** allows four retries after the first attempt. When they run out, `requests` raises `RetryError` for bad statuses or `ConnectionError` for connection failures.
- **`backoff_factor=0.5`** sets the delays. With `urllib3` 2.x the first retry is immediate and the following ones wait 1, 2, and 4 seconds, doubling each time.
- **`status_forcelist`** names the response codes worth retrying. `502`, `503`, and `504` mean a gateway or the service is temporarily unavailable. Do not add `400` or `404`: the same request will get the same answer.
- **A `Retry-After` header wins.** The practice API sends `Retry-After: 1`, and `urllib3` waits that long in place of its own backoff.

By default, a bad status or a failure while reading the response is retried only for **idempotent** methods (`GET`, `HEAD`, `PUT`, `DELETE`, `OPTIONS`, `TRACE`), because repeating them is safe. `POST` is left out on purpose. A connection that could not be established at all is retried for every method, since the server never saw the request. If a `POST` that creates an order times out, the order may already exist, and a blind retry creates a second one.

!!! tip "Budget for the worst case"
    Retries multiply your timeouts. Four retries of a request with a 10 second read timeout, plus backoff, can keep a script waiting for about a minute before it gives up. Pick `total` and the timeouts together, based on how long the caller can wait.

### Pagination

An API with many records returns them a page at a time, and the response tells you how to get the next page. The practice API uses a `next` field holding a page number, or `null` on the last page. The earlier guide collected every page into a list inside the loop. A generator hides the paging from the rest of your code and hands out items as they arrive:

```python
def all_hosts(session, base_url):
    page = 1
    while page is not None:
        response = session.get(f"{base_url}/hosts", params={"page": page}, timeout=(3, 10))
        response.raise_for_status()
        data = response.json()
        yield from data["items"]
        page = data["next"]


print(list(all_hosts(session, "http://127.0.0.1:8000")))
```

```text
['web1', 'web2', 'web3', 'db1', 'db2', 'cache1', 'queue1']
```

Real APIs signal the next page in different ways: a full URL in the body, a cursor token to send back, or a `Link` header (which `requests` parses into `response.links`). The loop keeps the same shape. Follow whatever the response gives you until it gives you nothing, and never build page URLs by guessing how many pages exist.

### Large Responses

`response.content` and `response.json()` read the whole body into memory. For a large download, pass `stream=True` and write it out in pieces:

```python
with session.get(url, stream=True, timeout=(3, 30)) as response:
    response.raise_for_status()
    with open("backup.tar.gz", "wb") as f:
        for chunk in response.iter_content(chunk_size=64 * 1024):
            f.write(chunk)
```

The `with` block matters here. A streamed response holds its connection open until the body is fully read or the response is closed.

---

## httpx

`httpx` is a newer HTTP client with an interface close to `requests`. Install it with `pip install httpx`. There are three reasons to choose it: it has both a synchronous and an `async` API with the same method names, it can speak HTTP/2 (`pip install 'httpx[http2]'` and `http2=True`), and its defaults are stricter.

```python
import httpx

timeout = httpx.Timeout(10.0, connect=3.0)
with httpx.Client(base_url="http://127.0.0.1:8000", timeout=timeout) as client:
    response = client.get("/hosts", params={"page": 2})
    response.raise_for_status()
    print(response.json())
```

```text
{'items': ['db1', 'db2', 'cache1'], 'next': 3}
```

`httpx.Client` plays the role of `requests.Session`: it keeps connections open between calls and carries shared settings. `base_url` lets every call use a path, which keeps the host name in one place.

If you know `requests`, most of your habits transfer. These are the differences that will surprise you:

| Behavior | `requests` | `httpx` |
|----------|-----------|---------|
| Default timeout | None, waits forever | 5 seconds |
| Redirects | Followed | Not followed unless `follow_redirects=True` |
| Reusable client | `requests.Session()` | `httpx.Client()` |
| Catch-all exception | `requests.RequestException` | `httpx.HTTPError` |
| Could not get a response | `ConnectionError`, `Timeout` | `httpx.RequestError` (includes `ConnectError`, `TimeoutException`) |
| `raise_for_status()` failed | `requests.HTTPError` | `httpx.HTTPStatusError` |

The redirect difference is easy to miss, because nothing fails. You get a `301` response with an empty body where you expected data:

```python
with httpx.Client(base_url="http://127.0.0.1:8000") as client:
    response = client.get("/old-hosts")
    print(response.status_code, response.headers["location"])

    response = client.get("/old-hosts", follow_redirects=True)
    print(response.status_code, response.url, [r.status_code for r in response.history])
```

```text
301 /hosts
200 http://127.0.0.1:8000/hosts [301]
```

Error handling splits into the same two cases as `requests`. Either no response arrived, or one arrived with a bad status:

```python
try:
    response = client.get("/hosts/nope")
    response.raise_for_status()
except httpx.HTTPStatusError as err:
    print(f"{err.response.status_code} from {err.request.url}: {err.response.json()}")
except httpx.RequestError as err:
    print(f"request to {err.request.url} failed: {type(err).__name__}")
```

```text
404 from http://127.0.0.1:8000/hosts/nope: {'error': 'no such host: nope'}
```

Print the exception's type for a `RequestError`, not only its message. A `ConnectError` carries the operating system's text (`[Errno 111] Connection refused`), but a timeout's message can be an empty string.

For retries, `httpx.HTTPTransport(retries=2)` passed as `Client(transport=...)` retries failed *connections* only. It does not retry `503` responses. For status-based retries with backoff, write a small loop around the call or use a retry library such as `tenacity`.

---

## Concurrent Requests

Checking 200 hosts one at a time, at half a second each, takes 100 seconds. Almost all of that time is spent waiting for the network, and a program can wait on many sockets at once. Python gives you two ways to do it.

### asyncio

[**`asyncio`**](https://docs.python.org/3/library/asyncio.html) runs many tasks on one thread. A function defined with `async def` is a **coroutine**. Inside it, `await` marks a point where the function is waiting for I/O and something else can run. `asyncio.run()` starts the event loop that switches between them.

`httpx.AsyncClient` has the same methods as `httpx.Client`, and each one is awaited:

```python
import asyncio
import time

import httpx

HOSTS = ["web1", "web2", "web3", "db1", "db2", "cache1"]


async def status(client, name):
    response = await client.get(f"/hosts/{name}")
    response.raise_for_status()
    return response.json()["status"]


async def main():
    async with httpx.AsyncClient(base_url="http://127.0.0.1:8000") as client:
        start = time.perf_counter()
        results = await asyncio.gather(*(status(client, name) for name in HOSTS))
        elapsed = time.perf_counter() - start
    for name, state in zip(HOSTS, results):
        print(f"{name:8} {state}")
    print(f"{len(HOSTS)} hosts in {elapsed:.1f}s")


asyncio.run(main())
```

```text
web1     ok
web2     ok
web3     ok
db1      ok
db2      degraded
cache1   ok
6 hosts in 0.6s
```

Each `/hosts/<name>` request takes half a second on the server. The same six calls in a plain `for` loop with `httpx.Client` took 3.6 seconds on the same machine. Your exact timings will differ, but the shape will not: the concurrent version takes about as long as the slowest single request.

`asyncio.gather()` starts every coroutine and returns their results **in the order you passed them**, not the order they finished. That is why `zip(HOSTS, results)` lines up correctly.

Create one `AsyncClient` and share it. A new client per request throws away connection reuse and can exhaust the machine's sockets.

### Limit the Concurrency

Nothing in that script limits how many requests run at once. If `HOSTS` had a thousand entries, it would start a thousand requests together. That gets you rate-limited at best, and can take down a small service. An `asyncio.Semaphore` caps how many requests are in flight:

```python
async def limited_status(client, limit, name):
    async with limit:
        return await status(client, name)


async def main():
    limit = asyncio.Semaphore(2)
    async with httpx.AsyncClient(base_url="http://127.0.0.1:8000") as client:
        results = await asyncio.gather(
            *(limited_status(client, limit, name) for name in HOSTS)
        )
```

With a limit of 2, the six half-second requests run in three batches and finish in about 1.6 seconds. `httpx` has a ceiling of its own, 100 open connections per client (`httpx.Limits`), but that is a safety net and not a policy. Requests beyond it wait for a free connection, and fail with `httpx.PoolTimeout` if none frees up in time.

### When One Request Fails

By default, `gather()` raises the first exception it sees, and you lose the results of everything else. For a health check that is the wrong behavior, since one dead host should not hide the status of the others. Pass `return_exceptions=True` to get exceptions back as values:

```python
async def main():
    names = ["web1", "nope", "db2"]
    async with httpx.AsyncClient(base_url="http://127.0.0.1:8000") as client:
        results = await asyncio.gather(
            *(status(client, name) for name in names), return_exceptions=True
        )
    for name, result in zip(names, results):
        if isinstance(result, Exception):
            print(f"{name:8} FAILED: {type(result).__name__}")
        else:
            print(f"{name:8} {result}")
```

```text
web1     ok
nope     FAILED: HTTPStatusError
db2      degraded
```

Python 3.11 added `asyncio.TaskGroup` for the opposite policy. If any task in the group fails, the rest are cancelled and the errors are raised together as an `ExceptionGroup`, which you handle with `except*`. Use it when the results are only useful as a complete set. Python 3.11 also added `async with asyncio.timeout(seconds):`, which puts one deadline on everything inside the block. On Python 3.10 and older, neither exists, and `asyncio.wait_for()` is the way to set a deadline.

!!! danger "One blocking call stops everything"
    The event loop only switches tasks at an `await`. A call that blocks without awaiting, such as `time.sleep()`, `requests.get()`, or a slow database driver, freezes every task until it returns. Six `requests.get()` calls inside coroutines run under `gather()` took 3.0 seconds in testing, six half-second waits back to back: as slow as a plain loop, with none of the benefit. Inside `async` code use `await asyncio.sleep()`, an async client, or `await asyncio.to_thread(blocking_function, args)` to push the call onto a worker thread.

### Threads for Synchronous Code

You do not have to rewrite a working `requests` script as `async` to make it concurrent. A thread pool runs ordinary blocking functions in parallel, and threads waiting on the network do not hold each other up:

```python
from concurrent.futures import ThreadPoolExecutor

import requests

HOSTS = ["web1", "web2", "web3", "db1", "db2", "cache1"]


def status_sync(name):
    response = requests.get(f"http://127.0.0.1:8000/hosts/{name}", timeout=(3, 10))
    response.raise_for_status()
    return response.json()["status"]


with ThreadPoolExecutor(max_workers=6) as pool:
    results = list(pool.map(status_sync, HOSTS))
print(results)
```

```text
['ok', 'ok', 'ok', 'ok', 'degraded', 'ok']
```

This also finishes in about half a second. `pool.map()` returns results in input order, and `max_workers` is the concurrency limit. If a call raised, the exception is re-raised when you reach that result.

Threads are the smaller change for existing code and work with any library. `asyncio` scales further, to thousands of connections, and makes cancellation and timeouts across a group of tasks much easier. For a script checking a few dozen hosts, either is fine.

---

## Putting It Together: A Command-Line API Client

`hostctl` is a small command-line tool for the practice API. It lists the inventory, checks the status of named hosts concurrently, and exits with a code that other tools can act on. Save it as `hostctl.py`:

```code-walkthrough
language: python
title: hostctl - an API Client with Subcommands and Exit Codes
code: |
  #!/usr/bin/env python3
  """Query the host inventory API."""
  import argparse
  import asyncio
  import json
  import os
  import sys

  import httpx

  DEFAULT_URL = os.environ.get("HOSTCTL_URL", "http://127.0.0.1:8000")


  def make_client(args, cls):
      headers = {"Accept": "application/json", "User-Agent": "hostctl/0.1"}
      token = os.environ.get("HOSTCTL_TOKEN")
      if token:
          headers["Authorization"] = f"Bearer {token}"
      timeout = httpx.Timeout(args.timeout, connect=3.0)
      return cls(base_url=args.url, headers=headers, timeout=timeout)


  def cmd_list(args):
      hosts, page = [], 1
      with make_client(args, httpx.Client) as client:
          while page is not None:
              r = client.get("/hosts", params={"page": page})
              r.raise_for_status()
              data = r.json()
              hosts += data["items"]
              page = data["next"]
      return [{"name": name} for name in hosts], 0


  async def fetch_status(client, limit, name):
      async with limit:
          r = await client.get(f"/hosts/{name}")
          r.raise_for_status()
          return r.json()


  def cmd_status(args):
      async def run():
          limit = asyncio.Semaphore(args.concurrency)
          async with make_client(args, httpx.AsyncClient) as client:
              jobs = [fetch_status(client, limit, n) for n in args.names]
              return await asyncio.gather(*jobs)

      rows = asyncio.run(run())
      healthy = all(row["status"] == "ok" for row in rows)
      return rows, 0 if healthy else 1


  def fail(message):
      print(f"hostctl: {message}", file=sys.stderr)
      sys.exit(2)


  def main():
      parser = argparse.ArgumentParser(description=__doc__)
      parser.add_argument("--url", default=DEFAULT_URL)
      parser.add_argument("--timeout", type=float, default=10.0)
      parser.add_argument("--json", action="store_true", help="print JSON")
      sub = parser.add_subparsers(dest="command", required=True)
      sub.add_parser("list").set_defaults(func=cmd_list)
      status = sub.add_parser("status")
      status.add_argument("names", nargs="+")
      status.add_argument("--concurrency", type=int, default=5)
      status.set_defaults(func=cmd_status)
      args = parser.parse_args()

      try:
          rows, code = args.func(args)
      except httpx.HTTPStatusError as e:
          fail(f"{e.request.url} returned {e.response.status_code}")
      except httpx.TimeoutException as e:
          fail(f"timed out waiting for {e.request.url}")
      except httpx.RequestError as e:
          fail(f"cannot reach {e.request.url}: {e}")

      if args.json:
          print(json.dumps(rows, indent=2))
      else:
          for row in rows:
              print("  ".join(str(value) for value in row.values()))
      sys.exit(code)


  if __name__ == "__main__":
      main()
annotations:
  - line: 11
    text: "The API address comes from the environment, with a default for local use. The --url option below can still override it for one run."
  - line: 16
    text: "The token is read from an environment variable, never from a command-line option. Arguments are visible to every user in the process list and end up in shell history."
  - line: 19
    text: "A short connect timeout and a user-adjustable limit for everything else. An explicit Timeout replaces httpx's 5 second default."
  - line: 20
    text: "cls is httpx.Client or httpx.AsyncClient. Both take the same arguments, so one function configures the sync and async paths identically."
  - line: 26
    text: "Pagination: keep requesting until the API says there is no next page."
  - line: 36
    text: "The semaphore is acquired before the request and released when the block ends, even if the request raises."
  - line: 45
    text: "One AsyncClient is shared by every request, so connections are reused."
  - line: 47
    text: "gather returns the rows in the order the names were given on the command line, which keeps the output stable between runs."
  - line: 51
    text: "The exit status carries the answer: 0 when every host is ok, 1 when at least one is not. A cron job or CI step can branch on it without parsing output."
  - line: 56
    text: "Errors go to stderr with exit code 2, so 'a host is unhealthy' (1) and 'the tool could not find out' (2) are different results."
  - line: 64
    text: "Subcommands each store their handler function with set_defaults(func=...), so main can call args.func(args) without an if/elif chain."
  - line: 74
    text: "Most specific first. HTTPStatusError means the server answered with an error status."
  - line: 76
    text: "Timeouts get their own clause because their message can be empty. TimeoutException is a subclass of RequestError, so it has to come before it."
  - line: 81
    text: "--json prints machine-readable output for piping into jq or another script. The default is plain columns for people."
```

Run it against the practice API. `echo $?` prints the exit status of the previous command:

```terminal
scenario: "Use hostctl against the practice API and read its exit codes"
steps:
  - command: "python3 hostctl.py list"
    output: "web1\nweb2\nweb3\ndb1\ndb2\ncache1\nqueue1"
    narration: "The list subcommand follows the next field through all three pages of the inventory."
  - command: "python3 hostctl.py status web1 db1; echo $?"
    output: "web1  ok\ndb1  ok\n0"
    narration: "Both hosts are healthy, so the exit status is 0. The two requests ran concurrently."
  - command: "python3 hostctl.py status web1 db2 cache1; echo $?"
    output: "web1  ok\ndb2  degraded\ncache1  ok\n1"
    narration: "db2 reports degraded, so the exit status is 1. Rows come back in the order you asked for them."
  - command: "python3 hostctl.py --json status db2"
    output: "[\n  {\n    \"name\": \"db2\",\n    \"status\": \"degraded\"\n  }\n]"
    narration: "Global options such as --json go before the subcommand. JSON output is what another program should read."
  - command: "python3 hostctl.py status web1 nope; echo $?"
    output: "hostctl: http://127.0.0.1:8000/hosts/nope returned 404\n2"
    narration: "An unknown host is a 404 from the API. The tool reports it on stderr and exits 2, which means it could not answer the question."
  - command: "python3 hostctl.py --url http://127.0.0.1:9 list; echo $?"
    output: "hostctl: cannot reach http://127.0.0.1:9/hosts?page=1: [Errno 111] Connection refused\n2"
    narration: "Nothing listens on port 9, so the connection is refused. One clear line, no traceback, and the same exit code 2."
```

To point it at a real API, change the paths and the JSON field names. The parts that carry over unchanged are the ones that make a tool pleasant to automate: configuration from the environment, explicit timeouts, a concurrency limit, errors on stderr, and exit codes that mean something.

---

## Receiving Webhooks

Everything so far has been a client asking a server for data. A **webhook** reverses the direction: you give a service a URL, and it sends an HTTP `POST` to that URL when something happens. A code host calls it on every push, a payment provider on every charge, a monitoring system on every alert. You stop polling and start listening.

That means running a server on an address other systems can reach, and anything reachable will receive requests you did not ask for. A webhook receiver has four duties:

1. **Verify the sender.** Anyone who learns the URL can post to it. The sender signs each request with a secret you share, and you check the signature before trusting a single byte.
2. **Limit what you read.** Cap the body size before reading it, or one request can fill your memory.
3. **Answer fast.** Senders wait a few seconds and then count the delivery as failed. Acknowledge the request, then do the slow work somewhere else.
4. **Expect duplicates.** A sender that did not see your answer in time sends the event again. Processing the same event twice must be harmless.

### Signatures

The usual scheme is an **HMAC**: a hash computed from the request body and a secret key. The sender puts the result in a header. You compute the same hash with your copy of the secret and compare. Without the secret, nobody can produce a matching value for a body they made up or altered.

Two rules keep the check sound:

- **Sign the raw bytes.** Compute the HMAC over the body exactly as it arrived, before parsing it. JSON that has been decoded and encoded again can differ in spacing or key order, and then the signatures will never match.
- **Compare with `hmac.compare_digest()`.** The `==` operator stops at the first character that differs, so the time it takes leaks how much of a guess was right. `compare_digest` takes the same time wherever the difference is.

### A Receiver

This receiver uses `http.server` again and expects the signature in an `X-Signature-256` header, in the form `sha256=<hex digest>`. Save it as `webhook_receiver.py`:

```python
import hashlib
import hmac
import json
import os
import queue
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SECRET = os.environ["WEBHOOK_SECRET"].encode()
MAX_BODY = 1_000_000
jobs = queue.Queue()


def worker():
    seen = set()
    while True:
        delivery, event = jobs.get()
        if delivery in seen:
            print(f"{delivery}: duplicate, skipped", flush=True)
            continue
        seen.add(delivery)
        print(f"{delivery}: {event['action']} on {event['host']}", flush=True)


class Hook(BaseHTTPRequestHandler):
    def answer(self, status, text):
        body = text.encode() + b"\n"
        self.send_response(status)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != "/hook":
            return self.answer(404, "not found")
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.answer(411, "Content-Length required")
        if not 0 < length <= MAX_BODY:
            return self.answer(413, "body too large or empty")
        body = self.rfile.read(length)

        expected = "sha256=" + hmac.new(SECRET, body, hashlib.sha256).hexdigest()
        given = self.headers.get("X-Signature-256", "")
        if not hmac.compare_digest(expected.encode(), given.encode()):
            return self.answer(401, "bad signature")

        delivery = self.headers.get("X-Delivery-ID")
        try:
            event = json.loads(body)
            event["action"], event["host"]
        except (ValueError, KeyError, TypeError):
            return self.answer(400, "invalid payload")
        if not delivery:
            return self.answer(400, "missing delivery id")
        jobs.put((delivery, event))
        self.answer(202, "accepted")


if __name__ == "__main__":
    threading.Thread(target=worker, daemon=True).start()
    with ThreadingHTTPServer(("127.0.0.1", 8080), Hook) as server:
        server.serve_forever()
```

The order of the checks in `do_POST` is the point of the example:

- **Size first.** `Content-Length` is checked against `MAX_BODY` before anything is read, and `self.rfile.read(length)` reads exactly that many bytes. Calling `read()` with no argument would wait for the client to close the connection.
- **Signature second, over `body` as bytes.** Nothing is parsed until the signature matches. Both values are encoded to bytes before `compare_digest`, because it raises `TypeError` when given strings that contain non-ASCII characters, and an attacker controls the header.
- **Parsing third.** Only now is the body treated as JSON, and a body that is valid JSON but the wrong shape gets a `400`, not a traceback.
- **Work last, and elsewhere.** The handler puts the event on a queue and answers `202 Accepted` immediately. The worker thread processes events one at a time, and it skips any delivery ID it has already seen.

The secret comes from the environment. `os.environ["WEBHOOK_SECRET"]` with square brackets makes the program fail at startup if the variable is missing, which is better than running with an empty key.

Start the receiver in one terminal with `WEBHOOK_SECRET=s3cret-shared-key python3 webhook_receiver.py`. Then act as the sender from another, signing the body with `openssl`:

```terminal
scenario: "Send signed, replayed, and tampered webhooks to the receiver"
steps:
  - command: "body='{\"action\": \"deploy\", \"host\": \"web1\"}'"
    output: ""
    narration: "The exact bytes that will be sent. The signature covers every character, including the spaces."
  - command: "sig=$(printf '%s' \"$body\" | openssl dgst -sha256 -hmac 's3cret-shared-key' | awk '{print $NF}'); echo $sig"
    output: "db08967942a8040ac7a41d01d9535c3cbf14c0001375c47670cf1374f0cf1dbc"
    narration: "openssl computes the HMAC-SHA256 of the body with the shared secret. printf '%s' is used instead of echo so no trailing newline is added to the signed data."
  - command: "curl -s -X POST http://127.0.0.1:8080/hook -H \"X-Signature-256: sha256=$sig\" -H 'X-Delivery-ID: d-1001' -d \"$body\""
    output: "accepted"
    narration: "A correctly signed delivery. The receiver's terminal prints 'd-1001: deploy on web1' when the worker picks it up."
  - command: "curl -s -X POST http://127.0.0.1:8080/hook -H \"X-Signature-256: sha256=$sig\" -H 'X-Delivery-ID: d-1001' -d \"$body\""
    output: "accepted"
    narration: "The same delivery sent again, as a sender does after a timeout. It is acknowledged, and the receiver's terminal prints 'd-1001: duplicate, skipped'. The deploy does not run twice."
  - command: "curl -s -X POST http://127.0.0.1:8080/hook -H \"X-Signature-256: sha256=$sig\" -H 'X-Delivery-ID: d-1002' -d '{\"action\": \"deploy\", \"host\": \"db1\"}'"
    output: "bad signature"
    narration: "The old signature with a different body. The HMAC no longer matches, so the request is rejected with 401 before the JSON is parsed."
  - command: "curl -s -X POST http://127.0.0.1:8080/hook -H 'X-Delivery-ID: d-1003' -d \"$body\""
    output: "bad signature"
    narration: "No signature header at all. The handler compares against an empty string, which never matches."
```

A real deployment needs more than this file. The set of seen delivery IDs lives in memory, so it is lost on restart and grows without limit. Keep the IDs in a database with an expiry time. The queue is in memory too, so an event that was acknowledged but not yet processed disappears if the process dies. And the receiver must be served over HTTPS, normally by putting it behind a reverse proxy that handles TLS, since the signature protects the body from tampering but does not hide it.

Each service documents its own header name and signing format. GitHub sends `X-Hub-Signature-256: sha256=<hex>` computed over the body, the scheme used above. Others, such as Stripe, also sign a timestamp so that a captured request cannot be replayed later. The second exercise below implements that variant.

---

## Check Your Understanding

```quiz
question: "A client sends a 5000 byte message with one sendall() call. The server runs data = conn.recv(8192) once and parses data. It works in testing on localhost and fails intermittently in production. Why?"
type: multiple-choice
options:
  - text: "8192 is too small a buffer for a 5000 byte message"
    feedback: "8192 is larger than 5000. The buffer size is a maximum, and it is not the problem here."
  - text: "recv() returns whatever bytes have arrived so far, which may be only part of the message"
    correct: true
    feedback: "Correct. TCP is a byte stream with no message boundaries. On a real network the message can arrive in several segments, and recv returns as soon as any data is available. The server must loop until it has a complete message, using a delimiter or a length prefix to know when that is."
  - text: "sendall() does not guarantee the data is sent, so the client should call send() in a loop"
    feedback: "It is the other way around. sendall() already loops until every byte is handed to the kernel. send() is the call that can stop early."
  - text: "The server needs to call conn.settimeout() before recv()"
    feedback: "A timeout limits how long recv waits. It does not make recv wait for a complete message."
```

```quiz
question: "You port a script from requests to httpx by replacing requests.get(url) with httpx.get(url). The URL answers with a 301 redirect to its new location. What changes?"
type: multiple-choice
options:
  - text: "Nothing. Both libraries follow the redirect and return the final 200 response."
    feedback: "requests follows redirects by default, but httpx does not."
  - text: "httpx raises httpx.HTTPStatusError for the 301"
    feedback: "httpx only raises for a status when you call raise_for_status(), and no exception is raised automatically for a redirect."
  - text: "httpx returns the 301 response itself, so the script sees an empty or unexpected body"
    correct: true
    feedback: "Correct. httpx does not follow redirects unless you pass follow_redirects=True to the call or the client. The other default that changes is the timeout: requests waits forever, and httpx gives up after 5 seconds."
  - text: "httpx follows the redirect but drops the request headers"
    feedback: "httpx does not follow the redirect at all unless asked to."
```

```quiz
question: "A webhook handler parses the body with json.loads(), then computes the HMAC over json.dumps(event).encode() and compares it to the signature header with ==. Which statement is accurate?"
type: multiple-choice
options:
  - text: "It is correct, because the JSON content is the same before and after parsing"
    feedback: "The content is the same but the bytes may not be. Spacing, key order, and escaping can all change when JSON is decoded and encoded again, and the HMAC is computed over bytes."
  - text: "It has two flaws: the HMAC must be computed over the raw body bytes, and the comparison should use hmac.compare_digest()"
    correct: true
    feedback: "Correct. Re-encoded JSON can differ from what the sender signed, so valid requests get rejected. It also means untrusted input was parsed before it was authenticated. And == can leak timing information about how much of a forged signature was right."
  - text: "The only flaw is using == where hmac.compare_digest() belongs"
    feedback: "That is one flaw. The larger one is signing re-encoded JSON, which may not match the bytes the sender signed."
  - text: "It should use SHA-1, which is faster than SHA-256"
    feedback: "Speed is not the concern. Use the algorithm the sender documents, which for current services is almost always SHA-256."
```

---

## Exercises

```exercise
title: "Length-Prefixed Messages over a Socket"
difficulty: intermediate
scenario: |
  Two of your services exchange binary messages over TCP. Newlines can appear inside a message, so a delimiter will not work. The protocol is **length-prefixed**: each message is sent as a 4-byte unsigned big-endian integer holding the payload size, followed by the payload itself.

  Write `framing.py` with three functions:

  1. `recv_exact(sock, n)` returns exactly `n` bytes, calling `recv` as many times as needed. If the peer closes the connection first, it raises `ConnectionError`.
  2. `send_msg(sock, payload)` sends one framed message.
  3. `recv_msg(sock)` returns the next payload as bytes. It returns `None` if the peer closed the connection cleanly between messages, and raises `ValueError` if the announced length is more than 1,000,000 bytes.

  The `struct` module converts between integers and bytes: `struct.pack("!I", 9)` returns `b'\x00\x00\x00\t'`, and `struct.unpack("!I", data)` returns a one-element tuple.

  Test it with a sender that delivers the stream three bytes at a time with a short pause between writes, so that no single `recv` returns a whole message.
hints:
  - "In recv_exact, keep a bytearray and loop while its length is less than n. Ask recv for only the bytes still missing: sock.recv(n - len(buf))."
  - "An empty result from recv means the peer closed. In recv_exact that is always an error, because you were promised more bytes."
  - "In recv_msg, a clean close shows up as an empty result on the very first recv of a new header. Call sock.recv(4) once yourself, return None if it is empty, and use recv_exact for whatever part of the 4 bytes is still missing."
  - "Check the length against the limit before reading the payload. A corrupt or hostile header could announce 4 GB."
  - "For the test, socket.socketpair() gives two connected sockets. Run the sender in a threading.Thread, and call time.sleep(0.01) after each write so the kernel does not merge the pieces."
solution: |
  ```python
  import socket
  import struct
  import threading
  import time

  MAX_MSG = 1_000_000


  def recv_exact(sock, n):
      buf = bytearray()
      while len(buf) < n:
          chunk = sock.recv(n - len(buf))
          if not chunk:
              raise ConnectionError(f"peer closed after {len(buf)} of {n} bytes")
          buf += chunk
      return bytes(buf)


  def send_msg(sock, payload):
      sock.sendall(struct.pack("!I", len(payload)) + payload)


  def recv_msg(sock):
      first = sock.recv(4)
      if not first:
          return None
      header = first + recv_exact(sock, 4 - len(first))
      (length,) = struct.unpack("!I", header)
      if length > MAX_MSG:
          raise ValueError(f"message of {length} bytes exceeds the limit")
      return recv_exact(sock, length)


  def drip(sock, data):
      for i in range(0, len(data), 3):
          sock.sendall(data[i:i + 3])
          time.sleep(0.01)
      sock.close()


  if __name__ == "__main__":
      messages = [b"status=ok", b"", b"load=0.42"]
      stream = b"".join(struct.pack("!I", len(m)) + m for m in messages)
      a, b = socket.socketpair()
      threading.Thread(target=drip, args=(a, stream)).start()
      while (msg := recv_msg(b)) is not None:
          print(msg)
  ```

  Output:

  ```text
  b'status=ok'
  b''
  b'load=0.42'
  ```

  The receiver gets three complete messages even though the bytes arrived in pieces of three. The empty message in the middle is why `recv_msg` returns `None` for end of stream and not `b""`: a zero-length payload is valid, and the caller has to be able to tell the two apart.

  If the sender dies partway through a message, `recv_exact` reports how far it got, for example `peer closed after 3 of 10 bytes`. That is far easier to debug than a parser failing later on truncated data.
```

```exercise
title: "Verify a Timestamped Webhook Signature"
difficulty: intermediate
scenario: |
  A plain body signature has a weakness: anyone who captures one valid request can send it again next week and it will still verify. Your payment provider prevents that by signing a timestamp along with the body. Each request carries a header like this:

  ```text
  X-Signature: t=1836000000,v1=f0d9fd272cb93f811894452851ba03af11a124412b93fa3f3acde0de5bec0dea
  ```

  `t` is the Unix time the request was signed. `v1` is the hex HMAC-SHA256, using the shared secret, of the timestamp, a literal `.`, and the raw body, joined as bytes (for example `1836000000.{"action": ...}`).

  Write `verify(header, body, secret, now=None)` in `signature.py`. `body` and `secret` are bytes. It returns `True` only when the header is well formed, the signature matches, and the timestamp is within 300 seconds of `now`. It returns `False` for everything else and never raises, whatever the header contains. When `now` is `None`, use the current time. The parameter exists so the function can be tested without waiting.

  The header above is valid for the secret `s3cret-shared-key` and the body `{"action": "deploy", "host": "web1"}`.
hints:
  - "Parse the header by splitting on commas, then splitting each part on the first '='. dict() over those pairs gives you fields['t'] and fields['v1']."
  - "A malformed header fails in predictable ways: a part with no '=' makes dict() raise ValueError, a missing field raises KeyError, and int() on a non-number raises ValueError. Catch those and return False."
  - "Build the signed bytes as f'{timestamp}.'.encode() + body. Do not decode the body."
  - "Use abs(now - timestamp) so a timestamp from the future is rejected as well as one from the past."
  - "Encode both hex strings to bytes before hmac.compare_digest. The header is attacker-controlled and may contain non-ASCII characters, which make compare_digest raise TypeError on strings. Encode the header value inside the try block: a failed encode raises UnicodeEncodeError, which is a ValueError."
  - "Convert now to an int before subtracting. Python integers have no size limit, so even an absurdly long timestamp in the header cannot make the arithmetic fail."
solution: |
  ```python
  import hashlib
  import hmac
  import time

  TOLERANCE = 300


  def verify(header, body, secret, now=None):
      try:
          fields = dict(part.split("=", 1) for part in header.split(","))
          timestamp = int(fields["t"])
          given = fields["v1"].encode()
      except (ValueError, KeyError):
          return False
      now = int(time.time() if now is None else now)
      if abs(now - timestamp) > TOLERANCE:
          return False
      signed = f"{timestamp}.".encode() + body
      expected = hmac.new(secret, signed, hashlib.sha256).hexdigest()
      return hmac.compare_digest(expected.encode(), given)


  if __name__ == "__main__":
      secret = b"s3cret-shared-key"
      body = b'{"action": "deploy", "host": "web1"}'
      header = ("t=1836000000,v1="
                "f0d9fd272cb93f811894452851ba03af11a124412b93fa3f3acde0de5bec0dea")

      print(verify(header, body, secret, now=1836000010))
      print(verify(header, body, secret, now=1836003600))
      print(verify(header, body.replace(b"web1", b"db1"), secret, now=1836000010))
      print(verify(header.replace("t=1836000000", "t=1836003590"), body, secret,
                   now=1836003600))
      print(verify("garbage", body, secret, now=1836000010))
  ```

  Output:

  ```text
  True
  False
  False
  False
  False
  ```

  The first call is a fresh, untouched request. The second is the same request replayed an hour later, rejected by the timestamp check. The third has an altered body.

  The fourth is the interesting one. An attacker replaying the old request edits `t` to a current time so it passes the age check. That fails too, because the timestamp is part of the signed data, and changing it changes the HMAC the receiver computes. Signing the timestamp is what makes the age check trustworthy.

  The tolerance exists because the sender's clock and yours are never exactly in step, and delivery takes time. Five minutes is a common choice. It also means the receiver's own clock must be kept accurate, usually with NTP.
```

---

## Further Reading

- [Socket Programming HOWTO](https://docs.python.org/3/howto/sockets.html) - the official introduction to sockets, including why recv and send work the way they do
- [socket module documentation](https://docs.python.org/3/library/socket.html) - every function, option, and exception
- [Requests: Advanced Usage](https://requests.readthedocs.io/en/latest/user/advanced/) - sessions, transport adapters, streaming, and timeouts
- [urllib3 Retry reference](https://urllib3.readthedocs.io/en/stable/reference/urllib3.util.html#urllib3.util.Retry) - every retry and backoff option
- [HTTPX documentation](https://www.python-httpx.org/) - including the compatibility guide for moving from requests
- [asyncio documentation](https://docs.python.org/3/library/asyncio.html) - coroutines, tasks, task groups, and timeouts
- [hmac module documentation](https://docs.python.org/3/library/hmac.html) - computing and comparing message authentication codes
- [Working with Files and APIs](files-and-apis.md) - the requests basics this guide builds on

---

**Previous:** [Regular Expressions](regular-expressions.md) | [Back to Index](README.md)
