"""Tests for gateway/certbot/certtool.py.

Run: python -m unittest discover -s gateway/tests
CI also runs this file inside the built certbot image with
CERTTOOL=/opt/cookbook/certtool.py, so the pinned cryptography version is tested.
"""
from __future__ import annotations

import datetime as dt
import http.server
import importlib.util
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from cryptography import x509

sys.path.insert(0, str(Path(__file__).resolve().parent))
from tls_fixtures import PUBLIC_IP, make_chain, other_key_pem  # noqa: E402

CERTTOOL = (Path(os.environ["CERTTOOL"]) if "CERTTOOL" in os.environ
            else Path(__file__).resolve().parents[1] / "certbot/certtool.py")
spec = importlib.util.spec_from_file_location("certtool", CERTTOOL)
certtool = importlib.util.module_from_spec(spec)
sys.modules["certtool"] = certtool  # dataclasses look up their defining module
spec.loader.exec_module(certtool)


def can_symlink() -> bool:
    with tempfile.TemporaryDirectory() as d:
        try:
            os.symlink("x", os.path.join(d, "l"))
            return True
        except OSError:
            return False


needs_symlinks = unittest.skipUnless(can_symlink(), "needs symlink support (runs in CI on Linux)")


class CheckHost(unittest.TestCase):
    def test_accepts_public_ipv4(self):
        self.assertEqual(certtool.canonical_public_ipv4(PUBLIC_IP), PUBLIC_IP)

    def test_rejects_everything_else(self):
        for bad in ("", "cookbook-demo.example.com", "10.0.0.1", "127.0.0.1", "172.28.0.10", "192.168.1.5",
                    "203.0.113.10", "100.64.0.1", "009.9.9.9", "2620:fe::fe", "::1", "9.9.9.9 "):
            with self.subTest(bad=bad), self.assertRaises(certtool.CertError):
                certtool.canonical_public_ipv4(bad)


