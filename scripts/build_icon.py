from pathlib import Path

from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "assets"
SIZE = 256


def build_icon() -> Image.Image:
    image = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    # Keep the Windows-required icon canvas square, but make the visible mark
    # the same wide 16:10 silhouette as a terminal window.
    draw.rounded_rectangle((10, 48, 246, 196), radius=18, fill="#050608", outline="#d7dde2", width=7)

    pink = "#ff4fb4"
    draw.line((51, 91, 82, 122, 51, 153), fill=pink, width=14, joint="curve")
    draw.line((103, 155, 157, 155), fill=pink, width=14)
    return image


if __name__ == "__main__":
    ASSETS.mkdir(parents=True, exist_ok=True)
    icon = build_icon()
    icon.save(ASSETS / "remote-control.png")
    icon.save(ASSETS / "remote-control.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
