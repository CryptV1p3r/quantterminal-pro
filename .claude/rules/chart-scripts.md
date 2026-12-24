---
paths:
  - "crates/quant-core/src/script/**"
  - "crates/quant-core/tests/script.rs"
  - "schemas/scripts/**"
  - "apps/web/src/scripts/**"
  - "apps/web/src/collab/keptList.ts"
  - "packages/sdk-python/src/quantterminal/script.py"
---

# Chart scripts (`crates/quant-core/src/script`, `apps/web/src/scripts`)

* An engine of our own for the Pine language: `lexer` → `parse` → `compile` (names, types, one copy of a function per written call)
  → `vm` (the program once per bar) → `output`. The rules are in `script/mod.rs`. Never copy TradingView's scripts, docs or icons, nor
  PineTS (AGPL), and never call ours "Pine Script" (a trademark): "the Pine language" says what it reads.
* `library.rs` is the one list of functions, variables and constants: signatures, help texts and the editor's suggestions all come
  from it (`reference()`), so a name the engine lacks is never suggested. What is known but missing goes in `MISSING` with a reason in
  plain words. `ta.*` is held to the catalog's indicators in `tests/script.rs`.
* Nothing a script does may panic or hang: every statement burns fuel (`fuel` for the run, `bar_fuel` for one bar), nesting is
  capped in the parser, collections and drawings in the heap. Places in findings are code points, not UTF-16 units (`unitsOf`).
* Web: a script on a chart is an indicator with the id `script_<id>`, its inputs in `params`, its look in `styles` by output name.
  Charts run the saved `source` from the workspace document (`scripts` map); the editor holds a draft in local storage.
  `ScriptRunner` runs each script, series and inputs once, in at most three workers, on the newest 20,000 bars, and rests between
  runs three times as long as one takes. The last picture stays until the next one is there.
* Drawing: `scene.ts` turns a run and the user's styles into plots, `paintPlots.ts`/`paintDrawings.ts` paint them through
  `ScriptPrimitive`. What lies behind the candles (the language's default) hangs on an unseen series with `setSeriesOrder(0)`
  (`IndicatorLayer.floor`): a primitive with `zOrder: 'bottom'` would lie under the grid. The lowest series also formats the price
  scale, so the floor takes the main series' `priceFormat`.
* A script may be a stranger's, and the engine's caps still leave enough to hold up the page. What draws, measures or tells its
  output has limits of its own: texts are cut in `setText`, tables are measured once per run and size and painted only where they
  show, and `ScriptRings` tells one notice per script every five seconds at most.
* Alerts of scripts ring only for bars newer than the last look (`alerts.ts`), never for the past, and never in a replay.
* A list kept in the workspace document goes through `KeptList` (`src/collab/keptList.ts`): it knows what the document held when the
  page opened, so an item deleted right after a reload stays deleted.
