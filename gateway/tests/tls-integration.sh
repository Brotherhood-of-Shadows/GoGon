#!/usr/bin/env bash
# Container-level TLS test for the gateway, run by CI.
#
# Builds the real certbot and web images and follows the first-install flow
# with a throwaway test CA and a placeholder public IP (no ACME request is
# made):
#   - certtool's unit tests pass inside the pinned certbot image;
#   - Caddy (cap_drop ALL + NET_BIND_SERVICE) starts in bootstrap mode, is
#     unhealthy, serves HTTP-01 files that the unprivileged certbot user
#     (65532:0) writes into the read-only-mounted webroot, and answers every
#     other HTTP path with a 308 to HTTPS;
#   - a certificate published by the certbot user is loaded by the watcher
#     through the loopback admin API and served to clients that send no SNI;
#   - a newer release replaces it without a restart;
#   - /imob/ reaches a separate upstream with its own CSP and no cookies;
#   - /gogon/ does too, and receives its own cookie only; old /arena/ links go there;
#   - port 8443 reaches the dashboard with its own cookie, and hides the relay routes;
#   - the admin API (2019) is not reachable from another container.
set -euo pipefail

IP=9.9.9.9
P=gogon-gateway-ci
TESTS="$(cd "$(dirname "$0")" && pwd)"
cd "$TESTS/.."
WORK="$(mktemp -d)"

cleanup() {
	rc=$?
	if [ "$rc" -ne 0 ]; then
		echo "---- caddy logs ----"
		docker logs "$P-caddy" 2>&1 | tail -n 50 || true
		echo "---- imob fixture logs ----"
		docker logs "$P-imob" 2>&1 | tail -n 25 || true
	fi
	docker rm -f "$P-caddy" "$P-imob" "$P-arena" "$P-control" > /dev/null 2>&1 || true
	docker network rm "$P-edge" "$P-imob-proxy" > /dev/null 2>&1 || true
	docker volume rm "$P-certs" "$P-acme" > /dev/null 2>&1 || true
	rm -rf -- "$WORK"
	exit "$rc"
}
trap cleanup EXIT

certbot_run() {
	docker run --rm --user 65532:0 --read-only --tmpfs /tmp --cap-drop ALL \
		--security-opt no-new-privileges:true -v "$TESTS:/tests:ro" "$@"
}

served_cert() {
	openssl s_client -connect 127.0.0.1:18443 -noservername < /dev/null 2> /dev/null | openssl x509 -noout "$@"
}

tls_mode() { docker exec "$P-caddy" cat /tmp/cookbook-tls-mode; }
in_production() { [ "$(tls_mode)" = production ]; }
bootstrap_cert_served() { served_cert -issuer | grep -q "Caddy Local Authority"; }
cert_changed() { [ "$(served_cert -fingerprint -sha256)" != "$first" ]; }

caddy_healthy() {
	docker exec "$P-caddy" sh -c 'grep -qx production /tmp/cookbook-tls-mode && [ -n "$(find /tmp/cookbook-tls-mode -mmin -3)" ]'
}

wait_for() {
	for _ in $(seq 40); do
		if "$@"; then return 0; fi
		sleep 1
	done
	return 1
}

echo "== build images"
docker build -q -t "$P-certbot" certbot
docker build -q -t "$P-web" caddy

echo "== certtool is readable and runnable as the service user (uid 65532)"
certbot_run --entrypoint python3 "$P-certbot" /opt/cookbook/certtool.py check-host $IP

echo "== certtool unit tests inside the certbot image"
certbot_run -e CERTTOOL=/opt/cookbook/certtool.py --entrypoint python3 "$P-certbot" \
	-m unittest discover -s /tests -p test_certtool.py

echo "== start caddy before any certificate exists"
docker volume create "$P-certs" > /dev/null
docker volume create "$P-acme" > /dev/null
certbot_run -v "$P-certs:/certs" --entrypoint true "$P-certbot"   # certbot's image initialises this volume
docker network create "$P-edge" > /dev/null
docker run -d --name "$P-caddy" --network "$P-edge" \
	--cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges:true \
	-e PUBLIC_HOSTNAME=$IP -e COOKBOOK_WATCH_INTERVAL=2 \
	-v "$P-certs:/etc/caddy/certs:ro" -v "$P-acme:/var/www/acme:ro" \
	-p 127.0.0.1:18080:80 -p 127.0.0.1:18443:443 -p 127.0.0.1:18444:8443 "$P-web" > /dev/null
