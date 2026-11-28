# Site Photo Pins

Offline iPad web app for site photo documentation: import a floor plan PDF, drop photo / 360 / video pins, and attach media and notes to each pin.

**Status: Stage 1 (test build).** Plan import, pins, capture, custom fields and on-device storage. Report and export arrive in Stage 2. Until then, data exists only on the iPad.

## Data handling
- All plans, photos and notes are stored **only on the device** (browser storage). Nothing is uploaded anywhere.
- This repository holds **app code only**. Never commit plans, photos, reports or exports.

## Pin types
| Pin | ID | Holds |
|---|---|---|
| Photo | S-001 | Multiple still photos (S-001-1, S-001-2, …) |
| 360 | R-01 | One equirectangular 360 image (e.g. Ricoh Theta Z1 JPEG) |
| Video | V-01 | One video clip |

Each pin has one direction arrow, notes, and custom fields from the job's field template. Fields marked *sticky* carry forward to the next new pin.

## Updating the offline file list
After changing any file, run `python3 tools/build_sw.py` so the offline cache picks up the new version.

## Third-party code
- pdf.js (Mozilla, Apache 2.0) — `vendor/pdfjs`
- Pannellum (MIT) — `vendor/pannellum`
