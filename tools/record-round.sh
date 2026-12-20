#!/bin/sh
# 驗收錄影（P4 計畫 D6，主企劃 11.5.2 交付證據）：每輪開始前 start、一輪結束 stop，錄主螢幕到 .local/evidence/recordings/。
# 「匯出這一輪」會列出這一輪開始之後錄的檔案。
# 第一次要在「系統設定 → 隱私權與安全性 → 螢幕錄製」允許執行這個指令的 App（終端機或 Claude）；錄影時螢幕上的其他視窗也會錄進去。
#   tools/record-round.sh start
#   tools/record-round.sh stop
set -eu
cd "$(dirname "$0")/.."
dir=.local/evidence/recordings
pidfile=$dir/.recording.pid
namefile=$dir/.recording.file
limit=7200 # 最多錄 2 小時，忘了停也不會一直錄

case "${1:-}" in
start)
  mkdir -p "$dir"
  if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then echo "已經在錄：$(cat "$namefile")"; exit 1; fi
  # 先拍一張試權限：沒有螢幕錄製權限時 screencapture 讀不到畫面
  if ! screencapture -x -m "$dir/.probe.png" 2>/dev/null; then
    echo '沒有螢幕錄製權限：到「系統設定 → 隱私權與安全性 → 螢幕錄製」允許這個 App 後再試'; exit 1
  fi
  rm -f "$dir/.probe.png"
  file="$dir/round-$(date +%Y%m%d-%H%M%S).mov"
  # screencapture -v 讀到任何字元就停，所以給它一個不會結束的 stdin；停止用 SIGINT
  sleep "$limit" | screencapture -v -k -x -m -V "$limit" "$file" >"$dir/.recording.log" 2>&1 &
  echo $! >"$pidfile"
  echo "$file" >"$namefile"
  echo "開始錄影：$file"
  ;;
stop)
  if [ ! -f "$pidfile" ]; then echo '沒有在錄'; exit 1; fi
  pid=$(cat "$pidfile")
  kill -INT "$pid" 2>/dev/null || true
  while kill -0 "$pid" 2>/dev/null; do sleep 0.5; done # 等檔案寫完
  file=$(cat "$namefile")
  rm -f "$pidfile" "$namefile"
  if [ -s "$file" ]; then echo "錄影存在：$file"; else echo "沒有錄到檔案，看 $dir/.recording.log"; exit 1; fi
  ;;
*)
  echo '用法：tools/record-round.sh start|stop'; exit 2
  ;;
esac
