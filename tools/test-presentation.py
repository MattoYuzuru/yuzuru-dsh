"""Regression cases for common Installed-list fallbacks."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


TOOLS = Path(__file__).resolve().parent


class PresentationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name in ('package.json', 'icon.svg', 'locale/en.json', 'locale/ru.json'):
            path = self.root / name
            path.parent.mkdir(exist_ok=True)
            shutil.copyfile(TOOLS.parent / 'plugins' / 'boost' / name, path)

    def verify(self, error=None):
        proc = subprocess.run([sys.executable, TOOLS / 'check-presentation.py', self.root],
                              capture_output=True, text=True, timeout=10)
        self.assertEqual(proc.returncode, 1 if error else 0, proc.stderr)
        if error:
            self.assertIn(error, proc.stderr)

    def test_ui_title_is_not_display_metadata(self):
        self.verify()
        path = self.root / 'locale/en.json'
        data = json.loads(path.read_text())
        data['title'] = data['meta'].pop('title')
        path.write_text(json.dumps(data))
        self.verify('meta.title')

    def test_unexported_locale(self):
        path = self.root / 'package.json'
        package = json.loads(path.read_text())
        del package['exports']['./locale/*.json']
        path.write_text(json.dumps(package))
        self.verify('missing export')

    def test_broken_paint_reference(self):
        path = self.root / 'icon.svg'
        path.write_text(path.read_text().replace('url(#', 'url(#missing-'))
        self.verify('unresolved SVG reference')

    def test_missing_translation(self):
        (self.root / 'locale/ru.json').unlink()
        self.verify('ru.json')


if __name__ == '__main__':
    unittest.main()
