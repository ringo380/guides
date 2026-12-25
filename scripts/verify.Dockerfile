# SPDX-License-Identifier: MIT
# Copyright (c) 2025-2026 Robworks Software LLC
#
# Image for verify-container.sh: the same tools CI installs for ./verify.sh.

FROM node:24-bookworm-slim

COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      python3 python3-venv libcairo2 git ca-certificates >/dev/null \
 && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /venv
ENV PATH=/venv/bin:$PATH

WORKDIR /deps
COPY requirements.txt requirements-test.txt package.json package-lock.json ./
RUN pip install -q -r requirements-test.txt && npm ci --silent
