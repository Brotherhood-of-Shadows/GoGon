#!/usr/bin/env python3
"""Certificate helper for the Cookbook certbot service.

  check-host IP                          exit 0 only for a canonical, globally routable IPv4 address
  probe WEBROOT IP BASE_URL              prove Caddy serves WEBROOT's HTTP-01 path for Host: IP
  check-lineage LIVE_DIR IP              exit 0 only if certbot's stored certificate is for IP
  set-renew-window CONF VALUE            set renew_before_expiry in a certbot renewal config
  export LIVE_DIR DEST_DIR IP            validate certbot's lineage and publish it atomically
  health DEST_DIR IP [--min-hours N]     exit 0 only while a valid certificate with >= N hours is published

Published layout in DEST_DIR (read-only for Caddy):

  releases/<utc>-<fp12>/fullchain.pem    immutable once its directory is renamed into place
  releases/<utc>-<fp12>/privkey.pem      mode 0640, group 0 (Caddy's group)
  releases/<utc>-<fp12>/ready            sha256 of both files and the certificate's notAfter
  current -> releases/<utc>-<fp12>       swapped with one atomic rename

A release is written in full, fsynced and renamed before 'current' changes, so a
reader never sees a partial file or a certificate paired with the wrong key, and
a failed validation leaves the published release untouched.

Private-key material is never printed.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import ipaddress
import os
import secrets
import shutil
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import serialization

KEEP_RELEASES = 2
UNTRUSTED_ISSUER_MARKERS = ("staging", "fake le", "pretend", "caddy local authority")


class CertError(Exception):
    """The certificate material must not be published or used."""


@dataclass(frozen=True)
class CertInfo:
    fingerprint: str  # sha256 of the leaf certificate (DER), hex
    not_after: dt.datetime
    issuer: str


def canonical_public_ipv4(value: str) -> str:
    try:
        addr = ipaddress.ip_address(value)
    except ValueError:
        raise CertError(f"PUBLIC_HOSTNAME {value!r} is not an IP address; this certificate path needs the VPS public IPv4") from None
    if addr.version != 4 or str(addr) != value:
        raise CertError(f"PUBLIC_HOSTNAME {value!r} is not a canonical IPv4 address")
    if not addr.is_global:
        raise CertError(f"PUBLIC_HOSTNAME {value!r} is not a publicly routable address")
    return value


def _spki(public_key) -> bytes:
    return public_key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)


def validate(fullchain: bytes, privkey: bytes, ip: str, now: dt.datetime | None = None) -> CertInfo:
    """Raise CertError unless fullchain/privkey are a matching, currently valid,
    publicly issued certificate whose only subjectAltName is the IP address `ip`."""
    now = now or dt.datetime.now(dt.timezone.utc)
    try:
        chain = x509.load_pem_x509_certificates(fullchain)
    except ValueError:
        raise CertError("fullchain.pem is not a PEM certificate chain") from None
    if len(chain) < 2:
        raise CertError("fullchain.pem must contain the certificate and its issuing intermediate")
    try:
        key = serialization.load_pem_private_key(privkey, password=None)
    except (ValueError, TypeError):
        raise CertError("privkey.pem is not an unencrypted PEM private key") from None

    leaf, issuer = chain[0], chain[1]
    if _spki(key.public_key()) != _spki(leaf.public_key()):
        raise CertError("privkey.pem does not match the certificate")
    if leaf.issuer != issuer.subject:
        raise CertError("the second certificate in fullchain.pem did not issue the first")
    try:
        leaf.verify_directly_issued_by(issuer)
    except Exception:  # InvalidSignature, ValueError or TypeError: the chain is not usable either way
        raise CertError("the certificate signature does not verify against its intermediate") from None

    issuer_name = leaf.issuer.rfc4514_string()
    if any(m in issuer_name.lower() for m in UNTRUSTED_ISSUER_MARKERS):
        raise CertError(f"the certificate is from a test or local CA ({issuer_name})")

    try:
        san = leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    except x509.ExtensionNotFound:
        raise CertError("the certificate has no subjectAltName") from None
    names = list(san)
    if names != [x509.IPAddress(ipaddress.ip_address(ip))]:
        raise CertError(f"the subjectAltName must be exactly IP:{ip}")

    if not leaf.not_valid_before_utc <= now < leaf.not_valid_after_utc:
        raise CertError(f"the certificate is not valid now (notAfter {leaf.not_valid_after_utc.isoformat()})")

    return CertInfo(
        fingerprint=hashlib.sha256(leaf.public_bytes(serialization.Encoding.DER)).hexdigest(),
        not_after=leaf.not_valid_after_utc,
        issuer=issuer_name,
    )


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _write(path: Path, data: bytes, mode: int) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), mode)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(path, mode)  # independent of the process umask


def _fsync_dir(path: Path) -> None:
    if os.name != "posix":
        return
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_ready(release: Path) -> dict[str, str]:
    out = {}
    for line in (release / "ready").read_text(encoding="ascii").splitlines():
        k, sep, v = line.partition("=")
        if sep:
            out[k] = v
    return out


def current_release(dest: Path) -> Path | None:
    link = dest / "current"
    if not link.is_symlink():
        return None
    return dest / os.readlink(link)


def load_published(dest: Path, ip: str, now: dt.datetime | None = None) -> CertInfo:
    """Validate the release that 'current' points to, including the ready hashes."""
    release = current_release(dest)
    if release is None or not (release / "ready").is_file():
        raise CertError("no certificate has been published yet")
    fullchain = (release / "fullchain.pem").read_bytes()
    privkey = (release / "privkey.pem").read_bytes()
    ready = read_ready(release)
    if ready.get("fullchain_sha256") != _sha256(fullchain) or ready.get("privkey_sha256") != _sha256(privkey):
        raise CertError(f"published release {release.name} does not match its ready hashes")
    return validate(fullchain, privkey, ip, now)


def export(live: Path, dest: Path, ip: str, now: dt.datetime | None = None) -> str:
    """Publish live/{fullchain,privkey}.pem into dest if they validate and differ
    from the published release. Returns 'published' or 'unchanged'."""
    fullchain = (live / "fullchain.pem").read_bytes()
    privkey = (live / "privkey.pem").read_bytes()
    info = validate(fullchain, privkey, ip, now)

    current = current_release(dest)
    if current is not None and (current / "ready").is_file():
        if read_ready(current).get("fullchain_sha256") == _sha256(fullchain):
            return "unchanged"

    releases = dest / "releases"
    releases.mkdir(mode=0o750, exist_ok=True)
    stamp = (now or dt.datetime.now(dt.timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
    name = f"{stamp}-{info.fingerprint[:12]}"
    staging = releases / f".tmp-{secrets.token_hex(8)}"
    staging.mkdir(mode=0o750)
    try:
        _write(staging / "fullchain.pem", fullchain, 0o640)
        _write(staging / "privkey.pem", privkey, 0o640)
        ready = (
            f"fullchain_sha256={_sha256(fullchain)}\n"
            f"privkey_sha256={_sha256(privkey)}\n"
            f"fingerprint_sha256={info.fingerprint}\n"
            f"not_after={info.not_after.strftime('%Y-%m-%dT%H:%M:%SZ')}\n"
        )
        _write(staging / "ready", ready.encode("ascii"), 0o640)
        _fsync_dir(staging)
        os.rename(staging, releases / name)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    _fsync_dir(releases)

    tmp_link = dest / f".current-{secrets.token_hex(8)}"
    os.symlink(f"releases/{name}", tmp_link)
    os.replace(tmp_link, dest / "current")
    _fsync_dir(dest)

    _prune(releases, keep=name)
    return "published"


def _prune(releases: Path, keep: str) -> None:
    done = sorted((p for p in releases.iterdir() if p.is_dir() and not p.name.startswith(".")), key=lambda p: p.name)
    old = [p for p in done if p.name != keep][: max(0, len(done) - KEEP_RELEASES)]
    for p in old:
        shutil.rmtree(p, ignore_errors=True)


def check_lineage(live: Path, ip: str) -> None:
    """Raise CertError unless certbot's stored certificate names exactly IP:ip,
    so a changed PUBLIC_HOSTNAME never keeps renewing the old address."""
    try:
        leaf = x509.load_pem_x509_certificates((live / "fullchain.pem").read_bytes())[0]
        names = list(leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value)
    except (OSError, ValueError, IndexError, x509.ExtensionNotFound):
        raise CertError("certbot's stored certificate cannot be read") from None
    if names != [x509.IPAddress(ipaddress.ip_address(ip))]:
        raise CertError(f"certbot's stored certificate is not for {ip}; see docs/deployment.md, 'Public gateway'")


def set_renew_window(conf: Path, value: str) -> bool:
    """Set the top-level renew_before_expiry of a certbot renewal config. Returns True if changed."""
    lines = conf.read_text(encoding="utf-8").splitlines()
    wanted = f"renew_before_expiry = {value}"
    section = next((i for i, l in enumerate(lines) if l.startswith("[")), len(lines))
    for i, line in enumerate(lines[:section]):
        if line.split("=", 1)[0].strip() == "renew_before_expiry":
            if line == wanted:
                return False
            lines[i] = wanted
            break
    else:
        lines.insert(section, wanted)
    tmp = conf.with_name(f".{conf.name}.{secrets.token_hex(4)}")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.replace(tmp, conf)
    return True


def probe(webroot: Path, ip: str, base_url: str) -> None:
    challenge = webroot / ".well-known" / "acme-challenge"
    challenge.mkdir(parents=True, exist_ok=True)
    name = f"cookbook-probe-{secrets.token_hex(8)}"
    body = secrets.token_hex(16).encode("ascii")
    path = challenge / name
    _write(path, body, 0o644)
    try:
        req = urllib.request.Request(f"{base_url}/.well-known/acme-challenge/{name}", headers={"Host": ip})
        opener = urllib.request.build_opener(_NoRedirect)
        with opener.open(req, timeout=10) as resp:
            served = resp.status == 200 and resp.read(64) == body
    except urllib.error.HTTPError as e:  # e.g. the 308 redirect when the challenge route is missing
        e.close()
        raise CertError(f"caddy answered the challenge probe with HTTP {e.code}") from None
    except OSError as e:  # connection refused or timeout: caddy is not up yet
        raise CertError(f"caddy is not serving the challenge webroot yet ({e.__class__.__name__})") from None
    finally:
        path.unlink(missing_ok=True)
    if not served:
        raise CertError("caddy did not return the probe file")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(prog="certtool")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("check-host"); s.add_argument("ip")
    s = sub.add_parser("probe"); s.add_argument("webroot", type=Path); s.add_argument("ip"); s.add_argument("base_url")
    s = sub.add_parser("check-lineage"); s.add_argument("live", type=Path); s.add_argument("ip")
    s = sub.add_parser("set-renew-window"); s.add_argument("conf", type=Path); s.add_argument("value")
    s = sub.add_parser("export"); s.add_argument("live", type=Path); s.add_argument("dest", type=Path); s.add_argument("ip")
    s = sub.add_parser("health"); s.add_argument("dest", type=Path); s.add_argument("ip"); s.add_argument("--min-hours", type=float, default=48)
    a = p.parse_args(argv)
    try:
        if a.cmd == "check-host":
            canonical_public_ipv4(a.ip)
        elif a.cmd == "probe":
            probe(a.webroot, canonical_public_ipv4(a.ip), a.base_url)
        elif a.cmd == "check-lineage":
            check_lineage(a.live, canonical_public_ipv4(a.ip))
        elif a.cmd == "set-renew-window":
            if set_renew_window(a.conf, a.value):
                print(f"renew_before_expiry set to {a.value}")
        elif a.cmd == "export":
            result = export(a.live, a.dest, canonical_public_ipv4(a.ip))
            info = load_published(a.dest, a.ip)
            print(f"certificate {result}: sha256 {info.fingerprint} notAfter {info.not_after:%Y-%m-%dT%H:%M:%SZ} issuer {info.issuer}")
        elif a.cmd == "health":
            info = load_published(a.dest, canonical_public_ipv4(a.ip))
            left = (info.not_after - dt.datetime.now(dt.timezone.utc)).total_seconds() / 3600
            if left < a.min_hours:
                raise CertError(f"only {left:.1f} h left before notAfter {info.not_after:%Y-%m-%dT%H:%M:%SZ} (need >= {a.min_hours:g} h)")
            print(f"ok: sha256 {info.fingerprint} notAfter {info.not_after:%Y-%m-%dT%H:%M:%SZ} ({left:.1f} h left)")
    except CertError as e:
        print(f"certtool {a.cmd}: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
