#!/usr/bin/env python3
# Generates web/domains/pcb/editor/newstroke-bearings.ts from common/newstroke_font.cpp: each glyph's left and right
# bearing (the first two characters of its newstroke_font[] string), which is all STROKE_FONT::GetTextAsGlyphs needs for
# a glyph's advance.  Run from server/: python3 scripts/gen_newstroke_bearings.py
import os, re, sys
HERE = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(HERE, '..', '..', 'common', 'newstroke_font.cpp'), encoding='utf-8').read()
start=src.index('newstroke_font[]')
body=src[start:]
# C string literals, one per glyph (each line holds one "..." then a comment)
pairs=[]
for line in body.split('\n'):
    m=re.match(r'\s*"((?:[^"\\]|\\.)*)"',line)
    if m:
        s=m.group(1).encode().decode('unicode_escape')
        pairs.append(s[:2])
print(len(pairs),file=sys.stderr)
runs=[]
for p in pairs:
    if runs and runs[-1][0]==p: runs[-1][1]+=1
    else: runs.append([p,1])
print(len(runs),file=sys.stderr)
out=''.join((p if n==1 else '%s%d,'%(p,n)) for p,n in runs)
print(len(out),file=sys.stderr)
import json
pstr=''.join(p for p,n in runs)
counts=[n for p,n in runs]
ts='''// GENERATED from common/newstroke_font.cpp by scripts/gen_newstroke_bearings.py: the first two characters of every glyph of
// newstroke_font[] (the left and right bearing, coded as value + 'R'), run-length coded.  STROKE_FONT::loadNewStrokeFont
// reads glyph j (code point 0x20 + j) width as ( c1 - 'R' ) * STROKE_FONT_SCALE - ( c0 - 'R' ) * STROKE_FONT_SCALE.
/** newstroke_font_bufsize */
export const NEWSTROKE_GLYPH_COUNT = %d;
/** each run's bearing pair, two characters per run */
export const NEWSTROKE_BEARING_RUNS = %s;
/** how many consecutive glyphs share each run's pair */
export const NEWSTROKE_BEARING_COUNTS: readonly number[] = %s;
''' % (len(pairs), json.dumps(pstr), json.dumps(counts,separators=(',',':')))
open(os.path.join(HERE, '..', 'web', 'domains', 'pcb', 'editor', 'newstroke-bearings.ts'), 'w').write(ts)
