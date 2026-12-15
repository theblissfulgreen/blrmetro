#!/usr/bin/env bash
# Copies the app's web files into a folder (for the APK or a live-update bundle) and stamps the version.
# usage: scripts/build-web.sh <output-folder> <version>
set -euo pipefail
OUT="$1"; VER="$2"
rm -rf "$OUT"; mkdir -p "$OUT"
cp index.html privacy.html delete-account.html admin.html manifest.webmanifest metro.json places.json bus.json news.json "$OUT"/
cp -r js icons auth fonts "$OUT"/
# the stamped version tells the app which copy it is running
sed -i "s/__APP_VERSION__/${VER}/" "$OUT/index.html"
grep -q "APP_VERSION='${VER}'" "$OUT/index.html"
echo "built web app version ${VER} in ${OUT}"
