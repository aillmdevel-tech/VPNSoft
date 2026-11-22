#!/bin/zsh
set -eu
input=$1
destination=$2
[[ -s "$input" ]] || { print -u2 "Missing HEV library: $input"; exit 1; }
# The legacy JNI owner lookup crashes when called on a tunnel coroutine stack.
if LC_ALL=C grep -aFq 'routeOwnerUid' "$input"; then
  input="${0:A:h}/prebuilt/arm64-v8a/libhev-socks5-tunnel.so"
fi
cp "$input" "$destination"
