#!/usr/bin/env python3
"""Check DSH metadata, exports and small, self-contained gradient artwork."""
import argparse
import json
from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET


def require(condition, message):
    if not condition:
        raise ValueError(message)


def check_icon(path, title):
    require(not path.is_symlink() and path.stat().st_size <= 256 * 1024, 'expected a local SVG up to 256 KiB')
    svg = path.read_text(encoding='utf-8')
    root = ET.fromstring(svg)
    require(root.tag == '{http://www.w3.org/2000/svg}svg' and
            root.get('viewBox') == '0 0 36 36' and
            root.get('width') == root.get('height') == '36', 'expected a 36×36 SVG')
    require(root.get('aria-label') == title, 'SVG label must match the English title')
    require('currentcolor' not in svg.lower(), 'use theme-independent colors')
    tags = {'svg', 'g', 'defs', 'path', 'circle', 'rect', 'ellipse', 'line', 'polygon',
            'polyline', 'linearGradient', 'stop', 'use', 'title', 'desc', 'clipPath'}
    ids = set()
    refs = set()
    colors = set()
    for element in root.iter():
        tag = element.tag.split('}')[-1]
        require(tag in tags, f'unexpected SVG element {tag}')
        if tag == 'stop':
            colors.add(element.get('stop-color', '').upper())
        if 'id' in element.attrib:
            require(element.get('id') not in ids, 'duplicate SVG id')
            ids.add(element.get('id'))
        for key, value in element.attrib.items():
            key = key.split('}')[-1].lower()
            require(not key.startswith('on') and key != 'style', 'inline styles and events are unsupported')
            if key == 'href':
                require(value.startswith('#'), 'external resource')
                refs.add(value[1:])
            if 'url(' in value.lower():
                require(re.fullmatch(r'url\(#[\w.-]+\)', value), 'expected a local paint reference')
                refs.add(value[5:-1])
    require(refs <= ids, 'unresolved SVG reference')
    require({'#54ECE7', '#658EFF'} <= colors and refs, 'expected the cyan and blue gradient stops')


def check(folder):
    pkg = json.loads((folder / 'package.json').read_text(encoding='utf-8'))
    require(pkg.get('dsh', {}).get('bundle'), 'expected DSH bundle')
    exports = pkg.get('exports', {})
    files = pkg.get('files')
    for key in ('./package.json', './locale/*.json'):
        require(exports.get(key) == key, f'missing export {key}')
    require(files is None or 'locale' in files or 'locale/*.json' in files, 'locales missing from files')
    for lang in ('en', 'ru'):
        raw = json.loads((folder / 'locale' / f'{lang}.json').read_text(encoding='utf-8'))
        meta = raw.get('meta', {})
        for key in ('title', 'description'):
            text = meta.get(key)
            require(isinstance(text, str) and text.strip() and text != pkg['name'], f'{lang} needs meta.{key}')
        if lang == 'en':
            title = meta['title']
            require(re.match('[A-Z0-9]', title) and '/' not in title, 'expected a readable English title')
        require(re.search('[а-яёА-ЯЁ]' if lang == 'ru' else '[a-zA-Z]', meta['description']),
                f'expected a {lang} description')
    if pkg['name'] == '@local/dsh-accent-theme' or 'client' not in pkg['dsh']:
        require('icon' not in pkg and './icon' not in exports, 'use default artwork for this bundle')
    else:
        require(pkg.get('icon') == exports.get('./icon') == './icon.svg', 'expected icon and ./icon export')
        require(files is None or 'icon.svg' in files, 'icon.svg missing from files')
        check_icon(folder / 'icon.svg', title)
    return title


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('packages', type=Path, nargs='*', help='bundle directories (default: repository plugins)')
    plugins = Path(__file__).resolve().parents[1] / 'plugins'
    folders = parser.parse_args().packages or sorted(p for p in plugins.iterdir()
                                                     if p.is_dir() and p.name != 'dots-cloud' and not p.name.startswith('.'))
    failures = 0
    titles = set()
    for folder in folders:
        try:
            title = check(folder)
            require(title not in titles, f'duplicate title {title}')
            titles.add(title)
        except (ValueError, KeyError, TypeError, AttributeError, OSError, ET.ParseError) as error:
            print(f'{folder.name}: {error}', file=sys.stderr)
            failures += 1
    print(f'Checked {len(folders)} DSH packages, {failures} errors')
    return int(bool(failures) or not folders)


if __name__ == '__main__':
    sys.exit(main())
