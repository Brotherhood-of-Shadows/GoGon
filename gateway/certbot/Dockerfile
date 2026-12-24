# Certbot service image.
# Certbot >= 5.4 is required: 5.3 added --ip-address and 5.4 added IP-address
# issuance to the webroot plugin. The base is pinned by digest; the build fails
# if the pinned image is older than 5.4. No secrets are passed at build time.

# certbot/certbot:v5.8.0
FROM certbot/certbot@sha256:f70ad0adbb7e117f0fe42a63c553f28ea451edabc0148757b6efcd9735acaa20

RUN python3 -c "import sys, certbot; v = tuple(int(x) for x in certbot.__version__.split('.')[:2]); print('certbot', certbot.__version__); sys.exit(v < (5, 4))"

# /opt/cookbook is created explicitly: a COPY that creates its own parent
# directory gives that directory the --chmod mode as well, which left
# /opt/cookbook without its execute bit, so uid 65532 could not traverse it
# ("python3: can't open file '/opt/cookbook/certtool.py': Permission denied").
RUN mkdir -p /opt/cookbook && chown 65532:0 /opt/cookbook && chmod 0755 /opt/cookbook
COPY --chown=65532:0 --chmod=0555 certtool.py /opt/cookbook/certtool.py
COPY --chown=0:0 --chmod=0555 entrypoint.sh /usr/local/bin/cookbook-certbot

# Mount points owned by the unprivileged service user 65532 with group 0.
# Fresh named volumes copy this ownership, and Caddy (running with gid 0 and
# no capabilities beyond NET_BIND_SERVICE) can then read the challenge files
# and the group-readable certificate, but never write either.
RUN mkdir -p /var/lib/cookbook-certbot /var/www/acme /certs \
 && chown 65532:0 /var/lib/cookbook-certbot /var/www/acme /certs \
 && chmod 0700 /var/lib/cookbook-certbot \
 && chmod 0755 /var/www/acme \
 && chmod 0750 /certs

ENV HOME=/tmp PYTHONDONTWRITEBYTECODE=1
USER 65532:0

# Smoke test as the service user: certtool must be readable and runnable on
# this path, and must accept a public IPv4 and refuse a private one. A
# packaging-permission regression fails the build, not the deployment.
RUN python3 /opt/cookbook/certtool.py check-host 9.9.9.9 \
 && ! python3 /opt/cookbook/certtool.py check-host 10.0.0.1 \
 && cookbook-certbot bogus-command 2>&1 | grep -q "unknown command"

ENTRYPOINT ["/usr/local/bin/cookbook-certbot"]
CMD ["run"]
