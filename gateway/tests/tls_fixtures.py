"""Throwaway certificate fixtures for the gateway tests.

Everything is generated in memory at test time; no key material is committed.
"""
from __future__ import annotations

import datetime as dt
import ipaddress

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

PUBLIC_IP = "9.9.9.9"  # any globally routable IPv4; tests never contact it


def _name(cn: str) -> x509.Name:
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])


def _pem_key(key) -> bytes:
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                             serialization.NoEncryption())


def _pem_cert(cert) -> bytes:
    return cert.public_bytes(serialization.Encoding.PEM)


def make_chain(ip: str = PUBLIC_IP, *, issuer_cn: str = "Test Public CA R1", sans=None,
               not_before: dt.datetime | None = None, lifetime: dt.timedelta = dt.timedelta(hours=160),
               leaf_key=None) -> tuple[bytes, bytes]:
    """Return (fullchain_pem, privkey_pem): a leaf for `ip` plus its issuing CA."""
    now = dt.datetime.now(dt.timezone.utc)
    not_before = not_before or now - dt.timedelta(minutes=5)
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca = (x509.CertificateBuilder()
          .subject_name(_name(issuer_cn)).issuer_name(_name(issuer_cn))
          .public_key(ca_key.public_key()).serial_number(x509.random_serial_number())
          .not_valid_before(now - dt.timedelta(days=1)).not_valid_after(now + dt.timedelta(days=365))
          .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
          .sign(ca_key, hashes.SHA256()))
    key = leaf_key or ec.generate_private_key(ec.SECP256R1())
    names = sans if sans is not None else [x509.IPAddress(ipaddress.ip_address(ip))]
    leaf = (x509.CertificateBuilder()
            .subject_name(x509.Name([])).issuer_name(ca.subject)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(not_before).not_valid_after(not_before + lifetime)
            .add_extension(x509.SubjectAlternativeName(names), critical=True)
            .sign(ca_key, hashes.SHA256()))
    return _pem_cert(leaf) + _pem_cert(ca), _pem_key(key)


def other_key_pem() -> bytes:
    return _pem_key(ec.generate_private_key(ec.SECP256R1()))
