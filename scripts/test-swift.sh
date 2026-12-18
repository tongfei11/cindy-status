#!/bin/bash
set -euo pipefail
mkdir -p .build
suite() {
  local name="$1"
  shift
  xcrun swiftc native/status/Magpie.swift "$@" "tests/${name}Native.swift" -o ".build/test-${name}"
  ".build/test-${name}"
}
suite Magpie native/status/{Usage,Preferences}.swift
suite Direct native/status/Direct*.swift
suite Bridge native/status/Bridge*.swift
suite Codex native/status/ASR.swift native/status/Codex*.swift
