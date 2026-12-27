#!/bin/bash
# Public model files only. Writes a fresh directory, never replaces a live model.
set -euo pipefail
if [[ $# != 2 || ! $1 =~ ^(denis|natasha)$ || -e $2 || -L $2 ]]; then
  echo 'Usage: bash deploy/readback/download.sh denis|natasha NEW_DIRECTORY' >&2
  exit 2
fi
voice=$1
destination=$2
revision=6992629d6fdfcf57cbf19cae34e747a532a390f6
pins=$(cd "$(dirname "$0")" && pwd)/voices.sha256
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
base="https://huggingface.co/rhasspy/piper-voices/resolve/$revision/ru/ru_RU/$voice/medium"
for extension in onnx onnx.json; do
  file="ru_RU-$voice-medium.$extension"
  curl -qfsSL --proto '=https' --proto-redir '=https' --max-time 300 --max-filesize 64000000 \
    "$base/$file" -o "$temp/$file"
  awk -v file="$file" '$2 == file' "$pins" | (cd "$temp" && sha256sum --check -)
done
mkdir -m 0755 -- "$destination"
install -m 0444 -- "$temp"/*.onnx "$temp"/*.onnx.json "$destination/"
