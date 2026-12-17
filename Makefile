# Shortcuts for the common commands. Run `make help` to list them.
.PHONY: help build e2e verify ux screenshots clean

help:
	@echo "make build    Build build/spotframe.html and build/SKILL.md from src/"
	@echo "              URL=https://claude.ai/artifact/<id> builds for your own copy"
	@echo "make e2e      Run the end-to-end test (headless Chromium, ~30 s)"
	@echo "make verify   Build, then the end-to-end test"
	@echo "make ux       Build, then walk every state of the app and save a picture of each in build/ux/ (~2.5 min)"
	@echo "make screenshots  Redraw the icon and record the README GIF"
	@echo "make clean    Delete build output"

build:
	python3 scripts/build.py $(URL)

e2e: build
	node tests/e2e/run.mjs

verify: e2e
	@echo "✓ End-to-end passed. Still check by hand what DEVELOPMENT.md's 'Manual checks' lists."

ux: build
	node tests/ux/capture.mjs

screenshots: build
	node scripts/screenshots.mjs

clean:
	rm -rf build