class Validate(unittest.TestCase):
    def test_accepts_matching_public_ip_certificate(self):
        chain, key = make_chain()
        info = certtool.validate(chain, key, PUBLIC_IP)
        self.assertEqual(len(info.fingerprint), 64)

    def assertRejected(self, chain, key, ip=PUBLIC_IP, fragment=""):
        with self.assertRaises(certtool.CertError) as cm:
            certtool.validate(chain, key, ip)
        self.assertIn(fragment, str(cm.exception))
        self.assertNotIn("PRIVATE KEY", str(cm.exception))

    def test_rejects_mismatched_key(self):
        chain, _ = make_chain()
        self.assertRejected(chain, other_key_pem(), fragment="does not match")

    def test_rejects_other_ip(self):
        chain, key = make_chain("8.8.4.4")
        self.assertRejected(chain, key, fragment="exactly IP:")

    def test_rejects_extra_dns_name(self):
        import ipaddress
        chain, key = make_chain(sans=[x509.IPAddress(ipaddress.ip_address(PUBLIC_IP)), x509.DNSName("example.com")])
        self.assertRejected(chain, key, fragment="exactly IP:")

    def test_rejects_staging_and_local_issuers(self):
        for cn in ("(STAGING) Pretend Pear X1", "Fake LE Intermediate X1", "Caddy Local Authority - ECC Intermediate"):
            with self.subTest(cn=cn):
                chain, key = make_chain(issuer_cn=cn)
                self.assertRejected(chain, key, fragment="test or local CA")

    def test_rejects_expired_and_not_yet_valid(self):
        past = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=10)
        chain, key = make_chain(not_before=past)
        self.assertRejected(chain, key, fragment="not valid now")
        future = dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=1)
        chain, key = make_chain(not_before=future)
        self.assertRejected(chain, key, fragment="not valid now")

    def test_rejects_partial_files(self):
        chain, key = make_chain()
        self.assertRejected(chain[: len(chain) // 3], key)
        self.assertRejected(chain, key[: len(key) // 2])
        self.assertRejected(b"", key)

    def test_rejects_leaf_without_issuer(self):
        chain, key = make_chain()
        leaf_only = chain[: chain.index(b"-----END CERTIFICATE-----") + len(b"-----END CERTIFICATE-----\n")]
        self.assertRejected(leaf_only, key, fragment="issuing intermediate")

    def test_rejects_wrong_intermediate(self):
        chain, key = make_chain()
        other_chain, _ = make_chain()
        end = b"-----END CERTIFICATE-----\n"
        leaf = chain[: chain.index(end) + len(end)]
        other_ca = other_chain[other_chain.index(end) + len(end):]
        self.assertRejected(leaf + other_ca, key)


class Export(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.live, self.dest = root / "live", root / "certs"
        self.live.mkdir()
        self.dest.mkdir()

    def stage(self, chain: bytes, key: bytes) -> None:
        (self.live / "fullchain.pem").write_bytes(chain)
        (self.live / "privkey.pem").write_bytes(key)

    def published(self) -> tuple[bytes, bytes]:
        rel = certtool.current_release(self.dest)
        return (rel / "fullchain.pem").read_bytes(), (rel / "privkey.pem").read_bytes()

    @needs_symlinks
    def test_publishes_then_reports_unchanged(self):
        chain, key = make_chain()
        self.stage(chain, key)
        self.assertEqual(certtool.export(self.live, self.dest, PUBLIC_IP), "published")
        self.assertEqual(self.published(), (chain, key))
        self.assertTrue(os.readlink(self.dest / "current").startswith("releases/"))
        info = certtool.load_published(self.dest, PUBLIC_IP)
        ready = certtool.read_ready(certtool.current_release(self.dest))
        self.assertEqual(ready["fingerprint_sha256"], info.fingerprint)
        if os.name == "posix":
            rel = certtool.current_release(self.dest)
            for f in ("fullchain.pem", "privkey.pem", "ready"):
                self.assertEqual((rel / f).stat().st_mode & 0o777, 0o640, f)
        self.assertEqual(certtool.export(self.live, self.dest, PUBLIC_IP), "unchanged")

    @needs_symlinks
    def test_invalid_replacement_leaves_published_certificate_untouched(self):
        chain, key = make_chain()
        self.stage(chain, key)
        certtool.export(self.live, self.dest, PUBLIC_IP)
        before = self.published()
        link = os.readlink(self.dest / "current")
        new_chain, _ = make_chain()
        for bad_chain, bad_key in ((new_chain, other_key_pem()),       # key does not match
                                   (new_chain[:200], key),             # truncated download
                                   (make_chain(issuer_cn="(STAGING) Pretend Pear X1")[0], key)):
            self.stage(bad_chain, bad_key)
            with self.assertRaises(certtool.CertError):
                certtool.export(self.live, self.dest, PUBLIC_IP)
            self.assertEqual(os.readlink(self.dest / "current"), link)
            self.assertEqual(self.published(), before)
        self.assertEqual(sorted(p.name for p in (self.dest / "releases").iterdir()), [link.split("/")[1]])

    @needs_symlinks
    def test_failure_while_writing_leaves_no_partial_release(self):
        chain, key = make_chain()
        self.stage(chain, key)
        certtool.export(self.live, self.dest, PUBLIC_IP)
        link = os.readlink(self.dest / "current")
        self.stage(*make_chain())
        real_write = certtool._write

        def failing_write(path, data, mode):
            if path.name == "privkey.pem":
                raise OSError("disk full")
            real_write(path, data, mode)

        with mock.patch.object(certtool, "_write", failing_write), self.assertRaises(OSError):
            certtool.export(self.live, self.dest, PUBLIC_IP)
        self.assertEqual(os.readlink(self.dest / "current"), link)
        self.assertEqual([p.name for p in (self.dest / "releases").iterdir()], [link.split("/")[1]])
        certtool.load_published(self.dest, PUBLIC_IP)

    @needs_symlinks
    def test_replacement_swaps_current_and_keeps_two_releases(self):
        names = []
        for i in range(4):
            self.stage(*make_chain())
            now = dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=i)
            self.assertEqual(certtool.export(self.live, self.dest, PUBLIC_IP, now), "published")
            names.append(os.readlink(self.dest / "current").split("/")[1])
        self.assertEqual(sorted(p.name for p in (self.dest / "releases").iterdir()), sorted(names[-2:]))
        self.assertEqual(self.published(), ((self.live / "fullchain.pem").read_bytes(), (self.live / "privkey.pem").read_bytes()))

    @needs_symlinks
    def test_tampered_release_fails_health(self):
        self.stage(*make_chain())
        certtool.export(self.live, self.dest, PUBLIC_IP)
        key = certtool.current_release(self.dest) / "privkey.pem"
        os.chmod(key, 0o600)
        key.write_bytes(other_key_pem())
        with self.assertRaises(certtool.CertError):
            certtool.load_published(self.dest, PUBLIC_IP)


class Health(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def publish(self, **kw) -> Path:
        live, dest = self.root / "live", self.root / "certs"
        live.mkdir(exist_ok=True)
        dest.mkdir(exist_ok=True)
        chain, key = make_chain(**kw)
        (live / "fullchain.pem").write_bytes(chain)
        (live / "privkey.pem").write_bytes(key)
        certtool.export(live, dest, PUBLIC_IP)
        return dest

    def test_fails_without_published_certificate(self):
        (self.root / "certs").mkdir()
        self.assertEqual(certtool.main(["health", str(self.root / "certs"), PUBLIC_IP]), 1)

    @needs_symlinks
    def test_healthy_with_more_than_48_hours_left(self):
        dest = self.publish()
        self.assertEqual(certtool.main(["health", str(dest), PUBLIC_IP, "--min-hours", "48"]), 0)

    @needs_symlinks
    def test_unhealthy_when_fewer_than_48_hours_left(self):
        start = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=120)
        dest = self.publish(not_before=start, lifetime=dt.timedelta(hours=160))  # 40 h left
        self.assertEqual(certtool.main(["health", str(dest), PUBLIC_IP, "--min-hours", "48"]), 1)
        self.assertEqual(certtool.main(["health", str(dest), PUBLIC_IP, "--min-hours", "0"]), 0)


class CheckLineage(unittest.TestCase):
    def test_refuses_lineage_for_another_address(self):
        with tempfile.TemporaryDirectory() as d:
            live = Path(d)
            (live / "fullchain.pem").write_bytes(make_chain(PUBLIC_IP)[0])
            certtool.check_lineage(live, PUBLIC_IP)
            with self.assertRaises(certtool.CertError):
                certtool.check_lineage(live, "8.8.4.4")
            (live / "fullchain.pem").write_bytes(b"not a certificate")
            with self.assertRaises(certtool.CertError):
                certtool.check_lineage(live, PUBLIC_IP)


class RenewWindow(unittest.TestCase):
    def test_inserts_replaces_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as d:
            conf = Path(d) / "cookbook-ip.conf"
            conf.write_text("version = 5.8.0\narchive_dir = /x\n\n[renewalparams]\nauthenticator = webroot\n")
            self.assertTrue(certtool.set_renew_window(conf, "4 days"))
            text = conf.read_text()
            self.assertLess(text.index("renew_before_expiry = 4 days"), text.index("[renewalparams]"))
            self.assertFalse(certtool.set_renew_window(conf, "4 days"))
            self.assertTrue(certtool.set_renew_window(conf, "5 days"))
            self.assertEqual(conf.read_text().count("renew_before_expiry"), 1)
            self.assertIn("authenticator = webroot", conf.read_text())


class Probe(unittest.TestCase):
    def serve(self, handler_cls):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_address[1]}"

    def test_succeeds_when_webroot_is_served_for_the_ip_host(self):
        webroot = Path(tempfile.mkdtemp())
        seen_hosts = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen_hosts.append(self.headers["Host"])
                data = (webroot / self.path.lstrip("/")).read_bytes()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass

        certtool.probe(webroot, PUBLIC_IP, self.serve(Handler))
        self.assertEqual(seen_hosts, [PUBLIC_IP])
        self.assertEqual(list((webroot / ".well-known/acme-challenge").iterdir()), [])

    def test_fails_on_redirect(self):
        class Redirect(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(308)
                self.send_header("Location", "https://example.invalid/")
                self.end_headers()

            def log_message(self, *a):
                pass

        webroot = Path(tempfile.mkdtemp())
        with self.assertRaises(certtool.CertError):
            certtool.probe(webroot, PUBLIC_IP, self.serve(Redirect))
        self.assertEqual(list((webroot / ".well-known/acme-challenge").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
