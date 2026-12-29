import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class DescriptorTests(unittest.TestCase):
    def test_windows_requires_toolset_redistributable_version(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'buckyosapp.exe').touch()
            (root / 'licenses' / 'buckyosapp').mkdir(parents=True)
            command = [sys.executable, str(Path(__file__).with_name('write-install-descriptor.py')),
                       '--root', tmp, '--component', 'buckyosapp', '--version', '0.7.1+build261229']
            for args in ([], ['--vc-redist-min-version', '14.52'],
                         ['--vc-redist-min-version', '14.52.65536.0'], ['--vc-redist-min-version', 'v14.52.37025.0']):
                result = subprocess.run(command + ['--platform', 'amd64-windows'] + args, capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('--vc-redist-min-version', result.stderr)
            for platform in ('amd64-windows', 'arm64-windows'):
                subprocess.run(command + ['--platform', platform, '--vc-redist-min-version', '14.52.37025.0'], check=True)
                descriptor = json.loads((root / '.install-buckyosapp.json').read_text())
                self.assertEqual(descriptor['vc_redist_min_version'], '14.52.37025.0')

    def test_macos_does_not_require_vc_redist(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'BuckyOS.app').mkdir()
            subprocess.run([sys.executable, str(Path(__file__).with_name('write-install-descriptor.py')),
                            '--root', tmp, '--component', 'buckyosapp', '--platform', 'arm64-macos',
                            '--version', '0.7.1+build261229'], check=True)
            self.assertNotIn('vc_redist_min_version', json.loads((root / '.install-buckyosapp.json').read_text()))


if __name__ == '__main__':
    unittest.main()
