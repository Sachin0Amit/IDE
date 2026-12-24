#!/usr/bin/env python3
"""Generate src-tauri/icons/icon.icns from the existing PNG icons.

Builds a valid ICNS container (magic 'ICNS' + u32 BE total length, then
PNG-encoded chunks: icp4 16, icp5 32, icp6 64, ic07 128, ic08 256,
ic09 512, ic10 1024) so Tauri can bundle the macOS .app/.dmg without a
signed icns toolchain. Run from the repository root:

    python3 scripts/make-icns.py
"""
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / "src-tauri" / "icons"

def main() -> None:
    src = Image.open(ICONS / "icon.png").convert("RGBA")
    sizes = {
        b"icp4": 16,
        b"icp5": 32,
        b"icp6": 64,
        b"ic07": 128,
        b"ic08": 256,
        b"ic09": 512,
        b"ic10": 1024,
    }
    chunks: list[tuple[bytes, bytes]] = []
    for code, size in sizes.items():
        im = src.resize((size, size), Image.LANCZOS)
        import io
        buf = io.BytesIO()
        im.save(buf, format="PNG", optimize=True)
        chunks.append((code, buf.getvalue()))

    body = bytearray()
    for code, data in chunks:
        body += code
        body += (8 + len(data)).to_bytes(4, "big")
        body += data

    out = b"ICNS" + (8 + len(body)).to_bytes(4, "big") + bytes(body)
    (ICONS / "icon.icns").write_bytes(out)
    print(f"wrote {ICONS / 'icon.icns'} ({len(out)} bytes)")

if __name__ == "__main__":
    main()
