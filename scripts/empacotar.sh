#!/bin/sh
# Gera dist/baixador-de-videos-<versão>.zip só com o que o Chrome precisa.
set -eu
cd "$(dirname "$0")/.."

versao=$(node -p "require('./manifest.json').version")
saida="dist/baixador-de-videos-$versao.zip"

mkdir -p dist
rm -f "$saida"
zip -qr "$saida" \
  manifest.json background.js common.js content.js hls.js \
  popup.html popup.css popup.js \
  downloader.html downloader.css downloader.js \
  icons lib LICENSE THIRD_PARTY_NOTICES.md README.md

echo "$saida"
