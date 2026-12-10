# Source from the build and standalone test scripts.
sdk_path="${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"
# Some Command Line Tools SDKs declare SwiftUI macros without shipping their plugin.
supports_swiftui() {
  printf 'import SwiftUI\nstruct Probe: View { @State var ready = true; var body: some View { Text(String(ready)) } }\n' |
    xcrun swiftc -swift-version 6 -target "$(uname -m)-apple-macosx14.0" -sdk "$1" -typecheck - >/dev/null 2>&1
}
if [[ -z "${SDKROOT:-}" ]] && ! supports_swiftui "$sdk_path"; then
  found=false
  while IFS= read -r candidate; do
    [[ -d "$candidate" && ! -L "$candidate" ]] || continue
    if supports_swiftui "$candidate"; then sdk_path="$candidate"; found=true; break; fi
  done < <(printf '%s\n' "$(dirname "$sdk_path")"/MacOSX*.sdk | sort -Vr)
  if ! $found; then echo "找不到可编译 SwiftUI 的 SDK，请通过 SDKROOT 指定可用的 macOS SDK。" >&2; exit 1; fi
fi
export SDKROOT="$sdk_path"
