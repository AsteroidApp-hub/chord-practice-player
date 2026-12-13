#!/bin/zsh
# ダブルクリックで、このフォルダのプレイヤーをブラウザで開きます。
# 終了するときは、このウィンドウを閉じてください。
cd "$(dirname "$0")"
PORT=8765
( sleep 1; open "http://localhost:$PORT/" ) &
echo "コード練習プレイヤーを起動しました： http://localhost:$PORT/"
echo "終了するときは、このウィンドウを閉じてください。"
python3 -m http.server $PORT --bind 127.0.0.1
