---
description: Run every verification gate (Rust, Python, TypeScript, web E2E) and report the result
---

Run `bash scripts/verify.sh` from the repository root (prefix `QT_SKIP_E2E=1` only if Chrome is
unavailable, and say so). Report which gates ran and their outcome. If any gate fails, show the
failing command and the relevant output, fix the cause, re-run only that gate until it passes,
then run the full script once more. Never mark work complete on a failing or skipped gate.
