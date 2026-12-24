"""Tests for gateway/caddy/entrypoint.sh.

A fake 'caddy' on PATH records every call, so the watcher's reload decisions
are tested without a Caddy binary: the production configuration is loaded only
from a complete, hash-verified release, only through the loopback admin
address, and a failed validation keeps the running configuration.
Needs a POSIX sh and symlinks (runs in CI on Linux).
"""
from __future__ import annotations

import importlib.util
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from tls_fixtures import PUBLIC_IP, make_chain, other_key_pem  # noqa: E402
from test_certtool import can_symlink  # noqa: E402

REPO = Path(__file__).resolve().parents[1]
ENTRYPOINT = REPO / "caddy/entrypoint.sh"
spec = importlib.util.spec_from_file_location("certtool_for_caddy", REPO / "certbot/certtool.py")
certtool = importlib.util.module_from_spec(spec)
sys.modules["certtool_for_caddy"] = certtool
spec.loader.exec_module(certtool)

FAKE_CADDY = """#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_CADDY_LOG"
case "$1" in
  validate) exit "${FAKE_VALIDATE_RC:-0}" ;;
  reload) exit "${FAKE_RELOAD_RC:-0}" ;;
  run) exit 0 ;;
esac
"""


@unittest.skipUnless(shutil.which("sh") and os.name == "posix" and can_symlink(), "needs POSIX sh and symlinks")
class CaddyEntrypoint(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.certs = self.root / "certs"
        self.certs.mkdir()
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        (bin_dir / "caddy").write_text(FAKE_CADDY)
        (bin_dir / "caddy").chmod(0o755)
        self.log = self.root / "caddy.log"
        self.state = self.root / "tls-mode"
        self.env = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", FAKE_CADDY_LOG=str(self.log),
                        COOKBOOK_CONF_DIR="/etc/caddy", COOKBOOK_CERT_DIR=str(self.certs),
                        COOKBOOK_TLS_STATE=str(self.state), COOKBOOK_WATCH_INTERVAL="0.1")

    def publish(self) -> str:
        live = self.root / "live"
        live.mkdir(exist_ok=True)
        chain, key = make_chain()
        (live / "fullchain.pem").write_bytes(chain)
        (live / "privkey.pem").write_bytes(key)
        certtool.export(live, self.certs, PUBLIC_IP)
        return os.readlink(self.certs / "current")

    def call(self, script: str) -> subprocess.CompletedProcess:
        return subprocess.run(["sh", "-c", f'. "{ENTRYPOINT}"; {script}'], env=dict(self.env, COOKBOOK_ENTRYPOINT_LIB="1"),
                              capture_output=True, text=True, timeout=10)

    def run_for(self, script: str, seconds: float = 1.0, **env) -> str:
        """Run a long-lived entrypoint function, then stop its whole process group."""
        proc = subprocess.Popen(["sh", "-c", script], env=dict(self.env, **env), stderr=subprocess.PIPE,
                                text=True, start_new_session=True)
        time.sleep(seconds)
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        _, err = proc.communicate(timeout=10)
        return err

    def calls(self) -> list[str]:
        return self.log.read_text().splitlines() if self.log.exists() else []

    def test_published_release_requires_complete_matching_release(self):
        self.assertNotEqual(self.call("published_release").returncode, 0)  # nothing published
        link = self.publish()
        ok = self.call("published_release")
        self.assertEqual((ok.returncode, ok.stdout.strip()), (0, link))
        key = self.certs / link / "privkey.pem"
        key.chmod(0o600)
        key.write_bytes(other_key_pem())  # key no longer matches the ready hash
        bad = self.call("published_release")
        self.assertNotEqual(bad.returncode, 0)
        self.assertEqual(bad.stdout, "")
        (self.certs / link / "ready").unlink()
        self.assertNotEqual(self.call("published_release").returncode, 0)

    def test_watcher_reloads_once_through_loopback_admin(self):
        self.state.write_text("bootstrap\n")
        link = self.publish()
        err = self.run_for(f'COOKBOOK_ENTRYPOINT_LIB=1 . "{ENTRYPOINT}"; watch ""')
        reloads = [c for c in self.calls() if c.startswith("reload")]
        self.assertEqual(reloads, ["reload --config /etc/caddy/Caddyfile.production --adapter caddyfile "
                                   "--address 127.0.0.1:2019 --force"])
        self.assertIn("validate --config /etc/caddy/Caddyfile.production --adapter caddyfile", self.calls())
        self.assertEqual(self.state.read_text().strip(), "production")
        self.assertIn(f"loaded public certificate {link}", err)

    def test_failed_validation_keeps_running_configuration(self):
        self.state.write_text("bootstrap\n")
        self.publish()
        err = self.run_for(f'COOKBOOK_ENTRYPOINT_LIB=1 . "{ENTRYPOINT}"; watch ""', FAKE_VALIDATE_RC="1")
        self.assertEqual([c for c in self.calls() if c.startswith("reload")], [])
        self.assertEqual(self.state.read_text().strip(), "bootstrap")
        self.assertIn("keeping the running configuration", err)

    def test_starts_in_bootstrap_without_certificate(self):
        err = self.run_for(f'sh "{ENTRYPOINT}"', seconds=0.5)
        self.assertIn("run --config /etc/caddy/Caddyfile.bootstrap --adapter caddyfile", self.calls())
        self.assertEqual(self.state.read_text().strip(), "bootstrap")
        self.assertIn("tls-mode=bootstrap", err)

    def test_starts_in_production_with_valid_certificate(self):
        self.publish()
        self.run_for(f'sh "{ENTRYPOINT}"', seconds=0.5)
        self.assertIn("run --config /etc/caddy/Caddyfile.production --adapter caddyfile", self.calls())
        self.assertEqual(self.state.read_text().strip(), "production")


if __name__ == "__main__":
    unittest.main()
