#!/bin/bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
exec python3 -B "$here/switch.py" "${1:-$here/switch.json}"
