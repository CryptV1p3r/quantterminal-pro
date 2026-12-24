"""Draws the QuantTerminal Pro icon (the white symbol on a black tile) at every size the PWA and the
Tauri bundle use. The symbol is ``BrandMark`` in ``apps/web/src/shell/icons.tsx``, a candle whose
wick turns into the tail of a Q: keep the figures in ``draw`` the same as there.

Run it with any Python that has Pillow: ``python3 apps/desktop/scripts/icons.py``. The outputs are
committed; no build step runs this. An installed app takes a new icon only when the icon's address
changes, so give the web files other names when the picture changes (``WEB_FILES``, ``index.html``,
``vite.config.ts``, ``usePriceAlerts.ts``)."""

from math import hypot
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[3]
WEB = ROOT / "apps/web/public/icons"
TAURI = ROOT / "apps/desktop/src-tauri/icons"
TILE = (0, 0, 0, 255)
SYMBOL = (255, 255, 255, 255)
STROKE = 1.6
SIZE = 17 + STROKE  # the symbol's frame with its line, in the units of its 24 x 24 view box

WEB_FILES = [  # name, size, square to the edges, the symbol's share of the width
    ("q-32.png", 32, False, 0.76),
    ("q-192.png", 192, False, 0.68),
    ("q-512.png", 512, False, 0.68),
    ("q-maskable-512.png", 512, True, 0.6),  # inside the circle that a launcher may cut out
    ("q-apple-touch.png", 180, True, 0.64),  # iOS rounds the corners itself
]
TAURI_FILES = [("32x32.png", 32), ("128x128.png", 128), ("128x128@2x.png", 256), ("icon.png", 512)]
ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]


def draw(size: int, *, square: bool = False, share: float | None = None) -> Image.Image:
    if share is None:
        share = 0.76 if size <= 48 else 0.68  # small icons need a larger symbol to stay readable
    s = size * (8 if size <= 512 else 4)  # draw large, then downsample for smooth edges
    image = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(image)
    if square:
        d.rectangle((0, 0, s, s), fill=TILE)
    else:
        d.rounded_rectangle((0, 0, s - 1, s - 1), radius=s * 0.22, fill=TILE)
    unit = s * share / SIZE
    half = STROKE / 2

    def at(*points: tuple[float, float]) -> list[tuple[float, float]]:
        return [(s / 2 + (x - 12) * unit, s / 2 + (y - 12) * unit) for x, y in points]

    # The frame, the candle and its upper wick, which ends round.
    frame = at((3.5 - half, 3.5 - half), (20.5 + half, 20.5 + half))
    d.rounded_rectangle(frame, radius=(5 + half) * unit, outline=SYMBOL, width=round(STROKE * unit))
    d.rounded_rectangle(at((9.5, 7.5), (14.5, 15)), radius=unit, fill=SYMBOL)
    wick = at((12 - half, 5.5 - half), (12 + half, 9))
    d.rounded_rectangle(wick, radius=half * unit, fill=SYMBOL)

    # The lower wick: down to (12, 17.5), then out to (17.5, 21), with a sharp bend and a round end.
    dx, dy = 5.5 / hypot(5.5, 3.5), 3.5 / hypot(5.5, 3.5)
    side = (dy * half, -dx * half)  # from the middle of the tail to its upper edge
    bend = half * (1 - dy) / dx  # how far the bend's corners lie above and below its middle
    d.polygon(
        at(
            (12 - half, 14),
            (12 + half, 14),
            (12 + half, 17.5 - bend),
            (17.5 + side[0], 21 + side[1]),
            (17.5 - side[0], 21 - side[1]),
            (12 - half, 17.5 + bend),
        ),
        fill=SYMBOL,
    )
    d.ellipse(at((17.5 - half, 21 - half), (17.5 + half, 21 + half)), fill=SYMBOL)
    return image.resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    WEB.mkdir(parents=True, exist_ok=True)
    TAURI.mkdir(parents=True, exist_ok=True)
    for name, size, square, share in WEB_FILES:
        draw(size, square=square, share=share).save(WEB / name, optimize=True)
    for name, size in TAURI_FILES:
        draw(size).save(TAURI / name, optimize=True)
    ico = [draw(size) for size in ICO_SIZES]
    ico[-1].save(TAURI / "icon.ico", sizes=[(n, n) for n in ICO_SIZES], append_images=ico[:-1])
    draw(1024).save(TAURI / "icon.icns")


if __name__ == "__main__":
    main()
