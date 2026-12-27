"""Reads `am instrument -r` output: prints one line per test, an ::error line per failure, and the counts."""
import re
import sys

text = open(sys.argv[1], encoding='utf-8', errors='replace').read().replace('\r', '')
passed, failed, skipped = 0, 0, 0
blocks = re.findall(r'(.*?)INSTRUMENTATION_STATUS_CODE: (-?\d+)', text, re.S)
for body, code in blocks:
    name = re.search(r'INSTRUMENTATION_STATUS: test=(\S+)', body)
    if code == '1' or not name:
        continue
    if code == '0':
        passed += 1
        print(f'PASS {name[1]}')
    elif code in ('-3', '-4'):
        skipped += 1
        print(f'SKIP {name[1]}')
    else:
        failed += 1
        stack = re.search(r'INSTRUMENTATION_STATUS: stack=(.*?)(?=INSTRUMENTATION_STATUS)', body, re.S)
        reason = (stack[1] if stack else 'no reason given').strip()
        ours = [line.strip() for line in reason.splitlines() if 'JourneyTest' in line][:2]
        print(f'FAIL {name[1]}\n{reason}')
        print(f'::error title=Android {name[1]}::{(reason.splitlines()[0][:700] + " " + " ".join(ours))}')
complete = 'INSTRUMENTATION_CODE: -1' in text
if not complete:
    print(f'::error title=Android::the test run stopped early: {text[-600:]!r}')
print(f'::notice title=Android UI tests::{passed} passed, {failed} failed, {skipped} skipped')
sys.exit(0 if complete and passed and not failed else 1)
