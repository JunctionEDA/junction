#!/bin/sh
# Checks that a Junction package for Linux or macOS updates itself; update_test.py does the work and says how.
#
#   update-test.sh build-host --src <repository> --out <folder>
#   update-test.sh run --package Junction-2.4.5-linux-x64.tar.gz --host <that folder> --shots <folder for logs>
set -eu
here=$(cd "$(dirname "$0")" && pwd)

if [ "${1:-}" = run ] && [ "$(uname)" = Linux ] && [ -z "${DISPLAY:-}" ]; then
  # no screen: a virtual one for as long as the test runs
  Xvfb :97 -screen 0 1600x1000x24 -nolisten tcp -noreset >/dev/null 2>&1 &
  screen=$!
  trap 'kill "$screen" 2>/dev/null || true' EXIT  # it may be gone already, which must not change the exit code
  export DISPLAY=:97
  sleep 2
fi

python3 "$here/update_test.py" "$@"
