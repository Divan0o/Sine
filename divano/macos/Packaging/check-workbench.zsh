#!/bin/zsh
# Build a release-optimized, ad hoc signed test executable against either source tree.
# Example from the repository root after building SineCards in "$scratch/cards":
#   cardBin=$(swift build --package-path divano/macos/Cards --scratch-path "$scratch/cards" -c release --show-bin-path)
#   zsh divano/macos/Packaging/check-workbench.zsh divano/macos "$cardBin" "$scratch/bench"
#   for size in 24 500 5000; do "$scratch/bench/run" "$size" > "$scratch/$size.jsonl"; done
#   "$scratch/bench/run" 24 --foreground --recent --focus   # switch between two in-process windows
#   "$scratch/bench/run" 5000 --recent --strict --only rapid collapsed dense
#   "$scratch/bench/run" 500 --simulate-idle --wires  # notification replay only
#   "$scratch/bench/run" 500 --foreground --idle
#   "$scratch/bench/run" 500 --cold  # 100 launches, first click per launch
# To compare the old UI, supply the original divano/macos as argument one and use
# --foreground --baseline when running. Offscreen is the default. Its times
# measure event-to-layout only; display cadence, focus, paint and visible idle
# require explicit --foreground and an unobstructed desktop. --smoke uses 4 trials
# or one second per idle state. --only task bot ... limits scenarios.
# --only settingsPage measures page presentation directly for older revisions
# that require a visible popover. Always test the candidate with settings and rapid.
# For each of 500, 5000, and 5000 --links1000 run --recent --strict --gear-matrix.
# --cycles --soak10000 measures 50 warm-ups and 100 batches of 100 in one process.
# Add --project-cycles or --draft-cycles to exercise loaded projects and drafts.
# --recent projects the 32 most recent jobs and serves per-track pages. Default
# injects all rows at once to stress the view. Missing controls, dropped clicks or
# wrong content fail the run. With --only, rapid checks quick settings clicks,
# collapsed checks hiding the pane across tracks, and dense pages to each track's
# end and verifies the first, middle and last tasks in the actual recycled views.
# --strict also fails on an exceeded performance target.
set -euo pipefail
[[ $# -eq 3 ]] || exit 64
native=${1:A}
cards=${2:A}
output=${3:A}
[[ -f "$native/App.swift" && -f "$cards/libSineCards.a" ]] || exit 64
mkdir -p "$output"
# The baseline from before project collaboration has no ProjectPanel.
flags=()
if [[ -f "$native/ProjectPanel.swift" ]]; then flags+=(-D SINE_PROJECTS); fi
swiftc -swift-version 5 -parse-as-library -target arm64-apple-macosx14.0 \
  -O -whole-module-optimization -num-threads 6 -D SINE_CHECKS -D DESK_QA \
  "${flags[@]}" -framework AppKit -I "$cards" -I "$cards/Modules" -L "$cards" -lSineCards \
  "$native"/*.swift "${0:A:h}/CheckWorkbench.swift" -o "$output/CheckWorkbench"
codesign --force --sign - "$output/CheckWorkbench"
codesign --verify --strict "$output/CheckWorkbench"
cat > "$output/run" <<'RUN'
#!/bin/zsh
set -eu
home=$(mktemp -d "${0:A:h}/.home.XXXXXXXX")
trap 'rm -rf "$home"' EXIT
HOME="$home" CFFIXED_USER_HOME="$home" "${0:A:h}/CheckWorkbench" "$@"
RUN
chmod +x "$output/run"
