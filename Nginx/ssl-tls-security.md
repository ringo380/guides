---
description: "Run HTTPS on Nginx with confidence: certificates and renewal, protocol settings, a safe HSTS rollout, OCSP stapling today, security headers, rate limiting, and access control."
difficulty: intermediate
time_estimate: "50 min"
prerequisites:
  - fundamentals
  - configuration
learning_outcomes:
  - "Build an HTTPS server that redirects HTTP, refuses unknown host names, and allows only modern TLS versions"
  - "Roll out HSTS and a Content Security Policy in stages without locking users out"
  - "Predict how rate, burst, nodelay, and delay treat a spike of requests, and test a limit before enforcing it"
  - "Restrict sensitive locations by address, password, or both"
tags:
  - nginx
  - tls
  - security
  - rate-limiting
  - https
---
# Nginx SSL/TLS and Security

The [Nginx Configuration](configuration.md) guide showed a working HTTPS server block. This guide covers what it takes to run one in production: getting and renewing certificates, choosing protocol settings, turning on HSTS without regret, sending security headers from every location, and limiting abusive clients.

For how TLS itself works, see [TLS/SSL Fundamentals](../Security/tls-ssl-fundamentals.md). For ACME, Certbot, and private certificate authorities in depth, see [Certificate Management](../Security/certificate-management.md).

The examples were tested on Nginx 1.30. Where a directive is newer than the Nginx your distribution ships, the text gives the version that introduced it. Check yours with `nginx -v`.

---

## A Baseline HTTPS Server

A secure setup needs three server blocks, not one. The first answers plain HTTP, the second catches HTTPS requests for names you do not serve, and the third is your site.

```nginx
# http context
server_tokens off;

ssl_protocols TLSv1.2 TLSv1.3;
ssl_prefer_server_ciphers off;
ssl_session_cache shared:SSL:10m;
ssl_session_timeout 1d;
ssl_session_tickets off;

# 1. Plain HTTP: answer certificate challenges, redirect everything else
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;

    location /.well-known/acme-challenge/ {
        root /var/www/acme;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}

# 2. HTTPS for a name you do not serve: refuse the handshake
server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    ssl_reject_handshake on;
}

# 3. Your site
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name example.com www.example.com;

    ssl_certificate     /etc/letsencrypt/live/example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;

    root /var/www/example.com;
}
```

**The HTTP block** exists for two reasons. Certificate authorities check domain ownership over port 80, so the challenge path must stay reachable without a redirect loop. Everything else gets a permanent redirect to the same host and path on HTTPS.

**The catch-all block** uses [**`ssl_reject_handshake`**](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_reject_handshake) (Nginx 1.19.4 and later). Without it, a request for any unknown name, or for the server's bare IP address, gets the certificate of whichever HTTPS server block comes first. That leaks one of your host names to every scanner. With it, Nginx ends the handshake and the client sees an error:

```text
curl: (35) TLS connect error: error:0A000458:SSL routines::tlsv1 unrecognized name
```

The block needs no certificate of its own.

**The protocol settings** apply to every server because they sit in the `http` context:

| Directive | What it does |
|-----------|--------------|
| `ssl_protocols TLSv1.2 TLSv1.3` | Refuses TLS 1.0 and 1.1. This has been the default only since Nginx 1.27.3, and older packages still allow the old versions, so set it explicitly. |
| `ssl_prefer_server_ciphers off` | Lets the client choose among the ciphers you allow. Every cipher in a modern list is strong, and the client knows whether it has hardware AES. |
| `ssl_session_cache shared:SSL:10m` | Lets returning clients skip the full handshake. The cache is shared by all worker processes, and 10 MB holds about 40,000 sessions. |
| `ssl_session_tickets off` | Turns off session tickets. Before Nginx 1.23.2 the ticket key was never rotated, and a long-lived key weakens forward secrecy for TLS 1.2 clients. From 1.23.2, a shared session cache rotates the key automatically, so tickets are safe to leave on there. |
| `server_tokens off` | Removes the version number from the `Server` header and from error pages. |

