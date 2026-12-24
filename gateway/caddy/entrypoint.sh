#!/bin/sh
# Caddy entrypoint.
#
# Starts Caddy with Caddyfile.production when the certbot service has
# published a complete public certificate, otherwise with Caddyfile.bootstrap
# (Caddy's local CA, only so that HTTP-01 challenges can be answered). A
# background watcher then reloads Caddyfile.production whenever certbot
# publishes a new release. It talks to the admin API on 127.0.0.1:2019, which
# only this container can reach. A reload that fails validation leaves the
# running configuration and certificate in place.
#
# The watcher records the TLS mode in $TLS_STATE and touches it on every
# pass; the compose health check is healthy only in production mode with a
# live watcher.
set -eu

CONF_DIR=${COOKBOOK_CONF_DIR:-/etc/caddy}
CERT_DIR=${COOKBOOK_CERT_DIR:-/etc/caddy/certs}
TLS_STATE=${COOKBOOK_TLS_STATE:-/tmp/cookbook-tls-mode}
WATCH_INTERVAL=${COOKBOOK_WATCH_INTERVAL:-30}
ADMIN=127.0.0.1:2019

log() { printf '%s cookbook-caddy: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }

file_sha256() { sha256sum < "$1" | cut -d ' ' -f 1; }

# Prints the release that $CERT_DIR/current points to if the release is
# complete and both files match the hashes certbot wrote in its 'ready' file.
# Fails (printing nothing) otherwise.
published_release() {
	link=$(readlink "$CERT_DIR/current" 2>/dev/null) || return 1
	rel="$CERT_DIR/$link"
	[ -f "$rel/ready" ] && [ -f "$rel/fullchain.pem" ] && [ -f "$rel/privkey.pem" ] || return 1
	want_chain=$(sed -n 's/^fullchain_sha256=//p' "$rel/ready")
	want_key=$(sed -n 's/^privkey_sha256=//p' "$rel/ready")
	[ -n "$want_chain" ] && [ -n "$want_key" ] || return 1
	[ "$(file_sha256 "$rel/fullchain.pem")" = "$want_chain" ] || return 1
	[ "$(file_sha256 "$rel/privkey.pem")" = "$want_key" ] || return 1
	printf '%s\n' "$link"
}

# caddy's error text names files and parse errors, never key bytes; PEM blocks
# are stripped anyway before anything reaches the log.
redact() { sed '/-----BEGIN/,/-----END/d'; }

production_valid() {
	out=$(caddy validate --config "$CONF_DIR/Caddyfile.production" --adapter caddyfile 2>&1) && return 0
	log "ERROR: Caddyfile.production with the published certificate failed validation:"
	printf '%s\n' "$out" | redact | tail -n 5 >&2
	return 1
}

reload_production() {
	production_valid || return 1
	out=$(caddy reload --config "$CONF_DIR/Caddyfile.production" --adapter caddyfile --address "$ADMIN" --force 2>&1) && return 0
	log "ERROR: caddy reload failed:"
	printf '%s\n' "$out" | redact | tail -n 5 >&2
	return 1
}

set_mode() { printf '%s\n' "$1" > "$TLS_STATE"; }

watch() {
	loaded=$1
	while :; do
		sleep "$WATCH_INTERVAL"
		if release=$(published_release) && [ "$release" != "$loaded" ]; then
			if reload_production; then
				loaded=$release
				set_mode production
				log "tls-mode=production: loaded public certificate $release"
			else
				log "keeping the running configuration and certificate (release ${loaded:-none})"
			fi
		fi
		touch "$TLS_STATE"
	done
}

main() {
	loaded=
	mode=bootstrap
	if release=$(published_release) && production_valid; then
		loaded=$release
		mode=production
	fi
	set_mode "$mode"
	if [ "$mode" = production ]; then
		log "tls-mode=production: public certificate $loaded"
	else
		log "tls-mode=bootstrap: no verified public certificate yet; serving HTTP-01 challenges and a LOCAL certificate that is NOT valid for testers"
	fi
	watch "$loaded" &
	exec caddy run --config "$CONF_DIR/Caddyfile.$mode" --adapter caddyfile
}

# Tests source this file with COOKBOOK_ENTRYPOINT_LIB=1 to call the functions.
if [ "${COOKBOOK_ENTRYPOINT_LIB:-}" != 1 ]; then
	main
fi
