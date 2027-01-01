from contextlib import redirect_stdout
import io
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import windows_crt


class WindowsCrtTests(unittest.TestCase):
    @patch("subprocess.run")
    def test_tauri_release_extends_active_flags(self, run):
        target = "x86_64-pc-windows-msvc"
        key = "CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS"
        encoded = "CARGO_ENCODED_RUSTFLAGS"
        for existing, active, expected in [
            ({}, key, "-C target-feature=+crt-static"),
            ({"CARGO_BUILD_RUSTFLAGS": "-Dwarnings"}, "CARGO_BUILD_RUSTFLAGS",
             "-Dwarnings -C target-feature=+crt-static"),
            ({key: "-Dwarnings"}, key, "-Dwarnings -C target-feature=+crt-static"),
            ({"RUSTFLAGS": "-C opt-level=2"}, "RUSTFLAGS", "-C opt-level=2 -C target-feature=+crt-static"),
            ({encoded: "-L\x1fmy libs", "RUSTFLAGS": "ignored"}, encoded,
             "-L\x1fmy libs\x1f-C\x1ftarget-feature=+crt-static"),
        ]:
            with self.subTest(existing=existing), patch.dict(os.environ, existing, clear=True):
                windows_crt.build(target)
                command = run.call_args.args[0]
                self.assertEqual(command[command.index("--target") + 1], target)
                self.assertNotIn("--debug", command)
                env = run.call_args.kwargs["env"]
                self.assertEqual(env[active], expected)
                self.assertEqual(env["STATIC_VCRUNTIME"], "false")
                self.assertEqual(dict(os.environ), existing)
        with self.assertRaises(ValueError):
            windows_crt.build("x86_64-pc-windows-gnu")

    @patch("shutil.which", return_value="dumpbin")
    @patch("subprocess.check_output")
    def test_staged_imports(self, dump, which):
        with tempfile.TemporaryDirectory() as directory, redirect_stdout(io.StringIO()) as log:
            root = Path(directory)
            with self.assertRaisesRegex(ValueError, "buckyosapp.exe"):
                windows_crt.verify(root)
            (root / "buckyosapp.exe").touch()
            (root / "plugins").mkdir()
            plugin = root / "plugins" / "test.DLL"
            plugin.touch()
            (root / "LICENSE").touch()
            dump.return_value = f"Dump of file {plugin}\r\n    KERNEL32.dll\r\n"
            windows_crt.verify(root)
            self.assertEqual(dump.call_count, 2)
            self.assertIn("buckyosapp.exe (0 bytes) imports: KERNEL32.dll", log.getvalue())
            self.assertNotIn("Dump of file", log.getvalue())

            dump.return_value = "Dump of file buckyosapp.exe"
            with self.assertRaisesRegex(ValueError, "no imports"):
                windows_crt.verify(root)

            dump.side_effect = ["    mSvCp140_atomic_wait.dll\n", "    VCRUNTIME140_1.DLL\n    concrt140.dll\n"]
            with self.assertRaises(ValueError) as error:
                windows_crt.verify(root)
            self.assertIn("buckyosapp.exe: mSvCp140_atomic_wait.dll", str(error.exception))
            self.assertIn("test.DLL: VCRUNTIME140_1.DLL, concrt140.dll", str(error.exception))

            dump.side_effect = subprocess.CalledProcessError(1, "dumpbin")
            with self.assertRaises(subprocess.CalledProcessError):
                windows_crt.verify(root)
            which.return_value = None
            with self.assertRaisesRegex(ValueError, "dumpbin"):
                windows_crt.verify(root)


if __name__ == "__main__":
    unittest.main()
