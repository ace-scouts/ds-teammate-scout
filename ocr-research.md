# OCR best-practices research — DS Teammate Scout roster extraction
Dec 24, 2026. Research only, no code changes.

## Current state (read from docs/app.js)
- Tesseract.js worker, `tessedit_pageseg_mode: "11"` (sparse text), plain `data.text` only.
- Team-box crop capped at 1920 wide (downscale only, never upscale), no preprocessing:
  no invert, grayscale, threshold, border, whitelist, dictionary-off, confidence, or word boxes.
- Roster/slots reconstructed by parsing raw text lines; guard confirms some changes.

That combination explains the failure classes:
- **Invented names (yahoolian, teerex):** PSM 11 is "find as much text as possible in no
  particular order" — it actively hunts text in portraits, chrome, dropdowns, backgrounds.
  Dictionary (DAWG) then pulls garbage toward plausible English words.
- **Fragments (lon, Lia):** clan-tag second line / chrome partially read; text parsing has
  no position/confidence to reject them.
- **Dropped host (Killpretty):** `(Host)` suffix + line merging breaks text patterns.
- **Slow guard:** compensating in logic for untrustworthy reads; confirmation delays.

## Ranked recommendations

### 1. OCR per slot, not per team box — PSM 7 (single line) [highest impact]
Geometry is known: 3 slots/team at fixed fractions. Crop each slot's name column only
(exclude portrait left, race dropdown right), OCR 6 small crops with PSM 7.
PSM tells layout analysis what to expect before recognition; 7 = single text line,
6 = uniform block, 11 = sparse scattered text [2][3]. A slot crop physically cannot
invent a 4th player, read a portrait, or merge two players. EMPTY slot = OCR "EMPTY"
or near-blank crop = occupancy ground truth per slot.
Cost: 6 recognize() calls vs 2; each crop ~1/6 area. Measure; if slower, OCR only
slots whose signature changed (see #7). Expected: kills invented names + fragments
structurally, host suffix becomes trivial strip on a known single line.

### 2. Use word boxes + confidence, assign by y/x position [high]
Request structured output: `worker.recognize(canvas, {}, {blocks:true})`, flatten
blocks→paragraphs→lines→words; each word has text, confidence 0–100, bbox x0/y0/x1/y1
(since v6, text-only unless requested) [5][6]. Then:
- Assign word to slot by bbox center-y within team box (slot bands), not line order.
- Gate: drop words confidence <60 (common flag threshold [1][6]); tune 50–70 on real lobbies.
- Gate by position: name words start at known x (~name column); clan line is second
  smaller line under name (y offset + smaller height) — classify by bbox height/y, don't parse.
- Gate by size: word height far from name font height = chrome/fragment, drop.
Expected: lon/Lia (low conf, wrong y/height) rejected with evidence, not heuristics;
debug overlay can draw boxes+conf — diagnosability jumps.

### 3. Preprocess: invert + grayscale + upscale + white border [high]
Tesseract 4+/5 expects dark text on light background; invert light-on-dark UI [4].
Works best ≥300 DPI, cap height ~20–30px; upscale small text 2–3× [4][7].
Game-UI pipeline precedent: crop → upscale ×2 → grayscale → invert → contrast →
Otsu threshold; dark crisp text on light bg; tight crop = biggest accuracy win [1].
Implement on canvas before recognize: draw crop at 2× (1080p; 1× at 4K already large),
grayscale, invert, add ~10px white border (tight crops without border miss text [4]).
Threshold: A/B test Otsu-style binarize vs grayscale-invert only — Tesseract binarizes
internally (Otsu; v5 adaptive/Sauvola via thresholding_* params [4]); external threshold
can hurt glowing/gradient SC2 text. Keep whichever wins on saved lobby screenshots.
Expected: fewer misreads (SASSQUATCH→ShssaUATOH class), higher confidence separation
between real names and garbage, making #2 gates reliable.

### 4. Color-segment instead of pure grayscale [medium-high, SC2-specific]
Name text is bright cyan/white; EMPTY is gray; clan is dimmer cyan; portraits are
full-color. Mask pixels by brightness+hue (keep near-white/cyan, blacken rest) before
invert. This deletes portrait art and panel texture — the raw material of invented
names — better than luminance threshold. Game OCR guides: remove non-text objects
from OCR input; every object removed increases accuracy; per-region profiles [8].
Risk: race-colored or highlighted names; validate against screenshots, keep fallback.

### 5. Disable dictionary; whitelist charset [medium]
Usernames aren't dictionary words: `load_system_dawg=0`, `load_freq_dawg=0` improves
non-dictionary text (codes/identifiers) per official docs [4][9]. This directly fights
yahoolian/teerex-style dictionary-shaped inventions and SASSQUATCH mangling.
`tessedit_char_whitelist` = alphanumerics + `<>()-_` etc. Caveat: weakly enforced on
LSTM engine, and destructive if charset wrong [3] — test, don't trust alone.
Also consider user-words = known names (self, feed roster, recent players) if
tesseract.js exposes it; else fuzzy-match OCR output against feed/ds-rating names
(already partially done via feed cross-check).

### 6. Anchor/occupancy from pixels, not text [medium]
Don't OCR what can be measured: EMPTY occupancy via template/pixel check in slot's
right-center region; slot row boundaries via horizontal separator lines / panel color
projection. Anchor detection makes ROI resolution/UI-scale independent [8].
Occupancy cap already shipped; pixel occupancy makes it independent of OCR reading
"EMPTY" correctly. Also validates box calibration: if anchors not found, warn
"boxes misaligned" instead of inventing roster.

### 7. Change detection per slot + temporal voting for spelling only [medium, speed]
Current: per-box signature, 1s frame check, OCR changed box. Extend to per-slot
signatures: OCR only changed slots (join/leave/switch = 1–2 slots), rest cached.
Never OCR every frame; frame cache + ROI manager is standard game-OCR architecture [8].
Temporal voting: apply roster presence immediately (speed), but vote on name spelling
across passes (confidence-weighted) — a name seen 3× at high conf replaces a 1× low-conf
variant. Single-frame OCR is unreliable; weighted voting confidence+occurrence+
dictionary removes most errors [8]. This lets guard shrink-confirmation relax:
presence from occupancy pixels (#6), spelling from voting, no 15s holds.

### 8. PSM fallback ladder + A/B harness [process]
Keep PSM 11 only for full-frame fallback (boxes off). Team box = PSM 6 if per-slot
proves too slow. Build offline test set: saved lobby screenshots (exact 4K shot,
phone photos cropped, synthetic_lobby.png) with known rosters; score each variant
(preprocess × PSM × dictionary) on name accuracy + invented-name count + ms/pass.
No variant ships on vibes; speed budget: time-to-verdict at full lobby.

## Expected impact map
| Failure | Fix | Mechanism |
|---|---|---|
| yahoolian/teerex invented | #1 #4 #5 #2 | no portrait/chrome in crop; no dictionary pull; conf/position gates |
| lon/Lia fragments | #1 #2 | clan line classified by y/height; low-conf dropped |
| Killpretty dropped | #1 #3 | single-line crop, host strip, better contrast |
| SASSQUATCH misread | #3 #5 #7 | invert/upscale, no dictionary, spelling vote + feed fuzzy |
| Slow guard | #6 #7 #1 | occupancy pixels + per-slot OCR; presence instant, confirm only spelling |

## Sources
[1] Game Screenshot OCR pipeline/presets, confidence flag <60: https://calcpark.com/game-screenshot-ocr
[2] Tesseract man page PSM list, whitelist: https://github.com/tesseract-ocr/tesseract/blob/main/doc/tesseract.1.asc
[3] PSM/whitelist tuning, LSTM whitelist caveat: https://github.com/mamonet/ocr-pipeline-optimizer/blob/HEAD/docs/tesseract-tuning.md
[4] Official ImproveQuality (invert, rescale, binarise, border, dictionary-off): https://tesseract-ocr.github.io/tessdoc/ImproveQuality.html
[5] tesseract.js word boxes, blocks output v6+: https://textdet.com/guides/tesseract-text-detection
[6] tesseract.js blocks/confidence/bbox usage: https://loopaloo.com/blog/client-side-ocr-how-it-works/
[7] Preprocessing order, upscale, adaptive threshold, border: https://simpleprog.com/topics/web-scraping/ocr-extraction
[8] Game OCR architecture: ROI, anchors, per-region profiles, temporal voting: https://raw.githubusercontent.com/ThatVivi/4ViviTools/eb8ace6277e64b8248e6b642855ccabcfe3566b0/Ragnarok%20Online%20OCR%20Engineering%20Guide.pdf
[9] load_system_dawg/load_freq_dawg params: https://manpages.opensuse.org/Tumbleweed/tesseract-ocr/tesseract.1.en.html