This baseline leaves `ssl_ciphers` unset. TLS 1.3 ciphers are all strong and are not controlled by that directive. For TLS 1.2, use the list from the [Mozilla SSL Configuration Generator](https://ssl-config.mozilla.org/) "Intermediate" profile, which is the list shown in the [Configuration guide](configuration.md#ssltls-termination).

```code-walkthrough
title: The Three Server Blocks
description: Each block handles one kind of request. Together they leave no path that serves your site without TLS or under the wrong name.
language: nginx
code: |
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_session_cache shared:SSL:10m;
  ssl_session_tickets off;

  server {
      listen 80 default_server;
      server_name _;

      location /.well-known/acme-challenge/ {
          root /var/www/acme;
      }
      location / {
          return 301 https://$host$request_uri;
      }
  }

  server {
      listen 443 ssl default_server;
      ssl_reject_handshake on;
  }

  server {
      listen 443 ssl;
      http2 on;
      server_name example.com www.example.com;

      ssl_certificate     /etc/letsencrypt/live/example.com/fullchain.pem;
      ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;
  }
annotations:
  - line: 1
    text: "Set in the http context, so every server block inherits it. A client that offers only TLS 1.0 or 1.1 cannot connect."
  - line: 3
    text: "Returning clients resume from the shared cache on the line above. Before Nginx 1.23.2 the ticket key was never rotated, so off is the safe setting on any version."
  - line: 6
    text: "default_server makes this block answer port 80 for every host name, including ones you forgot to list."
  - line: 9
    text: "The certificate authority fetches a token from this path over plain HTTP. It is the longest matching prefix, so it wins over the redirect below."
  - line: 13
    text: "Everything else moves to HTTPS. $host keeps the name the client asked for, and $request_uri keeps the path and query string."
  - line: 19
    text: "A request for an unknown name, or for the bare IP address, ends here with a TLS alert. No certificate is sent, so no host name leaks."
  - line: 24
    text: "Its own directive since Nginx 1.25.1. On older versions, write 'listen 443 ssl http2;' instead."
  - line: 27
    text: "Always fullchain.pem, which holds your certificate and the intermediate. With cert.pem alone, browsers may cope but curl and API clients fail."
```

```quiz
question: "A scanner connects to your server's IP address on port 443 without sending a host name. The only HTTPS server block is for example.com. What happens?"
type: multiple-choice
options:
  - text: "Nginx closes the connection because no server_name matches"
    feedback: "Nginx always picks a server block. With no match, it uses the default for that port, which is the first one defined unless another is marked default_server."
  - text: "Nginx completes the handshake with the example.com certificate"
    correct: true
    feedback: "Correct! The example.com block is the default for port 443, so its certificate is sent, and the scanner learns the host name. A separate default_server block with ssl_reject_handshake on prevents this."
  - text: "Nginx redirects the scanner to https://example.com/"
    feedback: "A redirect is an HTTP response, and HTTP only starts after the TLS handshake. The certificate has already been sent by then."
  - text: "Nginx answers with a self-signed certificate"
    feedback: "Nginx never creates certificates. It can only send one that a server block names with ssl_certificate."
```

---

## Certificates and Renewal

[**Let's Encrypt**](https://letsencrypt.org/) issues free certificates to anyone who can prove control of a domain. [**Certbot**](https://certbot.eff.org/) is the usual client. Its `--nginx` mode edits your configuration for you. The **webroot** mode is a better fit once you maintain the configuration yourself, because Certbot only writes a file and never touches Nginx:

```bash
sudo mkdir -p /var/www/acme

sudo certbot certonly --webroot -w /var/www/acme \
  -d example.com -d www.example.com \
  --deploy-hook "systemctl reload nginx"
```

Certbot writes a token under `/var/www/acme/.well-known/acme-challenge/`, and Let's Encrypt fetches it through the `location` in the port 80 server block. Port 80 must be reachable from the internet for this to work.

Nginx reads certificate files only when it starts or reloads. The `--deploy-hook` is saved with the certificate and runs after each successful renewal, so the new certificate goes live without you. Test the whole path once:

```bash
sudo certbot renew --dry-run
```

Automatic renewal is no longer optional. Let's Encrypt certificates have lasted 90 days, and that is shrinking: the default becomes 64 days on February 10, 2027, and 45 days on February 16, 2028. Certbot's timer already checks twice a day, so a working setup needs no changes. A setup that depends on someone remembering will fail more often.

!!! tip "Monitor expiry anyway"
    Renewal can fail without any noise: a firewall change closes port 80, or a DNS record moves. Alert on certificates with less than two weeks left. [Certificate Management](../Security/certificate-management.md#monitoring-certificate-expiration) has a script for it.

---

## HSTS

A redirect from HTTP protects nobody on a hostile network, because the first request still travels in the clear and can be intercepted. **HTTP Strict Transport Security** closes that gap. Once a browser has seen the header over HTTPS, it refuses to use plain HTTP for that host until `max-age` runs out:

```nginx
add_header Strict-Transport-Security "max-age=63072000" always;
```

HSTS is easy to turn on and slow to turn off. If any part of the site stops working over HTTPS, visitors who have the policy cannot reach it, and you cannot reach into their browsers to fix it. Raise `max-age` in stages, and wait out each stage before the next:

| Stage | Header value | Lasts |
|-------|--------------|-------|
| 1 | `max-age=300` | 5 minutes |
| 2 | `max-age=604800` | 1 week |
| 3 | `max-age=2592000` | 1 month |
| 4 | `max-age=63072000` | 2 years |

Two optional parts raise the stakes further:

- **`includeSubDomains`** applies the policy to every subdomain. Add it only when all of them serve HTTPS, including internal tools and anything a vendor hosts under your name.
- **`preload`** asks browsers to ship your domain in their built-in HSTS list, which protects even the first visit. The [preload list](https://hstspreload.org/) requires `max-age` of at least one year, `includeSubDomains`, the word `preload` in the header, and a redirect from HTTP. Removal takes months to reach users, so treat it as permanent.

To back out, send `max-age=0` over HTTPS. Each browser drops the policy the next time it visits. This does not remove a domain from the preload list.

Send the header only from HTTPS server blocks. Browsers ignore it over plain HTTP.

```quiz
question: "You enable HSTS with max-age=63072000 and includeSubDomains. A week later you learn that billing.example.com, run by a vendor, only supports HTTP. What can you do for visitors who already have the policy?"
type: multiple-choice
options:
  - text: "Remove the header. Browsers will notice it is gone and allow HTTP again."
    feedback: "A missing header changes nothing. The browser keeps the policy it stored until max-age runs out, which is two years here."
  - text: "Send max-age=0 from example.com, and get the vendor to support HTTPS, because users who do not return will keep the policy"
    correct: true
    feedback: "Correct! max-age=0 clears the policy, but only for browsers that visit example.com again over HTTPS. Everyone else stays locked out of the HTTP-only subdomain until it supports HTTPS. This is why you raise max-age in stages."
  - text: "Add a redirect from https://billing.example.com to http://billing.example.com"
    feedback: "The browser rewrites that URL back to HTTPS before sending anything, so this produces a redirect loop."
  - text: "Nothing is needed. includeSubDomains only covers subdomains served by the same Nginx."
    feedback: "The browser applies the policy by name. It has no idea which server answers for a subdomain."
```

---

## OCSP Stapling

**OCSP stapling** let a server attach fresh proof from its certificate authority that the certificate had not been revoked, which saved the browser a slow and privacy-leaking lookup. Many tutorials still tell you to enable it:

```nginx
ssl_stapling on;
ssl_stapling_verify on;
```

For Let's Encrypt certificates, these lines no longer do anything. Let's Encrypt stopped putting an OCSP address in its certificates on May 7, 2025, and shut down its OCSP service on August 6, 2025. It publishes revocation lists instead, which browsers collect by their own means. With such a certificate, Nginx prints this on every start and reload:

```text
nginx: [warn] "ssl_stapling" ignored, no OCSP responder URL in the certificate "/etc/letsencrypt/live/example.com/fullchain.pem"
```

The warning is harmless, but it trains you to ignore warnings. Remove both lines if all your certificates come from Let's Encrypt.

Stapling still matters if your certificate authority runs an OCSP service, as many commercial ones do. In that case, Nginx also needs a DNS resolver to find the service:

```nginx
ssl_stapling on;
ssl_stapling_verify on;
ssl_trusted_certificate /etc/ssl/private/ca-chain.pem;
resolver 127.0.0.53 valid=300s;
```

`ssl_stapling_verify` checks each response against the certificates in `ssl_trusted_certificate`. That file must hold the issuer's certificate, any intermediates, and the root. Your certificate authority publishes them.

For `resolver`, use your own resolver's address. `127.0.0.53` is the local `systemd-resolved` listener on many Linux systems. To see whether a server staples, ask for the status during a handshake:

```bash
openssl s_client -connect example.com:443 -servername example.com -status </dev/null 2>/dev/null | grep -i "OCSP"
```

`OCSP response: no response sent` means no staple. A stapled response prints `OCSP Response Status: successful`. Nginx fetches the first response only after a client connects, so the first attempt after a reload often shows no staple. Try twice.

```terminal
title: Checking the TLS Setup from a Client
description: Four checks that confirm the baseline works. Run them from another machine, not from the server.
steps:
  - command: "curl -sI 'http://example.com/docs?page=2' | grep -iE '^(HTTP|server|location)'"
    output: |
      HTTP/1.1 301 Moved Permanently
      Server: nginx
      Location: https://example.com/docs?page=2
    narration: "Plain HTTP gets a permanent redirect that keeps the path and query string. The Server header shows no version, so server_tokens off is working."
  - command: "openssl s_client -connect example.com:443 -servername example.com -tls1_1 </dev/null 2>&1 | grep -E 'Cipher is|alert'"
    output: "New, (NONE), Cipher is (NONE)"
    narration: "TLS 1.1 is refused: no cipher was agreed. Depending on your OpenSSL build you may instead see 'no protocols available', because recent builds will not even offer TLS 1.1."
  - command: "openssl s_client -connect example.com:443 -servername example.com -tls1_3 </dev/null 2>&1 | grep 'Cipher is'"
    output: "New, TLSv1.3, Cipher is TLS_AES_256_GCM_SHA384"
    narration: "TLS 1.3 connects. Repeat with -tls1_2 to confirm that the older version you still allow works too."
  - command: "curl -sS https://203.0.113.10/ -k"
    output: "curl: (35) TLS connect error: error:0A000458:SSL routines::tlsv1 unrecognized name"
    narration: "A request to the bare IP address is cut off during the handshake by ssl_reject_handshake. The -k flag tells curl to accept any certificate, and it still gets nothing."
```

---

## Security Headers

Security headers tell the browser to turn on protections that are off by default. The [Configuration guide](configuration.md#security-headers) lists them. This section covers the two things that go wrong in practice: headers that silently disappear, and a Content Security Policy that breaks the site.

### Keeping Headers on Every Response

Two Nginx behaviors cause missing headers:

1. Without the `always` parameter, `add_header` applies only to successful responses and redirects. Error pages go out bare.
2. A `location` with any `add_header` of its own inherits none from the server block.

Put the headers in one file and include it wherever a block adds a header:

```nginx
# /etc/nginx/snippets/security-headers.conf
# HSTS: the final value. Start lower and raise it in stages (see HSTS above).
add_header Strict-Transport-Security "max-age=63072000" always;
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
# CSP: report-only until the console is quiet (see the rollout below).
add_header Content-Security-Policy-Report-Only "default-src 'self'; frame-ancestors 'none'" always;
```

```nginx
server {
    # ...
    include snippets/security-headers.conf;

    location /static/ {
        add_header Cache-Control "public";
        include snippets/security-headers.conf;   # needed: this block has its own add_header
    }
}
```

Nginx 1.29.3 added `add_header_inherit merge;`, which makes a block keep the inherited headers and add its own. If your version has it, you can set it once in the `http` context and drop the repeated includes.

Check a location that sets its own header, and an error page:

```bash
curl -sI https://example.com/static/app.css | grep -i strict-transport
curl -sI https://example.com/no-such-page | grep -iE "^HTTP|strict-transport"
```

Both must print the header.

### Rolling Out a Content Security Policy

A **Content Security Policy** (CSP) lists where scripts, styles, images, and frames may come from. It is a strong second line of defense against cross-site scripting, and the easiest header to break a site with: one forgotten analytics script or inline `<script>` block, and the page stops working.

Start in report-only mode. The browser logs what the policy would block and blocks nothing:

```nginx
add_header Content-Security-Policy-Report-Only "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'" always;
```

Open the site with the browser's developer console showing. Each violation names the resource and the rule that caught it. Add the sources you trust, reload, and repeat until the console is quiet. Then rename the header to `Content-Security-Policy` to enforce it.

| Part | Meaning |
|------|---------|
| `default-src 'self'` | Scripts, styles, images, fonts, and other fetched resources without a more specific rule may load only from your own origin |
| `img-src 'self' data:` | Images may also be inline `data:` URLs |
| `object-src 'none'` | No plugins |
| `base-uri 'self'` | An injected `<base>` tag cannot redirect your relative URLs |
| `frame-ancestors 'none'` | No site may show yours in a frame. This replaces `X-Frame-Options: DENY` in current browsers. |

Avoid `'unsafe-inline'` in `script-src`. It allows any injected script to run, which is the attack CSP exists to stop. Move inline scripts into files, or allow specific ones with a nonce or hash.

---

## Rate Limiting in Depth

[**`limit_req`**](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html) limits how fast one client may send requests. The Configuration guide introduced it. This section explains what each parameter does to a real spike, with measured results.

### How the Limit Is Counted

```nginx
# http context
limit_req_zone $binary_remote_addr zone=api:10m rate=2r/s;
limit_req_status 429;
```

The zone tracks one counter for each **key**, here the client address. One megabyte holds about 8,000 addresses on a 64-bit server. `limit_req_status 429` replaces the default 503 with "Too Many Requests", which tells clients and monitoring what happened.

`rate=2r/s` does not mean "two requests in any second". Nginx spaces requests evenly: one every 500 milliseconds. A second request that arrives 100 milliseconds after the first is over the limit. What happens to it depends on `burst`.

```mermaid
flowchart TD
    A[Request arrives] --> B{Within the rate?}
    B -->|Yes| C[Process now]
    B -->|No| D{Room in the burst?}
    D -->|No| E[Reject with 429]
    D -->|Yes| F{nodelay, or within delay?}
    F -->|Yes| C
    F -->|No| G[Hold until the rate allows it]
    G --> C
```

### What a Spike Looks Like

Here is what happened to 12 requests sent at the same moment from one address, with `rate=2r/s`:

| Configuration | Served | Rejected | Slowest served request |
|---------------|--------|----------|------------------------|
| `limit_req zone=api;` | 1 | 11 | immediate |
| `limit_req zone=api burst=5;` | 6 | 6 | 2.5 seconds |
| `limit_req zone=api burst=5 nodelay;` | 6 | 6 | immediate |
| `limit_req zone=api burst=5 delay=2;` | 6 | 6 | 1.5 seconds |

- **No burst** rejects everything beyond the first request. Real browsers open several connections at once, so this breaks ordinary page loads.
- **`burst=5`** holds up to five extra requests in a queue and releases them at the rate, one every 500 milliseconds. Nothing is lost, but the last one waits 2.5 seconds.
- **`nodelay`** serves the queued requests at once. The five slots still refill at the rate, so the client cannot repeat the spike right away. In a follow-up test, a second spike two seconds after the first got only four requests through.
- **`delay=2`** (Nginx 1.15.7 and later) serves the first two extra requests at once and paces the rest. It suits pages that load a few resources together.

For APIs and login forms, `burst` with `nodelay` is the usual choice: short spikes pass untouched, and a sustained flood is cut to the rate.

```quiz
question: "A location has 'limit_req zone=api burst=10 nodelay;' and the zone's rate is 5r/s. A client sends 30 requests at the same instant. How many succeed?"
type: multiple-choice
options:
  - text: "5, because the rate is 5 requests per second"
    feedback: "The rate spaces requests 200 milliseconds apart, so only one request is within the rate at any instant. The burst is what admits more."
  - text: "10, the size of the burst"
    feedback: "Close. The burst holds 10 requests beyond the one that is within the rate."
  - text: "11: one within the rate, plus 10 from the burst"
    correct: true
    feedback: "Correct! One request is within the rate, and the burst admits 10 more. With nodelay, all 11 are served at once and the other 19 get the error status. The burst slots then refill at 5 per second."
  - text: "All 30, because nodelay turns off the limit"
    feedback: "nodelay only removes the waiting. The burst size still caps how many extra requests are accepted."
```

### Testing a Limit Before Enforcing It

A limit that is too tight blocks real users, and you find out from complaints. **Dry run mode** (Nginx 1.17.1 and later) counts and logs as usual but rejects nothing:

```nginx
location /api/ {
    limit_req zone=api burst=5 nodelay;
    limit_req_dry_run on;
    proxy_pass http://backend;
}
```

Requests that would have been rejected appear in the error log:

```text
2028/01/15 10:22:53 [error] 27#27: *55 limiting requests, dry run, excess: 5.994 by zone "api", client: 198.51.100.7, server: example.com, request: "GET /api/orders HTTP/2.0", host: "example.com"
```

Run it for a few days of normal traffic. If real users show up in the log, raise the rate or the burst. Then remove the `limit_req_dry_run` line.

Rejections are logged at the `error` level, and delays one level lower. On a busy site under attack that fills the log, so many operators set `limit_req_log_level warn;`.

!!! warning "`return` skips rate limits and access rules"
    A `return`, or a `rewrite` that redirects, answers before Nginx checks limits, addresses, or passwords. A location such as `location /status { limit_req zone=api; return 200 "ok"; }` is never limited, and a `return` inside a password-protected location answers without asking for the password. Limits and access rules apply to locations that serve files or proxy to a backend.

### Choosing the Key

`$binary_remote_addr` limits each client address. Two situations need more care.

**Behind a load balancer or CDN**, every request arrives from the proxy's address, so all users share one counter. Restore the real client address first with the `real_ip` module, as shown in [Reverse Proxy and Load Balancing](reverse-proxy-load-balancing.md#forwarded-headers).

**Trusted clients**, such as your monitoring system or office network, should not be limited. Requests with an empty key are not counted, so map trusted addresses to an empty string:

```nginx
# http context
geo $limit_exempt {
    default        0;
    10.0.0.0/8     1;   # internal network
    203.0.113.50   1;   # monitoring
}

map $limit_exempt $limit_key {
    0 $binary_remote_addr;
    1 "";
}

limit_req_zone $limit_key zone=api:10m rate=2r/s;
```

### Limiting Connections

[**`limit_conn`**](https://nginx.org/en/docs/http/ngx_http_limit_conn_module.html) caps how many requests one client may have in progress at the same time. It suits slow, expensive responses such as large downloads, where a request rate says little:

```nginx
# http context
limit_conn_zone $binary_remote_addr zone=perip:10m;
limit_conn_status 429;

server {
    location /downloads/ {
        limit_conn perip 2;
        limit_rate 1m;       # each download is capped at 1 MB per second
    }
}
```

With this in place, four downloads started together from one address got two `200` responses and two `429` responses. Over HTTP/2 and HTTP/3, each request in progress counts as a connection, so the limit works the same way when a browser sends everything over one connection.

```terminal
title: Watching a Rate Limit Work
description: A quick load test from one machine. The location under test has limit_req zone=api burst=5 nodelay, and the zone allows 2 requests per second.
steps:
  - command: "seq 12 | xargs -P12 -I{} curl -s -o /dev/null -w '%{http_code}\\n' https://example.com/api/ | sort | uniq -c"
    output: |2
            6 200
            6 429
    narration: "xargs -P12 runs 12 curl commands at once. One request is within the rate and five fit in the burst, so six succeed. The rest get 429."
  - command: "sleep 2; seq 12 | xargs -P12 -I{} curl -s -o /dev/null -w '%{http_code}\\n' https://example.com/api/ | sort | uniq -c"
    output: |2
            4 200
            8 429
    narration: "Two seconds later the burst has only partly refilled. At 2 per second, four slots came back, so four requests pass. A client cannot repeat a full spike without waiting."
  - command: "sudo grep 'limiting requests' /var/log/nginx/error.log | tail -1"
    output: "2028/01/15 10:23:07 [error] 27#27: *104 limiting requests, excess: 5.006 by zone \"api\", client: 198.51.100.7, server: example.com, request: \"GET /api/ HTTP/2.0\", host: \"example.com\""
    narration: "Each rejection is logged with the zone and the client address. 'excess' is how far over the rate the client was, in requests. It must stay at or under the burst to be accepted."
  - command: "curl -s -o /dev/null -w '%{http_code}\\n' --interface 10.0.0.5 https://example.com/api/"
    output: "200"
    narration: "A request from an address that the geo block marks as exempt is never counted, even right after the spike. The --interface option only works on a machine that has that address."
```

---

## Restricting Access

Some locations should not be public at all: admin panels, metrics, staging sites.

### By Address, by Password, or Either

```nginx
location /admin/ {
    satisfy any;

    allow 10.0.0.0/8;
    deny  all;

    auth_basic           "Admin";
    auth_basic_user_file /etc/nginx/htpasswd;

    proxy_pass http://backend;
}
```

`allow` and `deny` are checked in order, and the first match wins. [**`auth_basic`**](https://nginx.org/en/docs/http/ngx_http_auth_basic_module.html) asks for a user name and password. [**`satisfy any`**](https://nginx.org/en/docs/http/ngx_http_core_module.html#satisfy) means either check is enough: people on the internal network get straight in, and everyone else must log in. The default, `satisfy all`, requires both.

Tested from four clients, this configuration answers:

| Client | Result |
|--------|--------|
| Outside address, no password | `401` |
| Outside address, correct password | `200` |
| Outside address, wrong password | `401` |
| Internal address, no password | `200` |

Create the password file with `htpasswd` (in the `apache2-utils` package on Debian and Ubuntu, `httpd-tools` on Fedora and RHEL), or with OpenSSL:

```bash
printf 'admin:%s\n' "$(openssl passwd -apr1)" | sudo tee -a /etc/nginx/htpasswd
sudo chown root:www-data /etc/nginx/htpasswd
sudo chmod 640 /etc/nginx/htpasswd
```

`openssl passwd -apr1` prompts for the password, so it never appears in your shell history. The group is `www-data` on Debian and Ubuntu, and `nginx` on Fedora and RHEL. Basic authentication sends the password with every request, so use it only over HTTPS.

### Hidden Files

A web root deployed with `git clone`, or a stray `.env` file, hands your source code and secrets to anyone who asks for them. Refuse every path that contains a dotfile, except the certificate challenge directory:

```nginx
location ~ /\.(?!well-known/) {
    return 404;
}
```

This answers `404` for `/.git/config`, `/.env`, and `/static/.htpasswd` alike. The better fix is to keep such files out of the web root, and this rule is the safety net.

### Request Limits

Slow or oversized requests tie up connections and disk. These directives bound them:

| Directive | Default | Purpose |
|-----------|---------|---------|
| `client_max_body_size` | `1m` | Largest request body. Larger uploads get `413`. Raise it only in locations that accept uploads. |
| `client_body_timeout` | `60s` | Longest gap between two reads of the request body |
| `client_header_timeout` | `60s` | Time allowed to send the full request header |

Lowering the two timeouts to 10 or 15 seconds frees connections held by clients that send data very slowly on purpose.

```quiz
question: "A location contains 'allow 10.0.0.0/8; deny all; auth_basic \"Admin\"; auth_basic_user_file /etc/nginx/htpasswd;' and no satisfy directive. Who gets in?"
type: multiple-choice
options:
  - text: "Anyone on the 10.0.0.0/8 network, and anyone else with a valid password"
    feedback: "That is satisfy any. Without the directive, Nginx uses satisfy all."
  - text: "Only clients on the 10.0.0.0/8 network who also give a valid password"
    correct: true
    feedback: "Correct! The default is satisfy all, so a request must pass the address check and the password check. Add 'satisfy any;' to accept either one."
  - text: "Anyone with a valid password, because auth_basic comes last and overrides the address rules"
    feedback: "The order of the two kinds of check does not matter. They are separate modules, and satisfy decides how their results combine."
  - text: "Nobody, because deny all rejects every request"
    feedback: "allow and deny are checked in order and the first match wins, so addresses in 10.0.0.0/8 are allowed before deny all is reached."
```

---

## Checking Your Work

Always test from outside the server. A check that runs on the server itself can pass through a firewall hole that the internet cannot use, or miss one that it can.

```command-builder
base: "openssl s_client"
description: "Build an openssl s_client command to inspect what a server offers during the TLS handshake"
options:
  - flag: "-connect"
    type: text
    label: "Server and port (required)"
    explanation: "The address to connect to. It can be an IP address, which lets you test one server behind a load balancer."
    placeholder: "example.com:443"
  - flag: "-servername"
    type: text
    label: "Host name (SNI)"
    explanation: "The name the server uses to pick a certificate. If you leave it empty, OpenSSL 1.1.1 and later send the host name from the connect address. Set it when you connect to an IP address."
    placeholder: "example.com"
  - flag: ""
    type: select
    label: "TLS version"
    explanation: "Force one version to confirm that ssl_protocols allows or refuses it."
    choices:
      - ["", "Let client and server agree"]
      - ["-tls1_3", "TLS 1.3 only"]
      - ["-tls1_2", "TLS 1.2 only"]
      - ["-tls1_1", "TLS 1.1 only (should fail)"]
  - flag: ""
    type: select
    label: "Extra detail"
    explanation: "Ask for more than the default output."
    choices:
      - ["", "None"]
      - ["-status", "Ask for a stapled OCSP response"]
      - ["-showcerts", "Print every certificate the server sends"]
  - flag: ""
    type: select
    label: "Finish"
    explanation: "s_client waits for input after the handshake. Closing its input makes it exit."
    choices:
      - ["</dev/null", "Exit after the handshake"]
      - ["</dev/null 2>/dev/null | openssl x509 -noout -subject -issuer -dates", "Exit and summarize the certificate"]
```

Two free scanners cover what manual checks miss:

- [SSL Labs Server Test](https://www.ssllabs.com/ssltest/) grades protocol versions, ciphers, and the certificate chain from the public internet.
- [`testssl.sh`](https://testssl.sh/) runs similar checks from your own machine, so it also works for internal servers.

Before calling a server finished, confirm each of these:

- `http://` redirects to `https://` with the path intact
- A request to the bare IP address fails the handshake
- TLS 1.1 is refused, and TLS 1.2 and 1.3 work
- `nginx -t` prints no warnings
- Security headers appear on a normal page, on a location with its own `add_header`, and on a `404`
- `sudo certbot renew --dry-run` succeeds
- Rate-limited locations return `429` under a burst, and trusted addresses are exempt
- `/.git/config` and `/.env` return `404`

````exercise
title: Harden a Login Endpoint
difficulty: intermediate
scenario: |
  The site `shop.example.com` already works over HTTPS with the baseline from this guide. The application runs on `127.0.0.1:8080` and uses `/login` for sign-in and `/internal/metrics` for monitoring data. A password-guessing attack is hitting `/login`.

  Write the Nginx configuration that does all of the following:

  1. Limits `/login` to 1 request per second for each client address, allowing a short burst of 3 without delay
  2. Answers limited requests with status `429`
  3. Never limits the monitoring server at `203.0.113.50`
  4. Allows `/internal/` only from `10.0.0.0/8`, or from anywhere with a valid password
  5. Refuses requests for hidden files such as `/.env`

  Show the `http` context lines and the `location` blocks. You do not need to repeat the TLS settings.
hints:
  - "The limit needs a limit_req_zone in the http context and a limit_req in the location. The zone's key decides who is counted."
  - "A request whose key is an empty string is not counted. A geo block can mark the monitoring address, and a map can turn that mark into either the client address or an empty string."
  - "allow, deny, and auth_basic can sit in the same location. One more directive decides whether a client must pass both checks or only one."
  - "Use proxy_pass in the limited and protected locations. A location that answers with return is not limited or protected."
solution: |
  ```nginx
  # http context
  geo $limit_exempt {
      default       0;
      203.0.113.50  1;
  }

  map $limit_exempt $login_key {
      0 $binary_remote_addr;
      1 "";
  }

  limit_req_zone $login_key zone=login:10m rate=1r/s;
  limit_req_status 429;

  # inside the shop.example.com server block
  location = /login {
      limit_req zone=login burst=3 nodelay;
      proxy_pass http://127.0.0.1:8080;
  }

  location /internal/ {
      satisfy any;

      allow 10.0.0.0/8;
      deny  all;

      auth_basic           "Internal";
      auth_basic_user_file /etc/nginx/htpasswd;

      proxy_pass http://127.0.0.1:8080;
  }

  location ~ /\.(?!well-known/) {
      return 404;
  }

  location / {
      proxy_pass http://127.0.0.1:8080;
  }
  ```

  The `map` gives the monitoring server an empty key, so its requests are never counted. Everyone else is keyed by address.

  `burst=3 nodelay` lets a person who mistypes a password retry at once, while a script is held to one attempt per second.

  `satisfy any` accepts either the address check or the password. Without it, internal clients would also need the password.

  Before enforcing the limit on a busy site, add `limit_req_dry_run on;` to the `/login` location for a few days and read the error log.
````

---

## Further Reading

- [Nginx SSL Module Reference](https://nginx.org/en/docs/http/ngx_http_ssl_module.html) - every `ssl_` directive with its default and the version that added it
- [Mozilla SSL Configuration Generator](https://ssl-config.mozilla.org/) - current protocol and cipher settings for Nginx and other servers
- [Mozilla Server Side TLS Guidelines](https://wiki.mozilla.org/Security/Server_Side_TLS) - the reasoning behind the Modern, Intermediate, and Old profiles
- [Ending OCSP Support (Let's Encrypt)](https://letsencrypt.org/2024/12/05/ending-ocsp/) - the timeline and the move to revocation lists
- [Decreasing Certificate Lifetimes to 45 Days (Let's Encrypt)](https://letsencrypt.org/2025/12/02/from-90-to-45/) - dates for the shorter certificate lifetimes
- [HSTS Preload List](https://hstspreload.org/) - requirements, submission, and removal
- [Content Security Policy (MDN)](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP) - directives, nonces, and reporting
- [Nginx Rate Limiting Module Reference](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html) - `limit_req` parameters, dry run mode, and log levels
- [OWASP Secure Headers Project](https://owasp.org/www-project-secure-headers/) - recommended values for each security header

---

**Previous:** [Reverse Proxy and Load Balancing](reverse-proxy-load-balancing.md) | **Next:** [Performance Tuning](performance-tuning.md) | [Back to Index](README.md)
