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
    # The path as a JSON string, written the way the app writes it back (a tab as \t), so the answer can be found.
    tab=$(printf '\t')
    esc=$(printf '%s' "$video" | sed "s/\\\\/\\\\\\\\/g; s/\"/\\\\\"/g; s/$tab/\\\\t/g")
    if [ -n "$previous" ]; then prev="\"$previous\""; else prev=null; fi
    req=$(printf '{"path": "%s", "previous": %s}' "$esc" "$prev")
    # open.json holds one request at a time. Wait for the one before (another session's) to be picked up, then
    # write this one only if the slot is still free (set -C: the write fails if the file exists).
    i=0
    until ( set -C; printf '%s\n' "$req" > "$DIR/open.json" ) 2>/dev/null; do
      sleep 1; i=$((i + 1))
      if [ "$i" -ge 30 ]; then echo "not sent: Spotframe hasn't picked up the video it was sent before this one"; exit 1; fi
    done
    # The app answers in status.json, then removes open.json. Only an answer naming this video counts, and only once
    # this request has been picked up: status.json may hold another session's answer, or an older one.
    mine="\"path\":\"$esc\""
    i=0; picked=""; ans=""
    # Up to 30 seconds, or up to 30 minutes while the app makes a playable review copy ("copying").
    while :; do
      sleep 1; i=$((i + 1))
      [ -z "$picked" ] && [ "$(cat "$DIR/open.json" 2>/dev/null)" != "$req" ] && picked=1
      if [ -n "$picked" ] && line=$(grep -F "$mine" "$DIR/status.json" 2>/dev/null); then ans=$line; fi
      case "$ans" in *'"state":"loaded"'*|*'"state":"error"'*|*'"state":"queued"'*) break ;; esac
      case "$ans" in *'"state":"copying"'*) [ "$i" -ge 1800 ] && break ;; *) [ "$i" -ge 30 ] && break ;; esac
    done
    if [ -n "$ans" ]; then printf '%s\n' "$ans"; else echo "no answer"; fi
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