wait_for curl -s -o /dev/null http://127.0.0.1:18080/
[ "$(tls_mode)" = bootstrap ]
wait_for bootstrap_cert_served
if caddy_healthy; then echo "caddy reports healthy with the bootstrap certificate"; exit 1; fi

echo "== HTTP: challenge files only (written by the certbot user), everything else 308"
certbot_run --network "$P-edge" -v "$P-acme:/var/www/acme" --entrypoint python3 "$P-certbot" \
	/opt/cookbook/certtool.py probe /var/www/acme $IP "http://$P-caddy"
answer="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -H "Host: $IP" 'http://127.0.0.1:18080/recipes?x=1')"
[ "$answer" = "308 https://$IP/recipes?x=1" ] || { echo "unexpected HTTP answer: $answer"; exit 1; }

echo "== publish a certificate as the certbot user; the watcher loads it"
certbot_run -v "$P-certs:/certs" --entrypoint python3 "$P-certbot" /tests/publish_fixture.py /certs $IP > "$WORK/ca1.pem"
wait_for in_production
answer="$(curl -sS --cacert "$WORK/ca1.pem" --connect-to $IP:443:127.0.0.1:18443 -D "$WORK/headers" -o /dev/null -w '%{http_code}' "https://$IP/")"
[ "$answer" = 404 ]
grep -qi '^strict-transport-security: max-age=31536000; includeSubDomains' "$WORK/headers"
if curl -sS --connect-to $IP:443:127.0.0.1:18443 -o /dev/null "https://$IP/" 2> /dev/null; then
	echo "the test certificate was trusted without its CA"; exit 1
fi
served_cert -ext subjectAltName | grep -q "IP Address:$IP"
caddy_healthy
first="$(served_cert -fingerprint -sha256)"

echo "== /imob/ uses the shared network and preserves the upstream CSP"
docker network create --internal "$P-imob-proxy" > /dev/null
docker network connect "$P-imob-proxy" "$P-caddy"
cat > "$WORK/imob.Caddyfile" <<'CADDY'
http://:8080 {
	@cookie header Cookie *
	respond @cookie "unexpected cookie" 400
	header Content-Security-Policy "img-src https:"
	header Set-Cookie "upstream=fixture; Path=/"
	respond "{uri}"
}
CADDY
docker run -d --name "$P-imob" --network "$P-imob-proxy" --network-alias imob-caddy \
	-v "$WORK/imob.Caddyfile:/etc/caddy/imob.Caddyfile:ro" --entrypoint caddy "$P-web" \
	run --config /etc/caddy/imob.Caddyfile --adapter caddyfile > /dev/null
public_https() { curl -sS --cacert "$WORK/ca1.pem" --connect-to "$IP:443:127.0.0.1:18443" "$@"; }
wait_for public_https --fail -o /dev/null "https://$IP/imob/"
answer="$(public_https -o /dev/null -w '%{http_code} %{redirect_url}' "https://$IP/imob")"
[ "$answer" = "308 https://$IP/imob/" ]
answer="$(public_https -o /dev/null -w '%{http_code} %{redirect_url}' "https://$IP/imob?city=Pato%20Branco")"
[ "$answer" = "308 https://$IP/imob/?city=Pato%20Branco" ]
answer="$(public_https --fail -D "$WORK/imob-headers" -H 'Cookie: session=fixture' "https://$IP/imob/api/health?x=1")"
[ "$answer" = '/api/health?x=1' ]
grep -qi '^content-security-policy: img-src https:' "$WORK/imob-headers"
grep -qi '^strict-transport-security: max-age=31536000; includeSubDomains' "$WORK/imob-headers"
if grep -qiE '^(server|set-cookie):|^content-security-policy: default-src' "$WORK/imob-headers"; then
	echo "unexpected response header on /imob/"; exit 1
