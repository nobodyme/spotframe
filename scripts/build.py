#!/usr/bin/env python3
"""Build Spotframe: fold the Claude guide, its helper and the build's commit into the page, and write the guide and helper on their own.

    scripts/build.py [URL]      -> build/spotframe.html, build/SKILL.md, build/spotframe.sh

URL is the artifact the build is published to; the guide points Claude at it.
Without one, it builds for the original at UnQhkBPLBhUCkUjZWRb8t6.
"""
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
URL = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else "https://claude.ai/artifact/UnQhkBPLBhUCkUjZWRb8t6"
if not re.fullmatch(r"https://claude\.ai/(code/)?artifact/[A-Za-z0-9-]+", URL):
    sys.exit(f"not a claude.ai artifact link: {URL}")

skill = (ROOT / "src/skill.md").read_text().replace("@@URL@@", URL)
assert "</script" not in skill.lower(), "the guide can't contain </script>"
helper = (ROOT / "src/spotframe.sh").read_text()
assert "</script" not in helper.lower(), "the helper can't contain </script>"
# The commit the build comes from, with "+" when the working tree has changes since. Bug reports carry it.
git = lambda *a: subprocess.run(["git", *a], cwd=ROOT, capture_output=True, text=True).stdout.strip()
BUILD = (git("rev-parse", "--short", "HEAD") or "unknown") + ("+" if git("status", "--porcelain") else "")
html = (ROOT / "src/app.html").read_text().replace("@@SKILL@@", skill).replace("@@HELPER@@", helper).replace("@@BUILD@@", BUILD)

out = ROOT / "build"
out.mkdir(exist_ok=True)
(out / "spotframe.html").write_text(html)
(out / "SKILL.md").write_text(skill.strip() + "\n")
(out / "spotframe.sh").write_text(helper)
print(f"built {out / 'spotframe.html'} ({len(html):,} bytes), build {BUILD}, for {URL}")
