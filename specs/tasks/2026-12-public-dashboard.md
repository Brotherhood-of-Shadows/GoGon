# The dashboard on the internet, with live container logs

Status: implemented (not deployed)
Project: specs/project.yaml
Target files: control-plane/, compose.public.yaml, gateway/, config/registry.mjs, docs/deployment.md

Owner decision, 2026-12-28: open the dashboard without an SSH tunnel, and see container logs in it.

- AC-1: `https://<public address>:8443/` serves the dashboard with its own login, and `/gogon/admin` leads there. Without a session it gives the login page only.
- AC-2: it is off until `GG_CONTROL_PUBLIC_URL` is set in `.env`; removing the line turns it off. The SSH tunnel keeps working.
- AC-3: its own port makes it another origin than `/imob/` and `/gogon/`, so their pages cannot act in it.
- AC-4: failed logins are limited per visitor (5) and in total (30) every 15 minutes; guesses from the internet cannot lock the tunnel.
- AC-8: the public address also asks for an authenticator app code (RFC 6238), each accepted once; GoGon does not start with a public address and no key. The tunnel asks for none, so a lost phone locks nobody out.
- AC-5: the relay routes are not published.
- AC-6: the Logs tab shows the last 500 lines and then new ones of any `gogon` or `gateway` container; other projects are not listed.
- AC-7: only the `logs` container has the Docker socket; it publishes no port and only gogon can reach it. Stored secrets are hidden in log lines.
