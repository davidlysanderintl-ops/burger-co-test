#!/usr/bin/env python3
"""Re-inject the web-test recorder shell into index.html.

Run after replacing the package files in this deploy repo:
    python3 inject-recorder.py
Idempotent: inserts <script src="recorder.js"></script> before
the engine script (audio hook must precede engine start) only
if not already present. recorder.js itself is never overwritten
by package deploys; the TapTap package must not contain it.
"""
import pathlib
import sys

html_path = pathlib.Path(__file__).with_name("index.html")
html = html_path.read_text()
tag = '<script src="recorder.js"></script>'
if tag in html:
    print("recorder already injected")
    sys.exit(0)
anchor = '<script src="index.js"></script>'
if anchor not in html:
    sys.exit("engine script anchor not found in index.html")
html = html.replace(anchor, tag + "\n\t\t" + anchor, 1)
html_path.write_text(html)
print("recorder injected before engine script")