fi
[ "$(public_https -o /dev/null -w '%{http_code}' "https://$IP/imob-other")" = 404 ]

echo "== /gogon/ receives its own cookie only, and old /arena/ links go there"
cat > "$WORK/arena.Caddyfile" <<'CADDY'
http://:8080 {
	header Content-Security-Policy "script-src arena"
	header Set-Cookie "gg_arena=fixture; Path=/gogon/"
	respond "{uri} {http.request.header.Cookie}"
}
CADDY
docker run -d --name "$P-arena" --network "$P-imob-proxy" --network-alias gogon-arena \
	-v "$WORK/arena.Caddyfile:/etc/caddy/arena.Caddyfile:ro" --entrypoint caddy "$P-web" \
	run --config /etc/caddy/arena.Caddyfile --adapter caddyfile > /dev/null
wait_for public_https --fail -o /dev/null "https://$IP/gogon/"
answer="$(public_https -o /dev/null -w '%{http_code} %{redirect_url}' "https://$IP/gogon?x=1")"
[ "$answer" = "308 https://$IP/gogon/?x=1" ]
for old in arena arena/ arena/index.html; do
	answer="$(public_https -o /dev/null -w '%{http_code} %{redirect_url}' "https://$IP/$old?arena=moves")"
	[ "$answer" = "308 https://$IP/gogon/arena?arena=moves" ]
done
answer="$(public_https --fail -D "$WORK/arena-headers" -H 'Cookie: session=fixture; gg_arena=own' "https://$IP/gogon/api/me?x=1")"
[ "$answer" = '/api/me?x=1 gg_arena=own' ]
grep -qi '^content-security-policy: script-src arena' "$WORK/arena-headers"
grep -qi '^set-cookie: gg_arena=fixture' "$WORK/arena-headers"
grep -qi '^strict-transport-security: max-age=31536000; includeSubDomains' "$WORK/arena-headers"

echo "== port 8443 is the dashboard: host, client address and streams pass, relay routes do not"
cat > "$WORK/control.Caddyfile" <<'CADDY'
http://:8787 {
	respond "{uri} {http.request.host}:{http.request.port} {http.request.header.X-Forwarded-For} {http.request.header.Cookie}"
}
CADDY
docker run -d --name "$P-control" --network "$P-imob-proxy" --network-alias gogon-control \
	-v "$WORK/control.Caddyfile:/etc/caddy/control.Caddyfile:ro" --entrypoint caddy "$P-web" \
	run --config /etc/caddy/control.Caddyfile --adapter caddyfile > /dev/null
control_https() { curl -sS --cacert "$WORK/ca1.pem" --connect-to "$IP:8443:127.0.0.1:18444" "$@"; }
wait_for control_https --fail -o /dev/null "https://$IP:8443/"
answer="$(control_https --fail -H 'X-Forwarded-For: 1.2.3.4' -H 'Cookie: gg_session=own' "https://$IP:8443/api/state")"
case "$answer" in
	*1.2.3.4*) echo "a client can choose its own address: $answer"; exit 1 ;;
	"/api/state $IP:8443 "*" gg_session=own") ;;
	*) echo "unexpected dashboard request: $answer"; exit 1 ;;
esac
for admin in admin admin/ admin/x; do
	[ "$(public_https -o /dev/null -w '%{http_code} %{redirect_url}' "https://$IP/gogon/$admin")" = "302 https://$IP:8443/" ]
done
[ "$(control_https -o /dev/null -w '%{http_code}' "https://$IP:8443/relay/guide/lease")" = 404 ]

echo "== an app that is down answers 502 and the other keeps working"
docker stop -t 1 "$P-imob" > /dev/null
[ "$(public_https -o /dev/null -w '%{http_code}' "https://$IP/imob/")" = 502 ]
[ "$(public_https -o /dev/null -w '%{http_code}' "https://$IP/gogon/")" = 200 ]

echo "== the admin API is not reachable from another container"
if certbot_run --network "$P-edge" --entrypoint python3 "$P-certbot" \
	-c "import socket; socket.create_connection(('$P-caddy', 2019), 3)" 2> /dev/null; then
	echo "port 2019 is reachable from the edge network"; exit 1
fi

echo "== rotation: a newer release replaces the served certificate"
certbot_run -v "$P-certs:/certs" --entrypoint python3 "$P-certbot" /tests/publish_fixture.py /certs $IP > "$WORK/ca2.pem"
wait_for cert_changed
curl -sS --cacert "$WORK/ca2.pem" --connect-to $IP:443:127.0.0.1:18443 -o /dev/null "https://$IP/"
caddy_healthy

echo "TLS integration OK"
