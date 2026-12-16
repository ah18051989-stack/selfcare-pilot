#!/bin/sh
set -e
# لو الحاوية اشتغلت بـroot: نظبط ملكية مجلد البيانات ثم ننزل لمستخدم node
if [ "$(id -u)" = "0" ]; then
  mkdir -p "${DATA_DIR:-/data}"
  chown -R node:node "${DATA_DIR:-/data}" 2>/dev/null || true
  exec su-exec node "$@"
fi
exec "$@"
