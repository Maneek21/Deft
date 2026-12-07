#!/usr/bin/env bash
# Refuses to let evidence leave the runner if it holds anything shaped like a key: a sign-in token (three dot-joined
# base64url parts), a provider key, or any other unbroken run of 64 or more key characters. Prints file names and
# lengths only, never the match, then empties the folder and fails.
#
# Two long runs are not keys and are let through:
#  - an app's manifest digest: exactly 64 lower-case hex characters, which the tools themselves answer with;
#  - a name made of words: four or more parts joined by - or _, each part letters only, at most 12 lower-case hex
#    characters (a UUID's parts), or a letter and one or two digits. Assistants make up request keys like
#    "add-vendor-northwind-coffee-k1-..."; a random token does not split into parts like these.
set -euo pipefail
dir="${1:?the evidence folder}"
cd "$dir"
found=$(grep -rEo 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{64,}' . | awk -F: '
  {
    text = $NF
    if (text ~ /^[0-9a-f]+$/ && length(text) == 64) next
    if (text !~ /^eyJ/ && text !~ /^sk-/ && text !~ /\./) {
      parts = split(text, part, /[-_]/)
      wordy = parts >= 4
      for (i = 1; i <= parts && wordy; i++) {
        if (part[i] ~ /^[A-Za-z]+$/) continue
        if (part[i] ~ /^[0-9a-f]+$/ && length(part[i]) <= 12) continue
        if (part[i] ~ /^[A-Za-z][0-9][0-9]?$/) continue
        wordy = 0
      }
      if (wordy) next
    }
    print $1 ": key-shaped string of " length(text) " characters"
  }' | sort | uniq -c || true)
if [ -n "$found" ]; then
  echo "$found"
  echo "The evidence holds key-shaped strings; it is not uploaded."
  rm -rf "${dir:?}"/*
  exit 1
fi
echo "Nothing key-shaped."
