#!/usr/bin/env bash
# Build the sbx template of the NTReview runner: the shell sandbox plus Bun and
# a few Python libraries, so that verifier scripts run with no network at all.
# Only this build reaches the network, under the default sbx policy.
# Usage: scripts/sandbox-template.sh [TAG]   (default ntreview-runner:1)
set -euo pipefail
tag="${1:-ntreview-runner:1}"
name="ntreview-template-build"
sbx rm -f "$name" >/dev/null 2>&1 || true
trap 'sbx rm -f "$name" >/dev/null 2>&1 || true' EXIT
sbx create shell --name "$name" --no-progress
sbx exec "$name" sh -c '
  set -e
  curl -fsSL https://bun.sh/install | bash
  sudo install -m 0755 "$HOME/.bun/bin/bun" /usr/local/bin/bun
  pip3 install --quiet --break-system-packages jsonschema pyyaml
  bun --version
  python3 -c "import jsonschema, yaml; print(\"python libraries ok\")"
'
# A running sandbox cannot be saved without a prompt.
sbx stop "$name" >/dev/null
sbx --no-input template save "$name" "$tag"
echo "template $tag saved: set NTREVIEW_RUNNER_TEMPLATE=$tag"
