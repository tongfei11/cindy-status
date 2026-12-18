#!/bin/bash
set -euo pipefail
mkdir -p dist/swift
suite() {
  local name="$1"
  shift
  swiftc native/status/Magpie.swift "$@" "tests/${name}Native.swift" -o "dist/swift/test-${name}"
  "dist/swift/test-${name}"
}
suite Magpie native/status/{Usage,Preferences}.swift
suite Direct native/status/Direct*.swift
suite Bridge native/status/Bridge*.swift
suite Codex native/status/ASR.swift native/status/Codex*.swift
