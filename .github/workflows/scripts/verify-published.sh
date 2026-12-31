#!/usr/bin/env bash
#
# Verify one package right after it was published, before the workflow publishes the next one:
#   - npm serves the exact version, with the SHA-512 of the archive built here;
#   - that version installs from npm into an empty project;
#   - a stable version brings no nightly @ours.network package with it.
#
# Usage: verify-published.sh <package-directory> [published-tarball]
# Without a tarball the archive is packed again from the directory that was just published.
set -euo pipefail

dir="${1:?usage: verify-published.sh <package-directory> [published-tarball]}"
tarball="${2:-}"
dir="$(cd "$dir" && pwd)"
name="$(node -p 'require(process.argv[1]).name' "$dir/package.json")"
version="$(node -p 'require(process.argv[1]).version' "$dir/package.json")"

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
fail() { echo "[verify-published] $name@$version: $1" >&2; exit 1; }

if [[ -z "$tarball" ]]; then
  npm pack "$dir" --loglevel=error --ignore-scripts --pack-destination "$tmp" >/dev/null
  tarball="$(ls "$tmp"/*.tgz)"
fi
expected="sha512-$(openssl dgst -sha512 -binary "$tarball" | base64 -w0)"

# The registry can take a moment to serve a new version.
published=""
for _ in $(seq "${VERIFY_ATTEMPTS:-30}"); do
  published="$(npm view "$name@$version" dist.integrity --prefer-online 2>/dev/null || true)"
  [[ -n "$published" ]] && break
  sleep "${VERIFY_DELAY:-10}"
done
[[ -n "$published" ]] || fail "npm does not serve this version"
[[ "$published" == "$expected" ]] || fail "integrity $published differs from the published archive $expected"

mkdir "$tmp/project"
cd "$tmp/project"
echo '{"private":true}' > package.json
npm install --no-audit --no-fund --prefer-online "$name@$version" >/dev/null || fail "does not install from npm"
[[ "$(node -p 'require(process.argv[1]).version' "$PWD/node_modules/$name/package.json")" == "$version" ]] \
  || fail "npm installed another version"
node - "$version" <<'NODE' || fail "installs a nightly dependency"
const { packages } = JSON.parse(require('node:fs').readFileSync('package-lock.json', 'utf8'));
const ours = Object.entries(packages).filter(([path]) => /node_modules\/@ours\.network\/[^/]+$/.test(path));
for (const [path, entry] of ours) console.log(`[verify-published]   ${path.split('node_modules/').pop()}@${entry.version}`);
if (!process.argv[2].includes('-') && ours.some(([, entry]) => entry.version.includes('-'))) process.exit(1);
NODE
echo "[verify-published] $name@$version ok ($published)"
