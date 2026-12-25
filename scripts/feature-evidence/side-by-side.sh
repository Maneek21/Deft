# side-by-side.sh <command>...: runs it with every window in a place of its own. Firefox draws nothing in a covered one.
tile() {
  local -A place; local id w slot used
  while sleep 0.3; do
    local now=()
    for id in $(xdotool search --maxdepth 1 --onlyvisible --name '' 2>/dev/null); do
      w=$(xdotool getwindowgeometry --shell "$id" 2>/dev/null | sed -n 's/^WIDTH=//p')
      [ "${w:-0}" -ge 300 ] && now+=("$id")
    done
    for id in "${!place[@]}"; do [[ " ${now[*]} " == *" $id "* ]] || unset "place[$id]"; done
    for id in "${now[@]}"; do
      [ -n "${place[$id]:-}" ] && continue
      used=" ${place[*]} "; slot=0; while [[ "$used" == *" $slot "* ]]; do slot=$((slot + 1)); done
      place[$id]=$slot; xdotool windowmove "$id" $((slot % 8 * 1500)) $((slot / 8 * 1100)); echo "window $id in place $slot"
    done
  done
}
tile & tiler=$!
"$@"; code=$?
kill $tiler; exit $code
