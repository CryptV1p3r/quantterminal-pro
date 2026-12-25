---
paths:
  - "apps/desktop/**"
  - "apps/web/src/data/snapshot.ts"
  - "apps/web/public/icons/**"
  - "apps/web/src/shell/appIcon.test.ts"
---

# Desktop shell and app icon

Paths that start with `src/` or `e2e/` are in `apps/web`.

* WebKitGTK (the Linux desktop shell) has no OPFS: the lake runs in memory there and is saved
  as IndexedDB snapshots (`src/data/snapshot.ts`). The shell has no service worker, so Web
  Push is unavailable there (webhooks still work); its origins (`tauri://localhost`,
  `http://tauri.localhost`) must be in the OMS `cors_origins`.
* tauri-driver speaks W3C WebDriver: element references come back under the key
  `element-6066-11e4-a52e-4f735466cecf`.
* WebDriver clicks at coordinates computed before the click, so a layout shift in between (the
  indicator legend wrapping onto a new header line under the Live bar) lands it on a neighbour.
  The desktop smoke test clicks only once an element's box is unchanged between two polls
  (Playwright's "stable" check) and waits for a panel tab's `aria-pressed`; it also waits for
  tauri-driver to exit before deleting the WebKit profile (helpers still flush it: ENOTEMPTY).
* The policy in `tauri.conf.json` also holds for the sandbox of strategies: it needs `blob:` and the hash of that frame's script.
  The smoke test runs a strategy in TypeScript and one in Python there.
* App icon: `apps/desktop/scripts/icons.py` draws the white `BrandMark` on a black tile at every size for the PWA and the desktop
  bundle. Chrome (144 and newer) takes a new icon for an installed app only when the icon's address in the manifest changes, so give
  the files in `public/icons` other names when the picture changes; `appIcon.test.ts` fails when a name has no file.
