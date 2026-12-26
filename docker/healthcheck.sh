#!/bin/sh
set -eu
exec curl -fsS --max-time 4 "http://127.0.0.1:${CTRL_PORT:-7333}/api/health"
