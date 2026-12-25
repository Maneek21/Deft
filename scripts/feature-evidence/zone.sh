#!/usr/bin/env bash
# Prints the fixed-offset timezone in which it is about ten in the morning now.
offset=$((10 - $(date -u +%-H)))
[ "$offset" -lt -12 ] && offset=$((offset + 24))
# In these names the sign is the other way round: Etc/GMT-3 is three hours ahead of UTC.
if [ "$offset" -ge 0 ]; then echo "Etc/GMT-$offset"; else echo "Etc/GMT+$((-offset))"; fi
