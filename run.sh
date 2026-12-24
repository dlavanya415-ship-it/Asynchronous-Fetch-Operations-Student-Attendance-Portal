#!/usr/bin/env bash
set -euo pipefail

# One-command validate, test, and run script for Student Attendance Portal.
# Usage:
#   ./run.sh              # Validate, test, and start server on port 3000
#   ./run.sh --check-only # Run validation and tests only (no server)
#   ./run.sh --port 4000  # Validate, test, and start server on custom port

CHECK_ONLY=false
PORT="${PORT:-3000}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-only)
      CHECK_ONLY=true
      shift
      ;;
    --port)
      PORT="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1"
      echo "Usage: ./run.sh [--check-only] [--port <number>]"
      exit 1
      ;;
  esac
done

echo "[1/4] Validating config/attendance.config.json..."
node --input-type=module -e "
  import { readFileSync } from 'node:fs';
  import { validateConfig } from './src/core/validation.mjs';
  const raw = JSON.parse(readFileSync('./config/attendance.config.json', 'utf8'));
  const cfg = validateConfig(raw);
  console.log('  Config OK: datasetSize=' + cfg.datasetSize + ', origins=' + cfg.apiAllowList.origins.join(', '));
"

echo "[2/4] Checking JavaScript module syntax..."
for file in src/app.mjs src/api/externalClient.mjs src/core/attendanceEngine.mjs src/core/validation.mjs src/ui/domRenderer.mjs scripts/serve.mjs tests/asyncEngine.test.mjs; do
  node --check "$file"
done
echo "  Syntax OK"

echo "[3/4] Running static XSS & unsafe-sink check..."
if grep -rnIE '\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function)\b' src/; then
  echo "  ERROR: Unsafe DOM/eval sink detected!"
  exit 1
fi
echo "  Safety check OK (zero unsafe sinks)"

echo "[4/4] Running automated edge-case tests..."
node --test tests/asyncEngine.test.mjs

if [[ "$CHECK_ONLY" == true ]]; then
  echo "All checks and tests passed."
  exit 0
fi

echo "Starting zero-dependency Student Attendance Portal on port ${PORT}..."
PORT="$PORT" exec node scripts/serve.mjs
