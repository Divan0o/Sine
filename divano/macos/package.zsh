#!/bin/zsh
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
resourceRoot="$HOME/Library/Application Support/Divano Desk T3"
export PATH="$resourceRoot/tools/node-v26.14.0-darwin-arm64/bin:$PATH"
if [[ $# -gt 0 ]]; then
  destination="$1"
else
  destination="$HOME/Applications/Sine.app"
fi
if [[ -e "$destination" || -L "$destination" || "$destination" != /*.app ]]; then
  print -u2 '请指定尚不存在的绝对 .app 路径，以免覆盖已有安装。'
  exit 1
fi
if [[ "$(uname -m)" != arm64 || ! -x "$resourceRoot/tools/node-v26.14.0-darwin-arm64/bin/node" ]]; then
  print -u2 '请在 Apple 芯片 Mac 上安装固定版本的本机 Node 工具链。'
  exit 1
fi
if [[ ! -d apps/sine/node_modules/esbuild || ! -d apps/sine/node_modules/@modelcontextprotocol/sdk ]]; then
  print -u2 '请先安装 apps/sine 极简构建依赖（esbuild 与 @modelcontextprotocol/sdk）。'
  exit 1
fi
mkdir -p "$(dirname "$destination")"
working="$(mktemp -d "$(dirname "$destination")/.desk-package-XXXXXXXX")"
function cleanDesktopStage() {
  if [[ -d "$working" && "$working" == */.desk-package-???????? ]]; then
    /bin/rm -rf "$working"
  fi
}
trap cleanDesktopStage EXIT
app="$working/Sine.app"
native=divano/macos
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$working/Desk.iconset"
cp "$native/Info.plist" "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist"
# Pin the official A2UI Swift parser and link only the static native library.
cards=(--package-path "$native/Cards" --scratch-path "$working/cards" -c release)
swift build "${cards[@]}" --disable-automatic-resolution --product SineCards
cardBin="$(swift build "${cards[@]}" --show-bin-path)"
linkCards=(-I "$cardBin" -I "$cardBin/Modules" -L "$cardBin" -lSineCards)
for license in a2ui/LICENSE swift-json-schema/LICENSE swift-collections/LICENSE.txt; do
  cp "$working/cards/checkouts/$license" "$app/Contents/Resources/${license%%/*}-LICENSE"
done
swift "$native/Packaging/Icon.swift" "$working/Desk.iconset"
iconutil --convert icns "$working/Desk.iconset" -o "$app/Contents/Resources/Desk.icns"
swiftc -swift-version 5 -O -parse-as-library -target arm64-apple-macosx14.0 \
  -framework AppKit "${linkCards[@]}" "$native"/*.swift -o "$app/Contents/MacOS/DivanoDesk"
swiftc -swift-version 5 -O -parse-as-library -target arm64-apple-macosx14.0 \
  "$native/KnowledgeStore.swift" "$native/Packaging/NoteQuery.swift" -o "$app/Contents/MacOS/DeskNotes"
swiftc -swift-version 5 -parse-as-library -target arm64-apple-macosx14.0 \
  "$native/KnowledgeStore.swift" "$native/KnowledgeSelection.swift" "$native/Packaging/CheckSelection.swift" \
  -o "$working/CheckSelection"
"$working/CheckSelection"
swiftc -swift-version 5 -parse-as-library -target arm64-apple-macosx14.0 -D SINE_CHECKS -D DESK_QA \
  -framework AppKit "${linkCards[@]}" "$native"/*.swift "$native/Packaging/CheckIntegrations.swift" "$native/Packaging/CheckArchive.swift" -o "$working/CheckIntegrations"
node divano/verify-integrations.mjs "$working/CheckIntegrations"
checkFlags=(-swift-version 5 -parse-as-library -target arm64-apple-macosx14.0 -D SINE_CHECKS -D DESK_QA \
  -framework AppKit "${linkCards[@]}")
swiftc "${checkFlags[@]}" "$native"/*.swift "$native/Packaging/CheckNative.swift" -o "$working/CheckNative"
"$working/CheckNative"
swiftc "${checkFlags[@]}" "$native"/*.swift "$native/Packaging/CheckTopicScroll.swift" -o "$working/CheckTopicScroll"
"$working/CheckTopicScroll"
"$working/CheckTopicScroll" --search --contacts --fresh
"$working/CheckTopicScroll" --accessible
"$working/CheckTopicScroll" --search --contacts --fresh --accessible
"$working/CheckTopicScroll" --search --contacts --fresh --dynamic
node "$native/Packaging/stage.mjs" "$app/Contents/Resources"
node "$native/Packaging/signing.mjs" "$app"
codesign --verify --deep --strict --verbose=2 "$app"
# Run from the signed bundle, without falling back to repository dependencies.
"$app/Contents/Resources/deskctl" verify --json
node divano/verify-maintenance.mjs "$app"
node divano/verify-knowledge.mjs "$app"
mv -n "$app" "$destination"
[[ ! -e "$app" ]]
print "已构建 $destination"
