#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
ARCH="${GREENROOM_IOS_SHIM_ARCH:-$(uname -m)}"
TARGET="${ARCH}-apple-ios17.0-simulator"
OUT="${1:-$DIR/libgreenroom_ios_shim.dylib}"
clang \
  -isysroot "$SDK" \
  -arch "$ARCH" \
  -target "$TARGET" \
  -shared -fobjc-arc \
  -framework UIKit -framework Foundation -framework QuartzCore -framework CoreGraphics \
  -o "$OUT" \
  "$DIR/greenroom_ios_shim.m"
echo "Built $OUT ($TARGET)"
