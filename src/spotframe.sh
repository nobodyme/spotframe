# Spotframe helper for Claude Code. Spotframe's setup installs it next to the guide, at
# ~/.claude/skills/spotframe/spotframe.sh, and allows `sh ~/.claude/skills/spotframe/spotframe.sh *`
# so a review round runs without permission prompts.
#
#   sh spotframe.sh open /abs/video.mp4 [previous-review-id]   open a video in Spotframe, print the app's answer
#   sh spotframe.sh wait                                         wait for Send to Claude, print done.json
set -u
DIR="$HOME/.spotframe"
mkdir -p "$DIR"

case "${1:-}" in
  open)
    video="${2:-}"; previous="${3:-}"
    case "$video" in /*) ;; *) echo "error: give the video's absolute path" >&2; exit 2 ;; esac
    case "$previous" in *[!A-Za-z0-9._-]*) echo "error: not a review id: $previous" >&2; exit 2 ;; esac
    esc=$(printf '%s' "$video" | sed 's/\\/\\\\/g; s/"/\\"/g')
    if [ -n "$previous" ]; then prev="\"$previous\""; else prev=null; fi
    rm -f "$DIR/status.json"
    printf '{"path": "%s", "previous": %s}\n' "$esc" "$prev" > "$DIR/open.json"
    for _ in $(seq 30); do
      sleep 1
      grep -qE '"state":"(loaded|error)"' "$DIR/status.json" 2>/dev/null && break
    done
    cat "$DIR/status.json" 2>/dev/null || echo "no answer"
    ;;
  wait)
    rm -f "$DIR/done.json"
    until [ -f "$DIR/done.json" ]; do sleep 2; done
    cat "$DIR/done.json"
    ;;
  *)
    echo "usage: sh spotframe.sh open /abs/video.mp4 [previous-review-id] | sh spotframe.sh wait" >&2
    exit 2
    ;;
esac
