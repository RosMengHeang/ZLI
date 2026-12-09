#!/bin/sh
# Builds node-pty's Linux add-on for zli-host.js and copies it to $1/pty.node. node-pty publishes no Linux
# builds, so this compiles it. CI runs it in Debian 11 (glibc 2.31), and the result loads on any newer Linux.
# Usage: build-pty.sh <output dir> <node-pty version>
set -eu
out="$1"
version="$2"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
npm init -y >/dev/null
npm install --no-audit --no-fund --ignore-scripts "node-pty@$version"
# node-pty ships no Linux build, so compile it here instead of trusting its install script to run.
(cd node_modules/node-pty && npx --yes node-gyp@11.5.0 rebuild --release)
addon="node_modules/node-pty/build/Release/pty.node"
test -f "$addon"
mkdir -p "$out"
cp "$addon" "$out/pty.node"
strip --strip-unneeded "$out/pty.node"
# The newest glibc symbol the add-on needs; a host with an older glibc cannot load it.
objdump -T "$out/pty.node" | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -1
