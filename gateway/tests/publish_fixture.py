"""CI helper for gateway/tests/tls-integration.sh.

Usage: publish_fixture.py DEST IP
Publishes a throwaway certificate for IP into DEST through certtool.export,
exactly as the certbot service does, and prints the issuing test CA
certificate (PEM, public) on stdout so the caller can verify the served chain.
Runs inside the certbot image, where certtool lives at /opt/cookbook/certtool.py.
"""
from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from tls_fixtures import make_chain  # noqa: E402

spec = importlib.util.spec_from_file_location("certtool", os.environ.get("CERTTOOL", "/opt/cookbook/certtool.py"))
certtool = importlib.util.module_from_spec(spec)
sys.modules["certtool"] = certtool
spec.loader.exec_module(certtool)

dest, ip = Path(sys.argv[1]), sys.argv[2]
fullchain, privkey = make_chain(ip)
with tempfile.TemporaryDirectory() as live:
    (Path(live) / "fullchain.pem").write_bytes(fullchain)
    (Path(live) / "privkey.pem").write_bytes(privkey)
    print(certtool.export(Path(live), dest, ip), file=sys.stderr)
end = b"-----END CERTIFICATE-----\n"
sys.stdout.write(fullchain[fullchain.index(end) + len(end):].decode("ascii"))
