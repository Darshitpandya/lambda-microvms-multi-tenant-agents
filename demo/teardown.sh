#!/usr/bin/env bash
# demo/teardown.sh — tears down all infrastructure

exec "$(dirname "$0")/../scripts/teardown.sh" "$@"
