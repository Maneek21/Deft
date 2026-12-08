"""Nothing shaped like a key leaves the runner in the evidence.

- Anything shaped like a sign-in token (three dot-joined base64url parts) or a provider key (sk-...): the folder is
  emptied and the step fails, as before. Our own tokens and key are also checked by exact value in lib.mts.
- Any other unbroken run of 64 or more key characters, or of 40 or more that mixes cases and digits, that is not one of
  the shapes below, is replaced in place with a marker that gives its length and shape only, never its content:
  [key-shaped string removed: 47 characters, shape L4-L4-D2-M9-...]. Each removal is listed in redactions.json.
  These are strings a model wrote (for example a request key it made up); removing them keeps the rest of the evidence.
- Let through: an app's manifest digest (64 lower-case hex); a UUID; a name made of words (4 or more parts joined by
  - or _, each part letters only, at most 12 lower-case hex characters, or a letter and one or two digits).

Usage: python3 key-shapes.py <evidence folder>. Prints file names, lengths and shapes only.
"""
import json, os, re, sys

# Anchored: "sk-" or "eyJ" must start a run of key characters, so a word like "task-link-..." is not a provider key
# (run 48043464961 lost its evidence to exactly that).
TOKEN = re.compile(r'(?<![A-Za-z0-9_-])(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{20,})')
RUN = re.compile(r'[A-Za-z0-9_-]{40,}')
PART_OK = (re.compile(r'[A-Za-z]+'), re.compile(r'[0-9a-f]{1,12}'), re.compile(r'[A-Za-z][0-9]{1,2}'))


def allowed(text: str) -> bool:
    if re.fullmatch(r'[0-9a-f]{64}', text) or re.fullmatch(r'[0-9a-f]{40}', text):
        return True
    parts = [part for part in re.split(r'[-_]', text) if part != '']
    if len(parts) >= 4 and all(any(rule.fullmatch(part) for rule in PART_OK) for part in parts):
        return True
    # 40 to 63 characters are only a concern when they look random: upper and lower case and digits mixed in one part.
    if len(text) < 64 and not any(re.search(r'[A-Z]', part) and re.search(r'[a-z]', part) and re.search(r'[0-9]', part) for part in parts):
        return True
    return False


def shape(text: str) -> str:
    out = []
    for part in [part for part in re.split(r'[-_]', text) if part != ''][:12]:
        kind = 'D' if part.isdigit() else 'L' if part.islower() and part.isalpha() else 'U' if part.isupper() and part.isalpha() else 'A' if part.isalpha() else 'M'
        out.append(f'{kind}{len(part)}')
    return '-'.join(out)


def main() -> int:
    root = sys.argv[1]
    dangerous, removed = [], []
    for folder, _, files in os.walk(root):
        for name in files:
            path = os.path.join(folder, name)
            with open(path, encoding='utf-8', errors='replace') as handle:
                text = handle.read()
            for match in TOKEN.finditer(text):
                dangerous.append(f'{os.path.relpath(path, root)}: {"sign-in-token" if match.group(0).startswith("eyJ") else "provider-key"} shape, {len(match.group(0))} characters')
            def replace(match):
                value = match.group(0)
                if allowed(value):
                    return value
                removed.append({'file': os.path.relpath(path, root), 'length': len(value), 'shape': shape(value)})
                return f'[key-shaped string removed: {len(value)} characters, shape {shape(value)}]'
            changed = RUN.sub(replace, text)
            if changed != text:
                with open(path, 'w', encoding='utf-8') as handle:
                    handle.write(changed)
    if dangerous:
        for line in sorted(set(dangerous)):
            print(line)
        print('The evidence holds strings shaped like a sign-in token or a provider key; it is not uploaded.')
        for entry in os.listdir(root):
            target = os.path.join(root, entry)
            if os.path.isdir(target):
                import shutil; shutil.rmtree(target)
            else:
                os.remove(target)
        return 1
    if removed:
        with open(os.path.join(root, 'redactions.json'), 'w', encoding='utf-8') as handle:
            json.dump(removed, handle, indent=1)
        for entry in removed:
            print(f"{entry['file']}: removed a key-shaped string of {entry['length']} characters, shape {entry['shape']}")
    print(f'Nothing key-shaped left; {len(removed)} string(s) removed in place.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
