#!/bin/zsh
# Arguments: prepared Android work directory, bundletool-all jar, fresh output directory.
set -eu
root=${0:A:h:h}
inputs=${1:A}
bundletool=${2:A}
work=${3:A}
[[ ! -e "$work" ]] || { print -u2 'Choose a fresh output directory'; exit 1; }
sdk=${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}
bt="$sdk/build-tools/36.0.0"
platform="$sdk/platforms/android-36/android.jar"
export JAVA_HOME=$(/usr/libexec/java_home -v 17)
mkdir -p "$work"/{classes,base/dex,base/manifest,assets}
cp -R "$root/android/assets/." "$work/assets/"
python3 "$root/locales/build.py" "$work/assets/journey"
python3 "$root/play/prepare_pages.py" "$work/assets/journey"
sources=("$root"/android/**/*.java)
cp "$root/android/AndroidManifest.xml" "$work/AndroidManifest.xml"
"$JAVA_HOME/bin/javac" --release 8 -classpath "$platform" -d "$work/classes" ${sources:#*/ReleaseUpdate.java} "$root"/play/src/*.java
"$bt/d8" --min-api 28 --lib "$platform" --output "$work/base/dex" "$work"/classes/**/*.class
"$bt/aapt2" compile --dir "$root/android/res" -o "$work/res.zip"
"$bt/aapt2" link --proto-format -I "$platform" --manifest "$work/AndroidManifest.xml" -A "$work/assets" -o "$work/linked.zip" "$work/res.zip"
(cd "$work/base" && unzip -qo "$work/linked.zip" && mv AndroidManifest.xml manifest/ && cp -R "$inputs/apk/lib" .)
export GOOS=android GOARCH=arm64 CGO_ENABLED=0
native="$work/base/lib/arm64-v8a"
zsh "$root/android/hev/stage-library.zsh" "$inputs/apk/lib/arm64-v8a/libhev-socks5-tunnel.so" "$native/libhev-socks5-tunnel.so"
(cd "$root" && GO111MODULE=off go build -trimpath -ldflags '-s -w -X main.distributionChannel=play' -o "$native/librouter.so" .)
go -C "$root/profiletool" build -trimpath -ldflags '-checklinkname=0 -s -w -X main.distributionChannel=play' -o "$native/libprofiletool.so" .
(cd "$work/base" && zip -qr "$work/base.zip" .)
"$JAVA_HOME/bin/java" -jar "$bundletool" build-bundle --modules="$work/base.zip" --output="$work/Route-unsigned.aab"
"$JAVA_HOME/bin/java" -jar "$bundletool" validate --bundle="$work/Route-unsigned.aab"
