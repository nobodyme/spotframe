#!/usr/bin/env python3
"""Build Spotframe: fold the Claude guide into the page, and write the guide on its own.

    scripts/build.py [URL]      -> build/spotframe.html, build/SKILL.md, build/sample.mp4

URL is the artifact the build is published to; the guide points Claude at it.
Without one, it builds for the original at UnQhkBPLBhUCkUjZWRb8t6.
"""
import pathlib
import re
import shutil
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
URL = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else "https://claude.ai/artifact/UnQhkBPLBhUCkUjZWRb8t6"
if not re.fullmatch(r"https://claude\.ai/(code/)?artifact/[A-Za-z0-9-]+", URL):
    sys.exit(f"not a claude.ai artifact link: {URL}")

skill = (ROOT / "src/skill.md").read_text().replace("@@URL@@", URL)
assert "</script" not in skill.lower(), "the guide can't contain </script>"
html = (ROOT / "src/app.html").read_text().replace("@@SKILL@@", skill)

out = ROOT / "build"
out.mkdir(exist_ok=True)
(out / "spotframe.html").write_text(html)
(out / "SKILL.md").write_text(skill.strip() + "\n")
shutil.copyfile(ROOT / "src/sample.mp4", out / "sample.mp4")
print(f"built {out / 'spotframe.html'} ({len(html):,} bytes) for {URL}")
