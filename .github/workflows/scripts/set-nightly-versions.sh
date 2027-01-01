#!/usr/bin/env bash
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

packages=(
  ".:@ours.network/fleet"
  "integrations/claude-code:@ours.network/fleet-claude-code"
  "integrations/codex/ours-fleet:@ours.network/fleet-codex"
)

# Nightlies target the next patch after the highest stable version in the suite, so they
# always sort above the published stable: latest 3.0.1 -> 3.0.2-nightly.N.
# NIGHTLY_BASE_MAJOR=<M> starts a breaking version line instead: the nightly base
# becomes max(next patch, <M>.0.0), e.g. latest 3.0.1 + M=4 -> 4.0.0-nightly.N.
base_major="${NIGHTLY_BASE_MAJOR:-}"
if [[ -n "$base_major" && ! "$base_major" =~ ^[1-9][0-9]*$ ]]; then
  echo "NIGHTLY_BASE_MAJOR must be a positive integer, got '$base_major'" >&2
  exit 1
fi
base="0.0.0"
for entry in "${packages[@]}"; do
  dir="${entry%%:*}"; name="${entry#*:}"
  local_v="$(jq -r .version "$dir/package.json")"
  latest_v="$(npm view "$name" dist-tags.latest 2>/dev/null || echo 0.0.0)"
  base="$(printf '%s\n%s\n%s\n' "$base" "$local_v" "$latest_v" | sed 's/-.*//' | sort -V | tail -1)"
done
IFS=. read -r major minor patch <<<"$base"
nightly_base="${major}.${minor}.$((patch + 1))"
if [[ -n "$base_major" ]]; then
  nightly_base="$(printf '%s\n%s\n' "$nightly_base" "${base_major}.0.0" | sort -V | tail -1)"
fi

# Choose one collision-free nightly index across all three package histories.
max_index=0
for entry in "${packages[@]}"; do
  name="${entry#*:}"
  index="$(npm view "$name" versions --json 2>/dev/null | node -e '
    let input=""; process.stdin.on("data", d => input += d); process.stdin.on("end", () => {
      let versions=[]; try { versions=JSON.parse(input || "[]"); } catch {}
      if (!Array.isArray(versions)) versions=[versions];
      const prefix=process.argv[1].replace(/[.]/g, "\\.");
      const re=new RegExp("^" + prefix + "-nightly\\.(\\d+)$");
      let max=0; for (const version of versions) { const match=String(version).match(re); if (match) max=Math.max(max, Number(match[1])); }
      process.stdout.write(String(max));
    });
  ' "$nightly_base")"
  (( index > max_index )) && max_index="$index"
done
version="${nightly_base}-nightly.$((max_index + 1))"

for entry in "${packages[@]}"; do
  dir="${entry%%:*}"
  node -e '
    const fs=require("fs"), path=require("path");
    const file=path.join(process.argv[1], "package.json");
    const pkg=JSON.parse(fs.readFileSync(file, "utf8"));
    pkg.version=process.argv[2];
    fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  ' "$dir" "$version"
done
node -e '
  const fs=require("fs");
  const [version, ...files]=process.argv.slice(1);
  for (const file of files) {
    const manifest=JSON.parse(fs.readFileSync(file, "utf8"));
    manifest.version=version;
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
  }
' "$version" integrations/claude-code/.claude-plugin/plugin.json \
  integrations/codex/ours-fleet/.codex-plugin/plugin.json \
  contrib/claude-native/.claude-plugin/plugin.json

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "version=$version"
    echo "cli-version=$version"
    echo "claude-plugin-version=$version"
    echo "codex-plugin-version=$version"
  } >> "$GITHUB_OUTPUT"
fi
echo "nightly version: $version (ephemeral; not committed)"
