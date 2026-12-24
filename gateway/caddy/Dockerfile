# Caddy with the public site's configuration and the TLS entrypoint baked in. PUBLIC_HOSTNAME is a
# runtime variable supplied by compose.yaml.

# caddy:2-alpine (2.11.4)
FROM caddy@sha256:de23def33b17fb5d1290b0f6c2add1d70780e52341896c00a4c8a2a2fe9d355e
COPY global.caddy site.caddy Caddyfile.bootstrap Caddyfile.production /etc/caddy/
COPY --chmod=0555 entrypoint.sh /usr/local/bin/cookbook-caddy
# Mount points of the certbot-written volumes, owned like certbot's own image (uid 65532, gid 0) in
# case this container creates the volume first. Caddy mounts both read-only.
RUN mkdir -p /var/www/acme /etc/caddy/certs \
 && chown 65532:0 /var/www/acme /etc/caddy/certs \
 && chmod 0755 /var/www/acme \
 && chmod 0750 /etc/caddy/certs
ENTRYPOINT ["/usr/local/bin/cookbook-caddy"]
