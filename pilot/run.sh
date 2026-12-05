#!/usr/bin/env bash
# Pilot for path-scoped delivery. Checks that delivery works mechanically, not compliance.
#
#   pilot/run.sh [--model <pattern>] [scenario...]
#
# Each scenario gets a fresh git repo copied from shared/repo and a fresh memory root seeded from
# shared/memory, then one `pi --mode json` run. Memory reaches the run only through
# --memory-test plus PI_MEM_TEST_ROOT. Results go to pilot/out/<timestamp>/.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
ext="$(cd "$here/.." && pwd)"
model="omlx/Qwen3.8-27B-oQ4e-mtp"
# -ne turns off every discovered extension, including model providers. Load those explicitly.
providers=()
[[ -d "$HOME/.pi/agent/extensions/omlx" ]] && providers+=(-e "$HOME/.pi/agent/extensions/omlx")
scenarios=()
while [[ $# -gt 0 ]]; do
	case "$1" in
		--model) model="$2"; shift 2 ;;
		*) scenarios+=("$1"); shift ;;
	esac
done
if [[ ${#scenarios[@]} -eq 0 ]]; then
	for d in "$here"/*/; do
		name="$(basename "$d")"
		[[ -f "$d/prompt.txt" ]] && scenarios+=("$name")
	done
fi

out="$here/out/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$out"
failed=0
for name in "${scenarios[@]}"; do
	dir="$here/$name"
	work="$(mktemp -d "${TMPDIR:-/tmp}/pimem-pilot-$name.XXXXXX")"
	work="$(cd "$work" && pwd -P)"
	repo="$work/repo"
	mem="$work/memory"
	cp -R "$here/shared/repo" "$repo"
	[[ -d "$dir/repo" ]] && cp -R "$dir/repo/." "$repo/"
	git -C "$repo" init -q
	git -C "$repo" add -A
	git -C "$repo" -c user.name=pilot -c user.email=pilot@example.invalid commit -q -m init
	# The project ID is the repo root with "/" turned into "-" (src/project.ts encodeRoot).
	id="$(printf '%s' "${repo#/}" | tr '/:' '--')"
	mkdir -p "$mem/projects"
	cp -R "$here/shared/memory/global" "$mem/global"
	cp -R "$here/shared/memory/project" "$mem/projects/$id"
	[[ -d "$dir/memory" ]] && cp -R "$dir/memory/." "$mem/"

	log="$out/$name.jsonl"
	echo "== $name"
	(cd "$repo" && PI_MEM_TEST_ROOT="$mem" pi --memory-test --mode json --no-session -ne -e "$ext" ${providers[@]+"${providers[@]}"} -ns -np -nc --no-mcp \
		--model "$model" "$(cat "$dir/prompt.txt")" >"$log" 2>"$out/$name.stderr") || echo "   pi exited $?"
	if node "$here/score.ts" "$log" "$dir/expected.json" | tee "$out/$name.score"; then :; else failed=$((failed + 1)); fi
	rm -rf "$work"
done
echo "results: $out"
[[ $failed -eq 0 ]] || { echo "$failed scenario(s) failed"; exit 1; }
