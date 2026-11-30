# Shortcuts for the common commands. Run `make help` to list them.
.PHONY: help build e2e verify clean

help:
	@echo "make build    Build build/spotframe.html and build/SKILL.md from src/"
	@echo "make e2e      Run the end-to-end test (headless Chromium, ~30 s)"
	@echo "make verify   Build, then the end-to-end test"
	@echo "make clean    Delete build output"

build:
	python3 scripts/build.py

e2e: build
	node tests/e2e/run.mjs

verify: e2e
	@echo "✓ End-to-end passed. Still check by hand what README.md's 'Manual checks' lists."

clean:
	rm -rf build
