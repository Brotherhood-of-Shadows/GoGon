# Move the VPS's public HTTPS entrance from cookbook to GoGon

Status: implemented (not deployed)
Project: specs/project.yaml
Target files: gateway/, docs/deployment.md, .github/workflows/ci.yml, .dockerignore

Owner decision, 2026-12-24: cookbook is being retired. Its Caddy and certbot are the only public entrance
for IMOB and the arena, so they move here. IMOB keeps its own project and database.

- AC-1: `/imob/` and `/arena/` keep their addresses, content policies and cookie rules; the rest is 404.
- AC-2: the current certificate and its renewal state are reused; no new certificate is requested.
- AC-3: a separate Compose project, so a GoGon update does not interrupt the sites.
- AC-4: the switch can be undone by stopping the gateway and starting cookbook's two services.
- AC-5: gateway/tests/tls-integration.sh covers certificates, rotation, routes, cookies and a stopped app.

Not included: deleting the cookbook project or its data. That waits for the owner's confirmation.
