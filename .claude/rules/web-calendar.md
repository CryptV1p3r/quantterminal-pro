---
paths:
  - "apps/web/src/calendar/**"
  - "apps/web/calendarFeeds.ts"
  - "apps/web/feedsPlugin.ts"
  - "apps/web/e2e/calendar.ts"
  - "apps/web/e2e/calendar.spec.ts"
---

# Economic calendar

Paths that start with `src/` or `e2e/` are in `apps/web`.

* No source lets a page of another site read it, so the app's own server asks them (`calendarFeeds.ts`, `/feeds/calendar/<id>.json`, in
  `vite` and `vite preview`). The page sends an id and never an address. The desktop shell has no server: it keeps the file import.
* Sources (`src/calendar/sources.ts`), all keyless: Forex Factory's export of the present week for events, forecasts and previous
  figures, and the statistical offices and central banks for actual figures and the dates of the weeks ahead. The export has no actual
  figures and no other week, and its host refuses an address that asks more than twice in five minutes. The keyless BLS API answers 25
  requests a day per address (a cloud container shares its address with others): every BLS series goes into one request. `mannersOf`
  holds these limits for all pages together, so never fetch a source beside `CalendarFeeds`.
* `www.bls.gov` refuses programs (403 with a note on its policy), so its release dates are typed into `blsSchedule.ts` from the schedule
  it announces each autumn. The table ends in December 2027: add the next year then. Do not send a browser's User-Agent instead.
* `CalendarFeeds` follows a redirect only within the same site and stops reading at 12 MB: an answer must not lead the server to the OMS or
  another address on the computer it runs on. Texts of a source reach the page as text, never as HTML.
* BEA's API needs a key, its files do not. `NipaDataM.txt` is 37 MB, sorted by series code: `lastLines` finds a code by halving the file with
  range requests, and reads it again only when `Last-Modified` changes.
* An event the calendar knows is an entry of `INDICATORS` (`indicators.ts`): the title in the export, the title in its office's release
  calendar, the series and how it becomes the quoted figure (change on the month, on the year, in thousands). `lag` says which period comes out
  when. A central bank's decision is an event of its own even when its calendar lists only coming ones. Without a series an event shows
  forecast and previous only, and its details say so.
* A figure belongs to an event only if its period is the one due then (`periodAt`, `isOut`): offices answer with last month's until the
  new one is there, and a wrong actual is worse than none. `plan` is a pure function of the stored events and the answers; test there.
* Left out because of their terms, or because they failed: TradingView and Nasdaq (terms), FRED (a key, and terms against storing), DBnomics (weeks behind),
  Census's API (a key), EIA (refuses scripts), the Bank of England and the Bank of Canada (their decisions show no actual figure).
* Live events have ids that start with `live:` and a source of their own. `plan` changes and removes only those, never an imported event, so one
  release can stand twice when a FRED file is imported.
* Tests: made-up answers in the shape of the real ones in `src/calendar/samples.ts` and `e2e/calendar.ts`. Never commit a downloaded one. A spec
  that opens the calendar calls `installCalendar`, or the run asks the real offices; it also sets the page's clock, which `{ clock: false }` leaves alone.
* To see it with the real sources behind this container's proxy: `NODE_USE_ENV_PROXY=1 node node_modules/vite/bin/vite.js preview` in `apps/web`
  (Node's `fetch` ignores the proxy otherwise, and every source says it could not be reached).
