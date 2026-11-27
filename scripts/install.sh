#!/bin/sh
# Copies the workflow into T3 Code's workflows folder, where T3 loads it within seconds, and
# creates a fleet.json from the example when there is none yet.
set -eu

here=$(cd "$(dirname "$0")/.." && pwd)
t3home=${T3CODE_HOME:-$HOME/.t3}
workflows="$t3home/workflows"
config=${MAINTAINERD_CONFIG:-$HOME/.config/maintainerd/fleet.json}

# Runs that have not ended replay their body against the new file. If the new file renames or
# reorders steps, give the changed workflow a higher version and keep the old one until they end.
t3=$(command -v t3 || echo "$t3home/bin/t3")
if [ -x "$t3" ]; then
  unfinished=$("$t3" workflow list --json 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { console.log(JSON.parse(s).filter((r) => r.workflow.startsWith("maintainerd") && r.endedAt === null).length); }
      catch { console.log(0); }
    });' 2>/dev/null || echo 0)
  if [ "${unfinished:-0}" != "0" ]; then
    echo "Note: $unfinished maintainerd run(s) have not ended. If this update renames or reorders steps, bump that workflow's version first (see AGENTS.md)."
  fi
fi

mkdir -p "$workflows"
# Copy under a name T3 ignores, then rename, so T3 never loads a half-written file.
cp "$here/workflows/maintainerd.ts" "$workflows/.maintainerd.ts.partial"
mv "$workflows/.maintainerd.ts.partial" "$workflows/maintainerd.ts"
echo "Installed $workflows/maintainerd.ts"

if [ ! -f "$config" ]; then
  mkdir -p "$(dirname "$config")"
  sed 's/"enabled": true,/"enabled": false,/' "$here/fleet.example.json" > "$config"
  echo "Wrote $config with \"enabled\": false. Fill in your repositories, try a dry run, then set it to true."
else
  echo "Kept $config"
fi

echo "T3 Code must have Settings -> Labs -> Workflows turned on."
