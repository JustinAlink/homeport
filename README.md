<div align="center">

<img src="docs/logo.png" width="88" height="88" alt="homeport logo">

# homeport

**A zero-config status hub for your self-hosted Docker fleet — no tiles to configure.**

[![CI](https://github.com/JustinAlink/homeport/actions/workflows/ci.yml/badge.svg)](https://github.com/JustinAlink/homeport/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/JustinAlink/homeport?color=2ea44f)](https://github.com/JustinAlink/homeport/releases)
[![Image](https://img.shields.io/badge/ghcr.io-justinalink%2Fhomeport-2496ED?logo=docker&logoColor=white)](https://github.com/JustinAlink/homeport/pkgs/container/homeport)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

Point it at your Docker socket and your reverse proxy — it builds the dashboard for you.
No tiles to configure: every container shows up automatically, with its status and the
domain that points to it.

[Quick start](#quick-start) · [Features](#why-homeport) · [Compare](#how-it-compares) · [Security](#security)

</div>

![homeport dashboard](docs/screenshot.png)

> Want to see it before wiring up Docker? Run it with `HOMEPORT_DEMO=true` for a
> synthetic fleet (the screenshot above is demo mode).

<details>
<summary><b>Table of contents</b></summary>

- [Why homeport?](#why-homeport)
- [How it compares](#how-it-compares)
- [Quick start](#quick-start)
- [Get your first service online](#get-your-first-service-online)
- [Configuration](#configuration)
- [Reverse-proxy support](#reverse-proxy-support)
- [Watch multiple hosts](#watch-multiple-hosts)
- [Manage domains (proxy admin)](#manage-domains-proxy-admin)
- [Compose stacks](#compose-stacks)
- [History & alerts](#history--alerts)
- [Updates & auto-update](#updates--auto-update)
- [Security](#security)
- [App catalog](#app-catalog)
- [Git-backed stacks](#git-backed-stacks)
- [Backup & restore](#backup--restore)
- [Support](#support)
- [License](#license)

</details>

## Why homeport?

If you self-host, you already know what's running — it's just scattered across `docker ps`, your
reverse-proxy admin, and a dashboard you hand-edit every time you add a service. homeport reads it
all live and builds the page for you. **Zero tiles to configure.**

### 🔎 Discover & monitor
- **Auto-discovery** — every container appears on its own: name, image, status, health, ports.
- **Automatic domains**: homeport reads your reverse proxy, so it already knows `webapp → app.example.com`: Nginx Proxy Manager, nginx, Caddy, Traefik (labels, file or API), caddy-docker-proxy, Pangolin and Cloudflare Tunnels.
- **Live** — updates the instant a container starts, stops, or goes unhealthy (Docker events, not polling).
- **Graphs & uptime**: per-container CPU/RAM sparklines, per-stack totals, and a fleet graph from 1 hour to 30 days (containers vs. whole-machine, straight from procfs). Every container gets an uptime figure for 24 hours, 7 and 30 days with a bar per day, and Prometheus can scrape it all from `/api/metrics`. [Details](docs/history-and-metrics.md).
- **Find anything fast**: <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>K</kbd> jumps to any container, stack or page and runs actions ("restart sonarr", "jelly logs"); <kbd>?</kbd> lists every shortcut. The dashboard filters by status, flags what needs attention, pins favourites to the top, and switches between cards and a dense list.
- **Alerts**: down / unhealthy / recovered over Discord, Slack, ntfy, Apprise (Gotify/Pushover/Telegram/…), custom webhooks, or email, with anti-flap debounce. They say why: exit code, out of memory or a failing health check.
  Full disks and TLS certificates are watched too (expiring, renewed, no longer trusted). Snooze one app while you work on it, pause everything for an hour, or set weekly maintenance windows.
- **Public status page** (opt-in): a page at `/status` for the people who use your apps, showing only what you pick, under names you choose, with 30 days of uptime bars. [Status page](docs/status-page.md).
- **Ask an AI assistant**: a built-in, read-only [MCP server](docs/mcp.md) lets Claude and other assistants answer "what serves app.example.com?" or "what needs updating?" from live data.

### 🛠️ Manage — opt-in, only what you enable
- **A page per container** — live logs, a **web terminal**, an **env editor** (secrets stay write-only), and one-click **image updates**.
- **Lifecycle controls** — start / stop / restart / recreate / delete (off by default).
- **Compose stacks** — edit the YAML in the browser (validated before it lands) and deploy / down / restart / pull with output streamed live.
- **Safe updates in one place**: every outdated image grouped by stack. If an app doesn't work after its update, the previous version is put back. Opt-in auto-updates wait a few days before installing a new image.

### 🌐 Domains, proxy & apps
- **Exposure report**: how every app can be reached, by domain and by port. It flags an app that is
  also reachable *around* the proxy (skipping its HTTPS and login), plain HTTP, open databases and
  admin ports, and containers that control Docker, each with the exact compose line to fix it. A
  finding you meant to have can be accepted with a reason. [How it works](docs/operations.md#exposure-report).
- **Proxy management** — create / edit / remove routes from the UI (Nginx Proxy Manager, Caddy, or Traefik).
- **App catalog** — one-click install curated + Portainer-compatible templates, plus **Docker Hub & GitHub** tabs that auto-dockerize any image or repo — including [a reverse proxy itself](#get-your-first-service-online).
- **Git-backed stacks**: deploy straight from a repo and update with one click, on every push (a signed webhook from GitHub, Gitea, Forgejo, GitLab or Bitbucket) or on a schedule. [Deploy on push](docs/git-webhooks.md).

_Plus real app logos, systemd services, multi-host aggregation, backup & restore, and an in-app settings page for all of it._

**Read-only out of the box** — every capability that writes is a separate opt-in you control. See [Security](#security).

## How it compares

homeport is built around one idea: your reverse proxy already knows which domain reaches which
container. homeport reads that configuration as it is (no labels to add), can write routes back,
and checks how every app can actually be reached. Management is there too, off until you turn it on.

| | **homeport** | Arcane | Dockhand | Komodo | Portainer CE | Dozzle |
|---|---|---|---|---|---|---|
| Domain for each container | **Read from the proxy's own config**: NPM, Caddyfile, nginx, Traefik (labels, file or API), caddy-docker-proxy and Pangolin labels, Cloudflare Tunnels | No | Traefik, Pangolin and caddy-docker-proxy labels | Typed in by hand | No | A label you add |
| Create and edit proxy routes | ✅ NPM, Caddy, Traefik file | No | No | No | Kubernetes Ingress only | No |
| Exposure report (what skips the proxy, plain HTTP, open ports) | ✅ | No | Compose check warns about open database ports | No | No | No |
| Read-only until you opt in | ✅ tiered | No | No | No | No | ✅ actions off by default |
| Compose stacks in the browser | ✅ | ✅ | ✅ | ✅ | ✅ | No |
| Image updates: check and apply | ✅ | ✅ | ✅ | ✅ | Re-pull by hand (the indicator is Business-only) | ✅ |
| Down / unhealthy alerts | ✅ | Auto-heal restarts only | ✅ | ✅ state changes | Business-only | ✅ rules you write |
| Single sign-on | ✅ OIDC, plus forward-auth and TOTP | ✅ OIDC | ✅ OIDC | ✅ OIDC | Custom OAuth2 | ✅ OIDC |
| Vulnerability scans | No | ✅ Trivy | ✅ Grype, Trivy | No | No | No |
| Beyond plain Docker | [Podman](#run-it-on-podman) | Swarm, Podman | Podman | Swarm, Podman | Swarm, Kubernetes, Podman | Swarm, Kubernetes, Podman |
| License | GPL-3.0 | BSD-3-Clause | BUSL-1.1 (free for personal use) | GPL-3.0 | Zlib | MIT |

<sub>Checked on 2026-11-25 against Arcane 3.1.1, Dockhand 1.0.59, Komodo 2.3.4, Portainer CE 2.45.4 and
Dozzle 11.5.0, from each project's own docs and code (Komodo's Podman support on 2026-12-01).
Portainer CE [ends with 2.45](https://www.portainer.io/blog/portainer-3-is-kubernetes-first-not-kubernetes-only),
which gets fixes until some time in 2027. Something out of date? Please
[open an issue](https://github.com/JustinAlink/homeport/issues).</sub>

**Pick something else if…**

- you need **vulnerability scanning**: Arcane or Dockhand;
- you run **Swarm**: Arcane, Dozzle, Komodo or Portainer; or **Kubernetes**: Dozzle or Portainer;
- **logs** are what you mostly look at: Dozzle;
- you want to edit a container's **healthcheck** from the UI: not there yet, and the Docker Engine API
  can't change it live anyway (it needs a recreate). CPU/RAM limits, restart policy and the full compose
  file can all be edited live.

The exposure report shows how every app can be reached, and the exact line that closes what shouldn't be open:

![exposure report](docs/exposure.png)

Every container has its own page — overview, logs, terminal, domains, and updates:

![service page](docs/service-page.png)

And, if you switch it on, a public status page for the people who use your apps:

![status page](docs/status-page.png)

## Quick start

**Try it in 30 seconds** (synthetic fleet, no Docker access needed):

```bash
docker run --rm -p 3004:3000 -e HOMEPORT_DEMO=true -e HOMEPORT_ADMIN_PASSWORD=demo \
  ghcr.io/justinalink/homeport:latest
# open http://localhost:3004  ·  log in with "demo"
```

**Install on a server — one command** (recommended). Installs Docker if it's missing,
creates the reverse-proxy network, fetches the hardened compose setup (read-only Docker
socket proxy), generates a session secret, and starts it:

```bash
curl -fsSL https://raw.githubusercontent.com/JustinAlink/homeport/main/install.sh | sh
# → prints a setup link with a one-time code: open it and create your admin password
```

Rather read the script before running it (a good habit for any `curl | sh`)?

```bash
curl -fsSLO https://raw.githubusercontent.com/JustinAlink/homeport/main/install.sh
less install.sh        # inspect it
sh install.sh
```

**Simplest — just point it at Docker** (raw socket, mounted read-only, no proxy):

```bash
docker run -d --name homeport -p 3004:3000 \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -v homeport-data:/data \
  ghcr.io/justinalink/homeport:latest
docker logs homeport 2>&1 | grep "setup code"   # the one-time setup code
# open http://<host>:3004, enter the code, create your admin password
```

> **For a quick local look only.** A `:ro` socket mount isn't a real security boundary — the
> Docker API is root-equivalent, so anything in the container could still control Docker. For a
> server (or anything exposed), use the one-command install above: it runs homeport behind a
> locked-down `docker-socket-proxy` that only exposes the calls it needs.

No env vars required: on first visit homeport walks you through **setting an admin
password** (and generates a session secret for you). To prove it's you and not whoever
finds a fresh install first, setup asks for a **one-time setup code** that homeport prints
to its own log at startup (`docker logs homeport`). Only someone with Docker access on the
server can read it; every restart makes a new one. Prefer headless? Set
`HOMEPORT_ADMIN_PASSWORD` instead and skip the setup screen.

<details>
<summary><b>Set it up by hand</b> — what <code>install.sh</code> automates</summary>

```bash
docker network create npm-network        # shared reverse-proxy network (compose needs it)
curl -O https://raw.githubusercontent.com/JustinAlink/homeport/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/JustinAlink/homeport/main/.env.example
# (optional) edit .env — it runs fine on defaults; the session secret is auto-generated
docker compose up -d
docker compose logs homeport | grep "setup code"   # enter it on the setup page
```

The compose file pulls the official image and runs homeport against a
`tecnativa/docker-socket-proxy` (read-only Docker API — the app never gets the raw socket).

</details>

Once it's up, put it behind your reverse proxy with a real domain + HTTPS —
see **[Get your first service online](#get-your-first-service-online)**. Then set
`HOMEPORT_BIND=127.0.0.1` in `.env` and `docker compose up -d`: Docker-published ports
bypass ufw/firewalld, so without it `:3004` stays open to the internet over plain HTTP.

### Get your first service online

homeport *shows* what's running; a **reverse proxy** is what puts it on a real domain with
HTTPS. On a fresh box the flow is:

1. **Point a domain at your server** — a DNS `A` record like `home.example.com → your.server.ip`.
   A wildcard `*.example.com` lets every service get its own subdomain.
2. **Run a reverse proxy.** [Nginx Proxy Manager](https://nginxproxymanager.com) is the friendly
   default (it handles Let's Encrypt HTTPS for you). Don't have one yet? Install it straight from
   homeport's **[App catalog](#app-catalog)** (Docker Hub → *nginx-proxy-manager*), or bring your own
   (Caddy / Traefik / plain Nginx all work). Then point homeport at it (`NPM_HOST_CONF_DIR`) so it
   reads your domains automatically.
3. **Add a route** — forward `home.example.com` → `homeport:3000`. With **[proxy management](#manage-domains-proxy-admin)**
   enabled you can do this from homeport's own *Add domain* button, no proxy UI needed.

That's it — homeport now shows each service with its live domain and an up/down dot.

### Build & publish your own image (no CI required)

`docker-compose.yml` pulls `ghcr.io/<owner>/homeport`. To publish that image yourself —
no GitHub Actions needed — log in once and build/push directly:

```bash
echo "$GITHUB_TOKEN" | docker login ghcr.io -u YOUR_USER --password-stdin   # PAT w/ write:packages
docker build -t ghcr.io/yourname/homeport:latest .
docker push ghcr.io/yourname/homeport:latest
```

Multi-arch (amd64 + arm64) via buildx: `docker buildx build --platform linux/amd64,linux/arm64 -t ghcr.io/yourname/homeport:latest --push .`.
Or skip the registry entirely and build on the host with `docker compose -f docker-compose.build.yml up -d --build`.

## Configuration

All via environment variables (set on the container at runtime):

| Variable | Default | Purpose |
|---|---|---|
| `HOMEPORT_ADMIN_PASSWORD` | _(first-run setup)_ | Admin login password. Leave unset to create it in the browser on first run (stored hashed; needs the one-time setup code from the log); set it for headless/locked deploys. |
| `HOMEPORT_ALLOW_OPEN` | `false` | `true` runs with **no login at all** while no password is set. Only for a trusted private network: anyone who reaches the URL gets every capability you enabled. The only way to turn the login off. |
| `HOMEPORT_SESSION_SECRET` | _(auto-generated)_ | Secret used to sign the session cookie. Generated and persisted under the data dir if unset; set it to keep sessions stable across re-creates without a volume. |
| `HOMEPORT_TRUSTED_PROXY` | `false` | `true` when homeport sits behind a reverse proxy you control: the login rate limiter then keys on `X-Forwarded-For`. Without it every visitor shares the proxy's address, so a few wrong passwords from anyone lock everyone out for a while. Leave it off when homeport is reachable directly (the header is forgeable). |
| `DOCKER_HOST` | _(unix socket)_ | `tcp://docker-socket-proxy:2375` (recommended), `ssh://user@host` for a remote host, `unix:///path/to.sock` for another socket, or empty for `DOCKER_SOCKET`. |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Used only when `DOCKER_HOST` is empty. |
| `DOCKER_SSH_KEY` | _(agent)_ | Private-key path for `ssh://` (mount it read-only); falls back to the SSH agent. |
| `DOCKER_SSH_FINGERPRINT` | _(none)_ | Pin the remote host key for `ssh://`, e.g. `SHA256:…`. When set, a mismatching host key is rejected. |
| `HOMEPORT_HOSTS` | _(single host)_ | JSON array to watch several Docker hosts at once (see below). Locks the in-app Hosts list. |
| `HOMEPORT_REMOTE_ICONS` | `true` | `false` skips the dashboard-icons CDN — offline monograms / your own `hub.icon` URLs only. |
| `NPM_CONF_DIR` | _(none)_ | Path (in-container) to Nginx Proxy Manager proxy-host confs. Omit to disable domain mapping. |
| `NGINX_CONF_DIR` | _(none)_ | Path to a plain-Nginx confs dir (or single file) to map domains from `server_name`/`proxy_pass`. |
| `TRAEFIK_FILE` | _(none)_ | Path to a Traefik dynamic-config file or dir (YAML/TOML) for the file provider. |
| `HOMEPORT_DEMO` | `false` | `true` serves a synthetic fleet (no Docker needed) — handy for a first look. |
| `HOMEPORT_ALLOW_CONTROL` | `false` | `true` enables start/stop buttons. Requires the socket proxy to allow writes (`POST=1`). |
| `HOMEPORT_DATA_DIR` | `/data` | Where the **settings page** persists config. Mount a volume here to keep it. |
| `HOMEPORT_LOG_LEVEL` | `info` | Server log verbosity in `docker logs`: `debug` \| `info` \| `warn` \| `error` \| `silent`. |
| `HOMEPORT_PING` | `true` | HTTP-ping mapped domains for an up/down dot. |
| `HOMEPORT_SYSTEMD` | `false` | Show host systemd services. Needs `systemctl` access (host install, or mount `/run/systemd` + the dbus socket). |
| `HOMEPORT_SYSTEMD_UNITS` | _(active+failed)_ | Comma list of units to show, e.g. `nginx,postgresql`. |
| `HOMEPORT_COLLECTOR_INTERVAL` | `30` | Seconds between background fleet snapshots (feeds history + alerts). Min 10. |
| `HOMEPORT_HISTORY` | `true` | Persist CPU/RAM history so graphs survive refresh/restart (stored under the data dir). |
| `HOMEPORT_ALERTS` | `false` | Enable per-service down/unhealthy/recovered notifications (configure channels in settings). |
| `HOMEPORT_TRAEFIK_API_URL` | _(none)_ | Read domains from Traefik's API (`http://traefik:8080`, keep it internal). `_USER` / `_PASSWORD` for basic auth. See [domain sources](docs/domain-sources.md). |
| `HOMEPORT_CLOUDFLARED_CONFIG` | _(none)_ | Path to cloudflared's `config.yml`: adds the domains of a Cloudflare Tunnel. See [domain sources](docs/domain-sources.md#cloudflare-tunnel). |
| `HOMEPORT_CLOUDFLARE_ACCOUNT_ID` | _(none)_ | The same for a tunnel set up in the Cloudflare dashboard. With `HOMEPORT_CLOUDFLARE_TUNNEL_ID` and `HOMEPORT_CLOUDFLARE_API_TOKEN` (read-only is enough). |
| `HOMEPORT_ALLOW_GIT_WEBHOOKS` | `false` | `true` lets git stacks deploy on push through a per-stack, secret-checked webhook. Needs stacks on. See [deploy on push](docs/git-webhooks.md). |
| `HOMEPORT_STATUS_PAGE` | `false` | `true` publishes the status page at `/status` (what it shows is picked in the settings page). See [status page](docs/status-page.md). |
| `HOMEPORT_PUBLIC_URL` | _(none)_ | The address you open homeport at, e.g. `https://hub.example.com`. Single sign-on builds its redirect URI from it. |
| `HOMEPORT_OIDC` | `false` | `true` offers single sign-on. With `HOMEPORT_OIDC_ISSUER`, `_CLIENT_ID` and `_CLIENT_SECRET`; groups are set in the settings page. See [single sign-on](docs/oidc.md). |

> **Settings page** (the ⚙ in the header): change reverse-proxy provider, Docker connection
> (local / remote-over-SSH), add/remove **extra hosts**, toggle remote logos, and the controls
> toggle — all in-app. Any value also set via an env var is locked (env wins) — so headless
> deployments stay authoritative.

### Per-service overrides (optional Docker labels)

Zero-config by default; add labels to any container to customize its card:

| Label | Effect |
|---|---|
| `hub.name` | Display name |
| `hub.group` | File it under a custom dashboard group instead of its stack (containers outside any stack otherwise go under "Standalone containers") |
| `hub.icon` | An emoji/character shown before the name |
| `hub.hide` | `true` to hide it from the dashboard |
| `hub.noalert` | `true` to exclude it from alerting |
| `hub.autoupdate` | `true` opts the container into scheduled automatic updates; `false` always opts out |

## Reverse-proxy support

homeport reads your reverse proxy to map domains automatically:

| Provider | How | Config |
|---|---|---|
| **Nginx Proxy Manager** | Parses its generated nginx confs (read-only) | `NPM_CONF_DIR=/…/nginx/proxy_host` |
| **Nginx (plain)** | Parses `server_name` + `proxy_pass` from hand-written/SWAG configs (resolves `upstream` blocks) | `NGINX_CONF_DIR=/…/sites-enabled` (dir or single file) |
| **Traefik** | Reads `traefik.*` Docker labels (zero extra config) | nothing — works from the containers it already sees |
| **Traefik (file)** | Parses Traefik's dynamic-config file provider (YAML/TOML) | `TRAEFIK_FILE=/…/dynamic.yml` (file or dir) |
| **Caddy** | Parses your Caddyfile | `CADDYFILE_PATH=/…/Caddyfile` |
| **Traefik (API)** | Reads every router Traefik runs, from all its providers at once | `HOMEPORT_TRAEFIK_API_URL=http://traefik:8080` |
| **caddy-docker-proxy** | Reads `caddy` labels | nothing: automatic when its container runs |
| **Pangolin** | Reads `pangolin.public-resources.*` blueprint labels | nothing: automatic when a Newt or Pangolin site container runs |
| **Cloudflare Tunnel** | Reads cloudflared's config file, or the tunnel through Cloudflare's API; adds to the ones above | `HOMEPORT_CLOUDFLARED_CONFIG=/…/config.yml`, or an account ID, tunnel ID and API token |

It **auto-detects** (NPM → Caddy → Nginx → Traefik-file → Traefik labels), or force one with
`DOMAIN_PROVIDER=npm|nginx|traefik|traefik-file|caddy`.
The layer is a small `DomainProvider` interface — more proxies are easy to add. PRs welcome.

## Watch a remote host (over SSH)

Run homeport anywhere and point it at a remote Docker host over SSH — no need to expose
the socket over TCP. Skip the socket-proxy and set:

```yaml
environment:
  DOCKER_HOST: ssh://user@your-server
  DOCKER_SSH_KEY: /ssh/id_ed25519   # in-container path
volumes:
  - /path/to/key:/ssh/id_ed25519:ro
```

The remote user must be able to reach its own `/var/run/docker.sock` (i.e. in the `docker`
group).

**Host-key verification.** Pin the remote host key with `DOCKER_SSH_FINGERPRINT=SHA256:…`
(grab it with `ssh-keyscan your-server | ssh-keygen -lf -`). When set, homeport rejects a
mismatching key instead of trusting on first use. Each entry in the multi-host list below
has its own optional fingerprint field too.

## Watch multiple hosts

Add hosts right from the **settings page** (Hosts → *+ Add host*), or set `HOMEPORT_HOSTS`
to a JSON array for headless deploys. Either way homeport aggregates them all — with a host
filter, host-tagged services, and per-host error isolation (a down host doesn't break the
rest). Each host can use any connection (local socket, tcp, or `ssh://`), its own reverse
proxy, and its own host-key fingerprint:

```jsonc
HOMEPORT_HOSTS='[
  { "name": "this-box" },
  { "name": "vps", "dockerHost": "ssh://user@vps", "dockerSshKey": "/ssh/id_ed25519",
    "sshFingerprint": "SHA256:…", "npmConfDir": "/npm" }
]'
```

Setting `HOMEPORT_HOSTS` locks the in-app Hosts list (env stays authoritative). With
neither set, homeport just watches the single host from the normal config.

## Run it on Podman

homeport uses Podman's Docker-compatible API. Start it with `systemctl --user enable --now podman.socket`
(or `sudo systemctl enable --now podman.socket` for rootful Podman), then give homeport that socket:
mount it as `/var/run/docker.sock`, or set `DOCKER_HOST=unix:///run/user/1000/podman/podman.sock`.
Stacks use the `docker compose` that comes with homeport's image.

Everything works as on Docker, with these differences:

- **Update checks** come from homeport itself, because Podman can't ask the registry for them. homeport
  needs to reach the registries, and uses the logins from Settings. It doesn't know Podman's mirrors,
  and a registry that Podman reaches as `localhost` is a different machine to homeport when homeport
  runs in a container.
- **Health** comes from Podman's own API (`/libpod/…`). A socket proxy that only lets Docker's paths
  through hides it: then there are no health badges or unhealthy alerts, and an update may check the
  new version with the old version's health check.
- **Build cache cleanup** does nothing: Podman keeps no build cache of its own.
- Images show their full names (`docker.io/library/nginx:latest`).

Tested with homeport on the host and a rootless Podman 5.8.7 on cgroup v2. Not tested yet: homeport in a
Podman container, rootful Podman, other versions, `podman-compose`, socket proxies and Update homeport.

## Manage domains (proxy admin)

Beyond *reading* your proxy to map domains, homeport can *write* to it — create/edit/remove
routes from the UI. Enable `HOMEPORT_ALLOW_PROXY_ADMIN=true` and configure the matching
provider (per host on the settings page, or via env):

| Proxy | How | Config |
|---|---|---|
| **Nginx Proxy Manager** | REST API (full CRUD on proxy hosts; reuses an existing matching cert for SSL) | `HOMEPORT_NPM_API_URL` + `_IDENTITY` + `_SECRET` |
| **Caddy** | Admin API; homeport-created routes carry `@id: homeport-…` and only those are editable | `HOMEPORT_CADDY_ADMIN_URL` (keep it on a private network — never publish it) |
| **Traefik (file)** | Writes a `homeport.yml` in your dynamic-config dir (or only `homeport-*` keys in a single file), atomically with backups | reuses `TRAEFIK_FILE` — **mount it read-write** |

There's an **"Add domain"** action on each service page (prefilled with the container + its
first port) and a `/domains` page to manage everything. Routes homeport didn't create are
shown read-only. Credentials live in `settings.json` on the data volume — set its file
permissions accordingly.

**Nginx Proxy Manager: give homeport its own NPM user.** NPM's API can't sign in to an account
with two-factor authentication, and a dedicated user limits what a leaked homeport login could
do. NPM never emails its users, so any unique address works as the login name (for example
`homeport@your.domain`). Set its permissions in NPM under Users, the user's ⋮ menu,
**Permissions** (the "Edit" form doesn't store them): Item visibility **All items**, Proxy
Hosts **Manage**, Certificates **View** (Access Lists stays at View, NPM requires it), the rest
Hidden. homeport reads what its user may do and says so on the Domains page and in the
connection test: an NPM user that only sees its own items, or can't change proxy hosts, is
called out instead of showing an empty or read-only list without explanation.

## Compose stacks

Enable `HOMEPORT_ALLOW_STACKS=true`, grant the proxy permissions from the security table,
and mount your compose directory (e.g. `/opt/stacks:/stacks`). Every subdirectory with a
`compose.yaml` (or `docker-compose.yml`) is a stack — the directory name is the compose
project name:

- **Edit in the browser** (YAML editor with highlighting); saves are validated with
  `docker compose config` first, and the previous version is kept as a `.bak`.
- **Deploy / restart / pull-and-recreate / down** per stack, with the compose output
  streamed live to the page.
- The dashboard's image-update detection pairs naturally with `pull` here.

![compose stack editor](docs/stacks.png)

**Stacks another tool owns.** If a compose file is written by something else (an Ansible
playbook, a CI deploy), homeport's own edits to it would be overwritten by that tool's next
run. Say so in the file; compose ignores `x-` keys:

```yaml
x-homeport:
  managed-by: my ansible playbook
  url: https://github.com/me/infra   # optional: makes "managed by" a link
```

homeport then never writes that file itself (version switches, network and restart/limit
saves point you to the owner instead), shows a "managed by" badge, and asks before you save a
hand edit. The key may also sit in an override file compose loads next to the main one
(`docker-compose.override.yml`, `compose.override.yaml`), for main files that another
updater rewrites. Git-backed stacks get the same protection for every file git tracks.

Limitations (documented, by design): stacks operate on the host `DOCKER_HOST` points at —
local socket or `tcp://`; `ssh://` hosts aren't supported for stacks (run homeport on that
host instead).

**More in the docs** ([docs/operations.md](docs/operations.md)): the file browser · adopting
projects started outside homeport · the **networks** and **storage** managers · complete
deletes · **"Pool overlaps"** troubleshooting.

## History & alerts

A small **background collector** snapshots the fleet every `HOMEPORT_COLLECTOR_INTERVAL`
seconds (default 30) — so history accrues and alerts fire even when nobody's looking at
the page.

- **History** is kept as small per-series JSON files under `${HOMEPORT_DATA_DIR}/stats/`:
  1-minute points for 24 hours, 15-minute averages for 7 days and hourly averages for 30 days,
  keyed by container name so a recreate or update keeps its history. Graphs read it back from 1
  hour to 30 days, and each container page shows its uptime (24 h, 7 d, 30 d) with a bar per day.
  `GET /api/metrics` serves the same in Prometheus format (any read-only API token works). Turn
  off with `HOMEPORT_HISTORY=false`. [Details](docs/history-and-metrics.md).
- **Alerts** detect down / unhealthy / recovered transitions, debounced over N samples to
  avoid flapping, with a re-notify cooldown. Configure on the settings page: pick which
  transitions to notify on and add **webhook channels** — Discord, Slack, ntfy, **Apprise**
  (point it at an [Apprise API](https://github.com/caronc/apprise-api) server to reach Gotify /
  Pushover / Telegram / Matrix / 100+ more), or a custom JSON body with
  `{{name}} {{kind}} {{host}} {{from}} {{to}} {{why}} {{log}}` placeholders. A **Send test**
  button verifies each channel. Alert state + a recent-events log persist under
  `${HOMEPORT_DATA_DIR}/alerts/` so a homeport restart doesn't re-page every down service.
  Exclude a container with the `hub.noalert=true` label. Enable with `HOMEPORT_ALERTS=true`
  (or the settings toggle). An **email (SMTP) channel** can be configured alongside webhooks
  (implicit TLS or STARTTLS, optional auth — settings-only, no env needed), and an optional
  toggle also notifies when the daily update check finds a **newer image** (once per digest).
- **Alerts say why**: the exit code, "out of memory", or how often the health check failed in
  a row. Optionally (off by default) they include the last 10 log lines and the failing health
  check's output. Those leave for your alert channels, so known secrets are masked and the
  text can't ping anyone, but logs can still hold personal data.
- **Disk alerts** (on by default when alerts are on): a message when the machine homeport runs
  on has a disk 90% full (adjustable), and when there is space again. It watches the main disk,
  and the one with homeport's data if that is another; other hosts' disks can't be read through
  Docker. The Storage page shows how full they are.
- **Domain alerts** (on by default when alerts are on): a running container's domain that
  answers 5xx or nothing for the debounce count notifies, with "answers again" when it
  recovers. Checked the same way as the status dots, through the reverse proxy when the
  server can't reach its own public address from inside Docker.
- **Certificate alerts**: the TLS certificate behind each HTTPS domain is checked daily. You hear
  once when it nears expiry (scaled to its lifetime, so a 90-day Let's Encrypt certificate warns
  at 14 days), once more when it is critical, when it is renewed, and when it stops being trusted.
- **Quiet time**: snooze one app from its page (for an hour, until tomorrow, or until it
  recovers), pause every alert for a while, or set weekly maintenance windows under Settings,
  Monitoring. Checks keep running; only notifications wait, and anything still down afterwards
  alerts once.

> Single container, single process: one collector runs per deployment. All of this degrades
> gracefully to in-memory if `HOMEPORT_DATA_DIR` isn't writable.

## Updates & auto-update

![updates view](docs/updates.png)

With **update checks** enabled, homeport asks each image's registry for its current digest
(through the Docker daemon) about once a day and badges anything outdated. Public images need
no credentials; for **private** ones (e.g. your own `ghcr.io` packages) add a login under
**Settings → Updates → Registry credentials** (or `HOMEPORT_REGISTRY_AUTH`): a GHCR token with
`read:packages` is enough to check, `write:packages` to also apply. Without a matching login,
private images report a `401` and are skipped. The **Updates** page (sidebar, with a pending
count) groups them by compose project:

- **Managed stacks** (in homeport's stacks dir) update with **Pull & up** — the compose way.
- **Unmanaged projects & standalone containers** update via pull + recreate-in-place
  (watchtower-style, config preserved, with rollback). The page follows the container to
  its new id afterwards. Volumes go along, also those without a name. Settings that only came
  from the old image (its `ENV`, `CMD`, labels) don't, so the new image's own defaults apply.
  Containers started with `--rm` or `--volumes-from`, ones that use another container's
  network or share theirs, and the socket proxy homeport uses can't be replaced safely:
  homeport refuses before it changes anything. A stopped container is replaced but not started.
- **After an update homeport checks that the app works**: its health check passes or, without
  one, it stays up for 30 seconds. If it stops (with any exit code), keeps restarting or turns
  unhealthy, the previous version is put back, and the failed version's last log lines are
  shown (unless logs are switched off). In a stack, every service the update changed goes back,
  so they keep matching versions. An app that is only slow to start is left running: it may be
  migrating its database. A rollback **can't undo changes the new version already made to its
  data**, so keep backups. Not covered: updates from git, a version switch in a stack, and
  containers that weren't working before.
  - Until the check is done, the old container can't be started or changed from homeport: two
    copies writing to the same data can corrupt it. Don't start it with another tool either.
  - After a rollback the image name means the old version again, unless another container
    already runs the new one: going back would downgrade that one the next time it is
    recreated. homeport then warns you to pin the old version before the next Up. If a stack's
    running containers had different versions of one image, it rolls nothing back and says so.
  - If you stop the new container during the check, it stays stopped, as long as Docker would
    normally have restarted it. Otherwise (no restart policy, or `on-failure` after exit code
    0) that looks like a failure, and homeport rolls back.
  - In a stack update, `docker compose up` gets 20 minutes. After that homeport stops it and
    says what hasn't started, but rolls nothing back: a service may still be moving its data.
  - If homeport restarts during a check, the old container can stay behind, stopped, with a name
    that ends in `-old-` and a number. Don't start it. If the new one works, remove the old one.
    Until then, Up, Restart and Pull & up of its stack stop and name it.
- **What kind of update it is**, in plain words: a pinned release like `1.32.0` that was
  rebuilt (usually base-image security fixes, low risk), a newer release on a line tag like
  `5-alpine`, or `latest`, which can be anything including a new major version.
- **Newer versions** of pinned images (`10.9.6` while `10.10.3` is out) are listed in their own
  section, labelled patch, minor or major, safest first. The digest check can't see these, so
  homeport reads the registry's tag list (anonymously, or with the stored login) from the
  homeport container itself. **Switching** is one click: a managed stack's service gets the new
  tag written into its compose file and is brought up; a standalone container is pulled and
  recreated with rollback. A major version asks you to read the changelog and back up first.
  A git-backed stack is changed in its repository instead: homeport never edits files that
  the next update from git would reset.
- **Tag + digest pins** (`image: postgres:16.15-alpine@sha256:…`, as a playbook writes them) get
  the same newer-version check, and a **rebuilt** note when the tag now points at a newer build
  than the pin (same version, usually security fixes; a digest pin never picks that up). Each
  offer has a **Copy pin** button with the exact `image:tag@sha256:…` to paste where the
  version is set; switching from homeport keeps the pin form. A pinned homeport shows its own
  newer version in the sidebar.
- A pull that dies with "lease does not exist" was interrupted by a `docker image prune`
  running at the same time (another tool, a deploy script); homeport now says so.
- **Scheduled automatic updates** (opt-in, off by default): pick a daily hour and opt
  targets in with the "auto" toggles on the Updates page, the target list in settings, or
  a `hub.autoupdate=true` label. Managed stacks pull & up, the rest recreate; homeport
  itself is always skipped (it has its own **self-update**: the sidebar button, or Settings → Backup & about).
  So are stopped containers, and stacks with nothing running. Every applied or failed update is
  reported through your alert channels.
  - **New images wait 3 days first** (0 to 30, adjustable), so a bad or hacked release can be
    noticed and withdrawn. The wait counts from when homeport first sees an image; one that
    keeps changing is installed after four times as long. Right before installing, homeport
    checks that the image is still the one that waited. A stack waits for all its new images,
    and while one of its images can't be checked. Updates you start yourself never wait.
  - **A rolled-back image is skipped** until a newer one is out, also when you started the
    update yourself and the last check had found that image. The Updates page says so, and
    shows until when an image waits.
  The hour is the container's local time — set `TZ` on the homeport container if that
  should mean *your* local time.

- **Disk cleanup** (off by default, Settings → Updates): once a day, remove images without a
  name and/or build cache that nothing has used for 7 days, so you have a week to go back to a
  previous version. It never removes volumes, containers or images that have a name, and never
  runs during an update. Needs stacks on.

## Security

- homeport never touches the raw Docker socket — it talks to a **read-only
  `docker-socket-proxy`** that only exposes container listing, info, events, and ping.
- **Tiered capabilities:** everything that writes is its own opt-in. Each tier lists the
  socket-proxy permissions it needs — grant only what you use:

  | Capability | Flag | Default | socket-proxy needs |
  |---|---|---|---|
  | Status dashboard | — | on | `CONTAINERS=1 INFO=1 EVENTS=1 PING=1` |
  | Logs viewer | `HOMEPORT_LOGS` | on | nothing extra (read tier) |
  | Start/stop/restart + recreate/delete | `HOMEPORT_ALLOW_CONTROL` | off | `POST=1` |
  | Update checks | `HOMEPORT_UPDATE_CHECK` | off | `DISTRIBUTION=1` |
  | Apply updates + env editing | `HOMEPORT_ALLOW_UPDATES` | off | `IMAGES=1 POST=1` |
  | Private registry logins | `HOMEPORT_REGISTRY_AUTH` | none | — (used for check + pull) |
  | Compose stacks | `HOMEPORT_ALLOW_STACKS` | off | `POST=1 IMAGES=1 NETWORKS=1 VOLUMES=1` |
  | Web terminal | `HOMEPORT_ALLOW_TERMINAL` | off | `EXEC=1 POST=1` |
  | Edit files in containers/volumes | `HOMEPORT_ALLOW_CONTAINER_FILES` | off | `CONTAINERS=1` + `PUT` on `/containers/*/archive` |
  | Proxy management | `HOMEPORT_ALLOW_PROXY_ADMIN` | off | none (talks to your proxy, not Docker) |
  | Deploy git stacks on push | `HOMEPORT_ALLOW_GIT_WEBHOOKS` | off | same as compose stacks |
- **Settings → Capabilities → “Probe proxy permissions”** checks what the socket proxy
  actually allows, per capability — so a toggle that would 403 at the proxy shows red
  before you ever click its button.
- **First-run setup can't be claimed by a stranger.** Until a password exists, the setup
  screen needs a one-time code that homeport prints only to its own log, so creating the
  admin account takes the same Docker access homeport itself has. The code lives in memory
  (a restart makes a new one), wrong codes are rate-limited and logged, and running without
  a login is only possible with `HOMEPORT_ALLOW_OPEN=true` in the environment, never from
  the browser.
- Failed logins are **rate-limited** per client (escalating lockouts + a flat delay).
- The reverse-proxy config is mounted **read-only**.
- The whole UI/API is behind a login (it reveals your infra) — set a real password and put
  it behind HTTPS via your reverse proxy.

### Two-factor auth (TOTP)

Turn on **Settings → Security & users → Two-factor auth** to require a 6-digit code from an authenticator app
(Google Authenticator, Aegis, 1Password, …) in addition to your password at login. Enrollment
shows a QR code plus the raw key, and confirms with a live code before it's turned on. A set of
one-time recovery codes is generated at enroll (and on regenerate) in case you lose the device;
each works once. Disabling 2FA or regenerating codes both require re-entering your password.

### Single sign-on (OpenID Connect)

Sign in through Authentik, Authelia, Keycloak, Pocket ID, Zitadel or any OpenID Connect provider
(Settings, Security & users, Single sign-on). Access follows the provider's groups: members of an admin
group get full control, members of a viewer group get a read-only account created on their first
sign-in, and everyone else is turned away even though the provider let them in. The admin
password keeps working, and `/login?local=1` always shows it, so a broken provider can't lock you
out. [Setup and provider notes](docs/oidc.md).

### Forward-auth (SSO via your proxy)

Already run [Authelia](https://www.authelia.com/), [Authentik](https://goauthentik.io/),
[Pocket-ID](https://github.com/pocket-id/pocket-id), or oauth2-proxy? Let it handle login and
have homeport trust the authenticated username it forwards:

```bash
HOMEPORT_TRUSTED_HEADER=Remote-User   # the header your forward-auth proxy sets
```

Any request carrying a non-empty value for that header is treated as authenticated (homeport is
single-user, so the value is informational — shown as "signed in via proxy"). The local password
login still works for requests without the header.

> ⚠️ **Only enable this if homeport is reachable *exclusively* through that proxy.** A directly
> reachable instance lets anyone forge the header and walk straight in. Configure your proxy to
> **strip the header from inbound requests** before it injects its own.

### Viewer accounts (read-only role)

Share the dashboard with a partner or housemate without handing over management: create a viewer
account in **Settings → Security & users → User accounts** (username + password). Viewers see the
fleet (status, logs, graphs, domains, updates, stacks and their mounts) but every write is blocked,
enforced server-side regardless of what the UI shows: no start/stop/restart, no compose editing, no
terminal, no proxy admin. Anything that can hold a secret stays admin-only: settings, container
environments and files, compose files and the files in a stack's folder (its `.env`), backups, API
tokens and 2FA. **Sign out** on an account ends its sessions on every device at once, and deleting
it does the same. People who sign in through [single sign-on](docs/oidc.md) are listed here too,
as read-only or admin as their groups say, and can be signed out one by one.

### Scoped API tokens

For automation (scripts, a bot, a status page), mint an API token in **Settings → Security & users → API tokens**
instead of handing out the admin password:

```bash
curl -H "Authorization: Bearer hp_xxx" https://homeport.example.com/api/services
```

- **Read-only** tokens can only make `GET` requests, and only for what a viewer may see: never
  settings, container environments or files, stack files, or backups.
- **Full** tokens can do anything the admin can, except export or restore backups (the export holds
  the secret that signs logins) and manage tokens, users or 2FA.
- A read-only token also works for the built-in [MCP server](docs/mcp.md) at `/api/mcp`, the one
  `POST` it may make; every tool there only reads.
- Tokens are stored **hashed** (shown once at creation) and can be revoked any time. No token can
  mint or revoke tokens — that always needs a real login.

## App catalog

Browse and one-click install apps from **/catalog** (linked in the dashboard header).
Ships with a small curated set (Uptime Kuma, Vaultwarden, Jellyfin, Grafana, …) plus the
official [Portainer community templates](https://github.com/portainer/templates) as a default
remote source, and you can add, replace or remove sources in **Settings → Capabilities → App catalog**:

- **homeport native** — `{ "apps": [{ name, description, icon, compose, inputs }] }`, where
  `compose` is a compose file with `{{VAR}}` placeholders and `inputs` describes the install form.
- **Portainer app templates** (`templates.json`, v2/v3) — container-type templates from the huge
  community ecosystem are converted to compose stacks automatically (git-stack/swarm templates
  are skipped and counted, since they'd need a repository clone).

An installed app is just a normal compose stack: it appears on the dashboard, and is editable on
`/stacks/<name>` afterwards. Installing therefore requires the **Compose stacks** capability
(browsing the catalog doesn't). Env: `HOMEPORT_CATALOG_URLS=url1,url2` (locks the settings field).

### Docker Hub & GitHub tabs — auto-dockerize anything

The catalog's **Docker Hub** and **GitHub** tabs go beyond the curated templates. Each opens on a
recommended list (Hub: most-pulled official images; GitHub: most-starred self-hosted projects) and
searches as you type:

- **Docker Hub** — picking any image opens a guided install page that reads the image's own
  configuration straight from the registry: the ports it `EXPOSE`s and the paths it declares as
  volumes. homeport turns those into a compose stack (data paths become named volumes, so recreates
  and updates keep the data), you confirm/adjust ports and volumes, and install.
- **GitHub** — a repo deploys as a git-backed stack. If it has a compose file at its root that's
  used directly; if it ships only a **Dockerfile**, homeport generates a build-in-place
  `compose.yaml` (ports from `EXPOSE`) — the generated file is untracked, so one-click git updates
  leave it alone. Building through a docker-socket-proxy needs `BUILD=1` on the proxy.

## Git-backed stacks

On **/stacks → New stack → From git repository**, point homeport at any http(s) git remote with a
compose file at its root. The clone becomes a normal stack (editable, start/stoppable) that knows
where it came from: the stack page shows the source repo, branch and commit, checks the remote for
new commits, and offers **Update** — `git fetch` + hard reset to the branch head, then
`docker compose up -d --build`, so source-built projects rebuild too. Local edits to a git stack
are overwritten by Update (the repo is the source of truth — the UI warns).

Private repositories take an access token per stack (a GitHub fine-grained PAT or deploy token
with read-only contents access). Tokens are stored server-side under the data dir with `0600`
permissions, sent to git as a per-invocation header (never written into `.git/config`), scrubbed
from all streamed output, and never returned to the browser.

**Deploy on push** (opt-in, `HOMEPORT_ALLOW_GIT_WEBHOOKS`): the stack page gives each git stack
its own webhook URL and secret for GitHub, Gitea, Forgejo, GitLab or Bitbucket, checks the
signature in constant time, ignores pushes to other branches, and folds a burst of pushes into one
update. Or let homeport **auto-sync**: it asks the remote every few minutes and updates only when
the branch moved. [Details](docs/git-webhooks.md).

## Backup & restore

**Settings → Backup & about** downloads homeport's configuration as one JSON file: settings,
hosts, alert channels, proxy credentials, the admin password hash, stack git tokens,
deploy-on-push webhooks, viewer and SSO accounts, API tokens (as hashes, so your scripts keep
working) and accepted exposure findings. It restores on any homeport: each part in the file
replaces what is there, and every part is checked on the way in. The file contains
secrets: store it like a password. Compose files in the stacks dir aren't included — keep
those in git (or use git-backed stacks and they already are).

## Roadmap

- More reverse-proxy providers (the `DomainProvider` interface keeps these small — PRs welcome)
- Have an idea? [Open an issue](../../issues) — small, focused features fit this project best.

## Support

homeport is free and GPL-3.0, built and maintained by one person over many evenings. If it
saves you time, you can [buy me a coffee ☕](https://ko-fi.com/junipergray) — and a ⭐ on the
repo already helps others find it. Thank you!

## License

GPL-3.0 © Juniper Gray (Justin Alink)
