---
description: "Guides on running Nginx as a web server, reverse proxy, and load balancer, from process architecture and static files through TLS and failover."
---
# Nginx

Comprehensive guides for managing Nginx as a web server, reverse proxy, and load balancer. These guides cover everything from the process architecture and static file serving to virtual hosts, TLS termination, and security hardening.

Each topic is covered in its own guide. Start with the fundamentals - the guides are self-contained, but follow a natural learning path for building robust infrastructures.

---

## Guides

<div class="topic-progression">
<a class="topic-card" href="fundamentals/" data-guide="fundamentals" data-topic="Nginx">
<span class="topic-card__number">1</span>
<span class="topic-card__badge">Start Here</span>
<div class="topic-card__body">
<div class="topic-card__title">Nginx Fundamentals</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--beginner">Beginner</span>
<span class="meta-time">40 min</span>
</div>
<p class="topic-card__description">Event-driven architecture, installation, configuration syntax, the request lifecycle, and static file serving.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="configuration/" data-guide="configuration" data-topic="Nginx">
<span class="topic-card__number">2</span>
<div class="topic-card__body">
<div class="topic-card__title">Nginx Configuration</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">45 min</span>
</div>
<p class="topic-card__description">Server blocks, reverse proxying, SSL/TLS termination, and rate limiting for production web applications.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="reverse-proxy-load-balancing/" data-guide="reverse-proxy-load-balancing" data-topic="Nginx">
<span class="topic-card__number">3</span>
<div class="topic-card__body">
<div class="topic-card__title">Reverse Proxy and Load Balancing</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">45 min</span>
</div>
<p class="topic-card__description">Upstream pools, proxy headers, buffering, health checks and failover, load balancing algorithms, and WebSocket proxying.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="ssl-tls-security/" data-guide="ssl-tls-security" data-topic="Nginx">
<span class="topic-card__number">4</span>
<div class="topic-card__body">
<div class="topic-card__title">SSL/TLS and Security</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">50 min</span>
</div>
<p class="topic-card__description">Certificates and renewal, HSTS rollout, OCSP stapling today, security headers, rate limiting in depth, and access control.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="performance-tuning/" data-guide="performance-tuning" data-topic="Nginx">
<span class="topic-card__number">5</span>
<div class="topic-card__body">
<div class="topic-card__title">Performance Tuning</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--advanced">Advanced</span>
<span class="meta-time">55 min</span>
</div>
<p class="topic-card__description">Measuring first, workers and connection limits, keepalive, gzip and Brotli, request buffers, and proxy and FastCGI caching.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="logging-monitoring/" data-guide="logging-monitoring" data-topic="Nginx">
<span class="topic-card__number">6</span>
<div class="topic-card__body">
<div class="topic-card__title">Logging and Monitoring</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">45 min</span>
</div>
<p class="topic-card__description">Access and error logs, custom and JSON formats, rotation, command-line analysis, and stub_status metrics in Prometheus and Grafana.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
</div>
