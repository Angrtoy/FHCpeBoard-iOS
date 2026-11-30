#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ANDROID_DIR="$ROOT_DIR/android"
MODE="${1:-assembleDebug}"

if ! command -v java >/dev/null 2>&1 || ! java -version >/dev/null 2>&1; then
  echo "ERROR: JDK 17+ 未安装。请先安装 OpenJDK 17（macOS: brew install openjdk@17）并配置 JAVA_HOME。" >&2
  exit 1
fi

if [ -z "${ANDROID_HOME:-}" ] && [ -z "${ANDROID_SDK_ROOT:-}" ]; then
  for candidate in "$HOME/Library/Android/sdk" "$HOME/Android/Sdk" "/opt/homebrew/share/android-commandlinetools"; do
    if [ -d "$candidate" ]; then
      export ANDROID_HOME="$candidate"
      break
    fi
  done
fi

if [ -z "${ANDROID_HOME:-}" ] && [ -z "${ANDROID_SDK_ROOT:-}" ]; then
  echo "ERROR: 未找到 Android SDK。请设置 ANDROID_HOME 或使用 GitHub Actions 工作流 build-android-apk.yml 构建 APK。" >&2
  exit 1
fi

cd "$ANDROID_DIR"
if [ -x "./gradlew" ]; then
  ./gradlew "$MODE" --no-daemon
elif command -v gradle >/dev/null 2>&1; then
  gradle "$MODE" --no-daemon
else
  echo "ERROR: 未找到 gradlew 或 gradle。请安装 Gradle 8.10+ 或使用 GitHub Actions 工作流构建。" >&2
  exit 1
fi

find "$ANDROID_DIR/app/build/outputs/apk" -name "*.apk" -print
