#!/bin/bash
# kill, rebuild ui+exe, relaunch on sample with isolated data
export PATH="$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")/.."
taskkill //F //IM emde.exe >/dev/null 2>&1; sleep 1
npm run build 2>&1 | grep -E "error" 
cargo build 2>&1 | grep -E "^error" -A8
[ "$1" = "keep" ] || rm -rf "$TEMP/emde-test-data"
pwsh -NoProfile -File tools/run.ps1 -AppArgs "$(pwd)\tools\sample\sample.md" >/dev/null
