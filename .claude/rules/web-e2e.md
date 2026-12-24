---
paths:
  - "apps/web/e2e/**"
  - "apps/web/playwright.config.ts"
---

# Browser tests

Paths that start with `src/` or `e2e/` are in `apps/web`.

* Playwright runs latency-gated specs (`screener.spec.ts`, < 50 ms scans) in the
  `chrome-timed` project, after every other spec and alone: next to the agent spec's Python
  subprocesses and the alert spec's OMS the best repeat scan measured 61 ms, alone 25–31 ms.
* Shell: E2E specs drive the UI through `apps/web/e2e/shell.ts` (`pickTool`, `pickSymbol`, `pickTimeframe`, `pickLayout`,
  `setIndicators`, `setSync`, `openPanel`, `resizePanel`, `openDataMenu`). Status lines (`status`, `lake-status`,
  `live-persisted`, …) live in the closed Data menu: `toHaveText` reads them, but `waitFor` needs `{ state: 'attached' }`.
  The right rail's `panel-book` is the order book, `panel-orderflow` the footprint and DOM ladder.
  The open right panel and its width persist (`qt.shell.right-panel`, `qt.shell.panel-widths`) and its rail button
  toggles, so after a reload use `openPanel`, never a bare click.
* E2E: an init script (`page.addInitScript`) runs before `document.documentElement` exists; an error there skips the rest of it
  silently. Keep what it records on `window`.
