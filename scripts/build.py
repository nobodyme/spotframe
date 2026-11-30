#!/usr/bin/env python3
"""Build Spotframe: fold the Claude guide into the page, and write the guide on its own.

    scripts/build.py            -> build/spotframe.html, build/SKILL.md, build/sample.mp4
"""
import pathlib
import shutil

ROOT = pathlib.Path(__file__).resolve().parent.parent
URL = "https://claude.ai/artifact/UnQhkBPLBhUCkUjZWRb8t6"

skill = (ROOT / "src/skill.md").read_text().replace("@@URL@@", URL)
assert "</script" not in skill.lower(), "the guide can't contain </script>"
html = (ROOT / "src/app.html").read_text().replace("@@SKILL@@", skill)

out = ROOT / "build"
out.mkdir(exist_ok=True)
(out / "spotframe.html").write_text(html)
(out / "SKILL.md").write_text(skill.strip() + "\n")
shutil.copyfile(ROOT / "src/sample.mp4", out / "sample.mp4")
print(f"built {out / 'spotframe.html'} ({len(html):,} bytes)")
