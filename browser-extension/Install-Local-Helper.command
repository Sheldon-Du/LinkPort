#!/bin/sh
set -eu

if [ "$(/usr/bin/uname -s)" != Darwin ]; then
  printf '%s\n' '请在 Mac 上运行此文件。' >&2
  exit 1
fi

folder=$(CDPATH='' cd -P "$(dirname "$0")" && pwd)
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
unset NODE_OPTIONS NODE_PATH

operation=${1-}
case "$operation" in
  ''|--unregister) ;;
  *) printf '%s\n' '此脚本只接受 --unregister 选项。' >&2; exit 1 ;;
esac

node_ready() {
  [ -n "$node_bin" ] &&
    "$node_bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'
}

ffmpeg_ready() {
  [ -n "$ffmpeg_bin" ] && [ -x "$(dirname "$ffmpeg_bin")/ffprobe" ]
}

node_bin=$(command -v node || :)
ytdlp_bin=$(command -v yt-dlp || :)
ffmpeg_bin=$(command -v ffmpeg || :)
set --
if ! node_ready; then set -- "$@" node; fi
if [ "$operation" != --unregister ]; then
  if [ -z "$ytdlp_bin" ]; then set -- "$@" yt-dlp; fi
  if ! ffmpeg_ready; then set -- "$@" ffmpeg; fi
fi

if [ "$#" -gt 0 ]; then
  brew_bin=$(command -v brew || :)
  if [ -z "$brew_bin" ]; then
    printf '%s\n' "需要安装组件（$*）。请从 https://brew.sh/ 安装 Homebrew 后再运行此文件。" >&2
    exit 1
  fi
  printf '%s\n' "正在用 Homebrew 安装组件（$*）…"
  "$brew_bin" install "$@"
  if ! node_ready; then node_bin=$("$brew_bin" --prefix node)/bin/node; fi
  if [ -z "$ytdlp_bin" ] && [ "$operation" != --unregister ]; then
    ytdlp_bin=$("$brew_bin" --prefix yt-dlp)/bin/yt-dlp
  fi
  if [ "$operation" != --unregister ] && ! ffmpeg_ready; then
    ffmpeg_bin=$("$brew_bin" --prefix ffmpeg)/bin/ffmpeg
  fi
fi

if ! node_ready; then
  printf '%s\n' '需要 Node.js 22 或更新版本。' >&2
  exit 1
fi
if [ "$operation" = --unregister ]; then
  exec "$node_bin" "$folder/local-helper/setup.mjs" --unregister
fi
exec "$node_bin" "$folder/local-helper/setup.mjs" "$node_bin" "$ytdlp_bin" "$ffmpeg_bin"
