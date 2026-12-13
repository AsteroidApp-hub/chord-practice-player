#!/bin/zsh
# 音源ライブラリ（spessasynth_lib）を更新するときに使います。
set -e
cd "$(dirname "$0")/.."
TMP=$(mktemp -d)
( cd "$TMP" && npm init -y >/dev/null && npm i spessasynth_lib esbuild >/dev/null \
  && printf 'export { WorkletSynthesizer, Sequencer } from "spessasynth_lib";\n' > entry.js \
  && npx esbuild entry.js --bundle --format=esm --minify --outfile=bundle.js )
cp "$TMP/bundle.js" vendor/spessasynth.bundle.js
cp "$TMP/node_modules/spessasynth_lib/dist/spessasynth_processor.min.js" vendor/
cp "$TMP/node_modules/spessasynth_lib/LICENSE" vendor/SPESSASYNTH_LICENSE.txt
rm -rf "$TMP"
echo "更新しました"
