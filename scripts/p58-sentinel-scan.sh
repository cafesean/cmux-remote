#!/bin/sh
# p58 U8 sentinel scan (specs § 13.12). Thin entry; the scanner is p58-sentinel-scan.js next to this file.
# Usage: p58-sentinel-scan.sh --secret-file F --canary-file F --artifact NAME=PATH [...]
exec node "$(dirname "$0")/p58-sentinel-scan.js" "$@"
