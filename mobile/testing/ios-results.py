"""Counts and failures of an Xcode result bundle as annotations, or its pictures under their own names."""
import json
import pathlib
import shutil
import subprocess
import sys

if sys.argv[1] == '--pictures':
    source, target = pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3])
    target.mkdir(parents=True, exist_ok=True)
    for test in json.loads((source / 'manifest.json').read_text()):
        for item in test['attachments']:
            name = item.get('suggestedHumanReadableName', '').split('_')[0]
            if name[:2].isdigit() or name.startswith('failed-'):
                shutil.copy(source / item['exportedFileName'], target / f'{name}.png')
    print('pictures:', *sorted(path.name for path in target.iterdir()))
    sys.exit()

bundle, title = sys.argv[1:3]
tree = json.loads(subprocess.check_output(['xcrun', 'xcresulttool', 'get', 'test-results', 'tests', '--path', bundle]))
counts = {'Passed': 0, 'Failed': 0, 'Skipped': 0}


def messages(node):
    if node.get('nodeType') == 'Failure Message':
        yield node['name']
    for child in node.get('children', []):
        yield from messages(child)


def walk(node):
    if node.get('nodeType') == 'Test Case':
        result = node.get('result', 'Failed')
        counts[result] = counts.get(result, 0) + 1
        print(result, node['name'], node.get('duration', ''))
        if result == 'Failed':
            for text in messages(node):
                line = text[:900].replace('\n', ' ')
                print(f"::error title={title} {node['name']}::{line}")
        return
    for child in node.get('children', []):
        walk(child)


for top in tree['testNodes']:
    walk(top)
print(f"::notice title={title}::{counts['Passed']} passed, {counts['Failed']} failed, {counts['Skipped']} skipped")
sys.exit(0 if counts['Passed'] and not counts['Failed'] else 1)
