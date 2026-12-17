"""Draws the QuantTerminal Pro icon (candles on a dark tile) at every size the PWA manifest and
the Tauri bundle use. Run it with any Python that has Pillow:
``python3 apps/desktop/scripts/icons.py``. The outputs are committed; no build step runs this."""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[3]
WEB = ROOT / "apps/web/public/icons"
TAURI = ROOT / "apps/desktop/src-tauri/icons"
BACKGROUND = (15, 20, 26, 255)
UP = (38, 166, 154, 255)
DOWN = (239, 83, 80, 255)
ACCENT = (79, 195, 247, 255)


def draw(size: int, *, maskable: bool = False) -> Image.Image:
    scale = 4  # draw large, then downsample for smooth edges
    s = size * scale
    image = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(image)
    if maskable:
        d.rectangle((0, 0, s, s), fill=BACKGROUND)
        inset = s * 0.2  # the safe zone of a maskable icon
    else:
        d.rounded_rectangle((0, 0, s - 1, s - 1), radius=s * 0.22, fill=BACKGROUND)
        inset = s * 0.12
    w = s - 2 * inset

    def x(f: float) -> float:
        return inset + w * f

    def y(f: float) -> float:
        return inset + w * f

    candles = [  # (center, wick top, body top, body bottom, wick bottom, color)
        (0.2, 0.42, 0.52, 0.78, 0.88, DOWN),
        (0.5, 0.2, 0.3, 0.62, 0.74, UP),
        (0.8, 0.06, 0.14, 0.42, 0.56, UP),
    ]
    body = w * 0.16
    for cx, wt, bt, bb, wb, color in candles:
        d.line((x(cx), y(wt), x(cx), y(wb)), fill=color, width=max(1, int(w * 0.035)))
        d.rectangle((x(cx) - body / 2, y(bt), x(cx) + body / 2, y(bb)), fill=color)
    d.line(
        [(x(0.04), y(0.9)), (x(0.35), y(0.66)), (x(0.62), y(0.5)), (x(0.96), y(0.22))],
        fill=ACCENT,
        width=max(1, int(w * 0.03)),
    )
    return image.resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    WEB.mkdir(parents=True, exist_ok=True)
    TAURI.mkdir(parents=True, exist_ok=True)
    draw(192).save(WEB / "icon-192.png")
    draw(512).save(WEB / "icon-512.png")
    draw(512, maskable=True).save(WEB / "icon-maskable-512.png")
    draw(180, maskable=True).save(WEB / "apple-touch-icon.png")
    draw(32).save(WEB / "favicon-32.png")
    for name, size in [
        ("32x32.png", 32),
        ("128x128.png", 128),
        ("128x128@2x.png", 256),
        ("icon.png", 512),
    ]:
        draw(size).save(TAURI / name)
    big = draw(1024)
    big.save(
        TAURI / "icon.ico",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    big.save(TAURI / "icon.icns")


if __name__ == "__main__":
    main()
