#!/bin/bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2025-2026 Robworks Software LLC
#
# Runs ./verify.sh inside a Linux container that matches CI.
#
# Use this where the gate cannot run natively. On Windows the link-checker
# tests need a real bash and curl on PATH, and the social plugin needs Cairo.
# The only requirement here is Docker, either on this machine or inside WSL.
#
# The repository is mounted read-only and copied inside the container, so a
# run never changes the working tree.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
IMAGE="runbook-verify"

if ! docker info >/dev/null 2>&1; then
  # Git Bash on Windows with Docker installed in WSL: run this script there.
  if command -v wsl.exe >/dev/null 2>&1 && wsl.exe -e docker info >/dev/null 2>&1; then
    export MSYS_NO_PATHCONV=1
    inner=$(wsl.exe -e wslpath -a "$(cygpath -m "$REPO_ROOT")" | tr -d '\r')
    exec wsl.exe -e bash "$inner/verify-container.sh"
  fi
  echo "FAIL: Docker is not running (checked this machine and WSL)" >&2
  exit 1
fi

# Build from a five-file context so node_modules and site/ are never sent to
# the daemon. Dependencies are baked in, so the image is rebuilt only when a
# requirements file or the lockfile changes.
tar -c -C "$REPO_ROOT" \
    scripts/verify.Dockerfile \
    requirements.txt requirements-test.txt package.json package-lock.json |
  docker build -q -t "$IMAGE" -f scripts/verify.Dockerfile - >/dev/null

docker run --rm -v "$REPO_ROOT":/src:ro "$IMAGE" bash -c '
  set -euo pipefail
  mkdir /work
  cd /src
  tar -c --exclude=./node_modules --exclude=./docs --exclude=./site \
      --exclude=./.git --exclude=./.cache --exclude=./.env . | tar -x -C /work
  cd /work
  ln -s /deps/node_modules node_modules
  ./verify.sh
'
