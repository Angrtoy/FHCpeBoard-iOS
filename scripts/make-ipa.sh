#!/usr/bin/env bash
# 把 xcodebuild 产出的 .app 打包成未签名 IPA（Payload/ + zip）。
# 用法: bash scripts/make-ipa.sh [.app 路径] [输出目录]
set -euo pipefail

APP_PATH="${1:-build/Build/Products/Release-iphoneos/FHCpeBoard.app}"
OUT_DIR="${2:-dist}"
VER=$(/usr/libexec/PlistBuddy -c "Print :FHCpeBoardVersion" "$APP_PATH/Info.plist" 2>/dev/null || echo "1.4.3-local-53")
NAME="FHCpeBoard-${VER}-unsigned"

if [ ! -d "$APP_PATH" ]; then
  echo "找不到 .app: $APP_PATH" >&2
  exit 1
fi

rm -rf "$OUT_DIR/Payload" "$OUT_DIR/$NAME.ipa"
mkdir -p "$OUT_DIR/Payload"
cp -R "$APP_PATH" "$OUT_DIR/Payload/"

# 清除旧描述文件并执行干净的 ad-hoc 签名（不含个人证书/TeamID），
# 既确保 Mach-O 具备合法 LC_CODE_SIGNATURE（巨魔/TrollStore 可直接安装不闪退），
# 也兼容 AltStore / SideStore / Sideloadly / 轻松签 / 全能签 等重签工具直接覆盖签名。
APP_BUNDLE="$OUT_DIR/Payload/$(basename "$APP_PATH")"
rm -rf "$APP_BUNDLE/_CodeSignature" "$APP_BUNDLE/embedded.mobileprovision"
if command -v codesign >/dev/null 2>&1; then
  codesign --force --sign - --timestamp=none "$APP_BUNDLE" >/dev/null 2>&1 || true
fi

( cd "$OUT_DIR" && zip -qry "$NAME.ipa" Payload )

SIZE=$(du -h "$OUT_DIR/$NAME.ipa" | cut -f1)
echo "已生成: $OUT_DIR/$NAME.ipa ($SIZE)"
