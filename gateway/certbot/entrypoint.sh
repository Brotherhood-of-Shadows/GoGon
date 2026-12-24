#!/bin/sh
# Cookbook certbot service.
#
#   run      (default) Rehearse issuance against the Let's Encrypt staging CA
#            once, then obtain the public IP certificate for PUBLIC_HOSTNAME
#            (HTTP-01 through Caddy's read-only webroot, 'shortlived' profile),
#            check renewal every 6 hours and publish every validated
#            certificate atomically into /certs for Caddy.
#   dry-run  Staging-only rehearsal (certbot --dry-run). It never saves,
#            replaces or publishes a certificate.
#   status   Print the published certificate's fingerprint and expiry.
#
# This container gets only PUBLIC_HOSTNAME and ACME_EMAIL. It has no Docker
# socket, no published port and no route to the api or mysql services.
set -eu

STATE=/var/lib/cookbook-certbot
WEBROOT=/var/www/acme
CERTS=/certs
NAME=cookbook-ip
LIVE="$STATE/config/live/$NAME"
RENEWAL_CONF="$STATE/config/renewal/$NAME.conf"
STAGING_OK="$STATE/staging-validated"
TOOL=/opt/cookbook/certtool.py
CADDY_URL=http://caddy

# Renewal checks run every 6 hours (the plan requires at most 12). certbot
# renews when ARI says so, which for Let's Encrypt is about 2/3 of the
# lifetime, and at the latest 4 days before expiry (renew_before_expiry).
RENEW_INTERVAL=21600
RENEW_BEFORE="4 days"
# A failed first issuance is retried after 30 minutes, well inside Let's
# Encrypt's limit of 5 failed validations per identifier per hour.
RETRY_INTERVAL=1800

log() { printf '%s cookbook-certbot: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { log "ERROR: $*"; exit 1; }

certbot_cmd() {
	certbot --non-interactive \
		--config-dir "$STATE/config" --work-dir "$STATE/work" --logs-dir "$STATE/logs" "$@"
}

# The single issuance command. The production call passes no extra argument;
# the rehearsal passes --dry-run, which certbot always sends to the staging CA.
obtain() {
	certbot_cmd certonly "$@" \
		--agree-tos --email "$ACME_EMAIL" --no-eff-email \
		--webroot --webroot-path "$WEBROOT" \
		--preferred-profile shortlived --ip-address "$PUBLIC_HOSTNAME" \
		--cert-name "$NAME"
}

check_env() {
	[ -n "${ACME_EMAIL:-}" ] || die "ACME_EMAIL is not set in .env"
	case "$ACME_EMAIL" in
		*[[:space:]]* | *@*@* ) die "ACME_EMAIL is not a single email address (value not printed)" ;;
		*@example.com | *@example.org | *@example.net ) die "ACME_EMAIL is still the .env.example placeholder" ;;
		?*@?*.?* ) ;;
		* ) die "ACME_EMAIL is not an email address (value not printed)" ;;
	esac
	python3 "$TOOL" check-host "${PUBLIC_HOSTNAME:-}" || die "refusing to request a certificate"
}

# Copy certbot's current lineage to /certs only if it validates; otherwise the
# published certificate stays exactly as it was.
publish() {
	[ -d "$LIVE" ] || return 0
	python3 "$TOOL" export "$LIVE" "$CERTS" "$PUBLIC_HOSTNAME" \
		|| log "WARNING: certbot's certificate failed validation; the published certificate is unchanged"
}

wait_for_caddy() {
	until python3 "$TOOL" probe "$WEBROOT" "$PUBLIC_HOSTNAME" "$CADDY_URL"; do
		log "waiting for caddy to serve the HTTP-01 webroot on port 80"
		sleep 15
	done
}

run() {
	check_env
	while :; do
		if [ -f "$RENEWAL_CONF" ] && ! python3 "$TOOL" check-lineage "$LIVE" "$PUBLIC_HOSTNAME"; then
			log "ERROR: not renewing a certificate for another address; the published certificate is unchanged"
			pause=$RETRY_INTERVAL
		elif [ -f "$RENEWAL_CONF" ]; then
			python3 "$TOOL" set-renew-window "$RENEWAL_CONF" "$RENEW_BEFORE" \
				|| log "WARNING: could not set renew_before_expiry"
			certbot_cmd renew --cert-name "$NAME" --no-random-sleep-on-renew \
				|| log "WARNING: renewal attempt failed; the published certificate is unchanged"
			publish
			pause=$RENEW_INTERVAL
		else
			wait_for_caddy
			if [ ! -f "$STAGING_OK" ]; then
				log "rehearsing issuance against the Let's Encrypt staging CA (dry run)"
				if obtain --dry-run; then
					touch "$STAGING_OK"
					log "staging rehearsal passed"
				else
					log "WARNING: staging rehearsal failed; no production request is made. Retrying in $RETRY_INTERVAL s"
					sleep "$RETRY_INTERVAL"
					continue
				fi
			fi
			log "requesting the public IP certificate from Let's Encrypt"
			if obtain; then
				publish
				pause=$RENEW_INTERVAL
			else
				log "WARNING: issuance failed. Retrying in $RETRY_INTERVAL s"
				pause=$RETRY_INTERVAL
			fi
		fi
		sleep "$pause"
	done
}

dry_run() {
	check_env
	if [ -f "$RENEWAL_CONF" ]; then
		certbot_cmd renew --dry-run --cert-name "$NAME" --no-random-sleep-on-renew
	else
		obtain --dry-run
	fi
	log "dry run passed; nothing was saved or published"
}

case "${1:-run}" in
	run) run ;;
	dry-run) dry_run ;;
	status) python3 "$TOOL" health "$CERTS" "${PUBLIC_HOSTNAME:-}" --min-hours 0 ;;
	*) die "unknown command '$1' (expected run, dry-run or status)" ;;
esac
