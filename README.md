# TradeNest FX sync server

A separate server that lets members connect MT5 with just their login, investor password and server name. Their trades then sync even when their own computer is off.

## How it works

- Each connected account gets its own copy of MetaTrader 5, run through Wine on a virtual screen.
- Each copy signs in with the member's investor password and runs the TradeNest connector (`connector/`).
- The connector posts deals to `server.mjs` in the same container, which saves them per account.
- The TradeNest backend (`BROKER_BRIDGE=terminals`) collects the deals over HTTPS every few minutes.
- Investor passwords are stored only encrypted (AES-256-GCM). They're needed so a copy can sign in again after a restart.
- A copy that crashes is restarted. A copy whose login is refused isn't, so the broker doesn't lock the account.
- MT5 only. MT4 members use the connector.

## Layout

| Path | What it is |
|---|---|
| `server.mjs` | The sync server: the API for the backend, and the intake for connectors |
| `Dockerfile`, `docker/` | The image: Node, Wine, and MetaTrader 5 installed at build time |
| `deploy/` | What runs on the server: Docker Compose, Caddy for HTTPS, and the bootstrap script |
| `.github/workflows/deploy.yml` | The pipeline |

## The pipeline

- **A pull request** builds the image to check it, and doesn't deploy.
- **A merge to `main`** builds the image, publishes it to GitHub's private registry (`ghcr.io`), and deploys it to the server:
  1. It copies `deploy/` to `/opt/tradenest-sync`.
  2. It runs `bootstrap.sh`, which installs Docker, swap and the firewall, and creates the secrets the first time.
  3. It pulls the image, restarts the containers, and waits for `/health` to answer over HTTPS.
- Member accounts live in a Docker volume, so a deploy doesn't lose them.

## Setting up once

1. Create a DigitalOcean server running Ubuntu 24.04, in London, with at least 2 GB of memory. Add the deploy key's public half as its SSH key.
2. In this repo's settings:
   - Secret `DO_SSH_KEY`: the deploy key's private half.
   - Variable `DO_HOST`: the server's IP address.
3. Run the workflow, or merge to `main`.
4. On the server, `/etc/tradenest-sync.env` holds `SYNC_SECRET` and `SYNC_HOST`. In the backend's `.env`, set:
   - `BROKER_BRIDGE=terminals`
   - `TERMINALS_URL=https://<SYNC_HOST>`
   - `TERMINALS_SECRET=<SYNC_SECRET>`

## Checking on it

- `cd /opt/tradenest-sync && IMAGE=x docker compose logs -f sync` shows the log.
- `/health` returns the number of accounts and the free memory.
- Each account's files are in the `accounts` volume under `accounts/<id>/`. Its MetaTrader log is in `mt5/logs/`.

## Still to confirm on a real server

- How much memory each copy uses, which decides how many accounts one server holds.
- That MetaTrader reads the WebRequest permission and the connector's start-up settings from `start.ini`.
- MetaQuotes' licence terms. See `MT-SYNC-RESEARCH.md` in the TradeNest FX folder.
