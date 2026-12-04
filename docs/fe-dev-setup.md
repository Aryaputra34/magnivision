# Frontend development setup

Run the whole backend on your machine with fake cameras, users and history: no GPU, no camera, no Python.
Then work on the dashboard with `npm run dev` and hot reload.

## What you need

- Docker Desktop (or Docker Engine with the compose plugin)
- Node.js 22
- Git

## Steps

1. Clone both repos **side by side**:

   ```bash
   git clone https://github.com/Aryaputra34/magnivision.git
   git clone <the frontend repo> magnivision-fe
   ```

2. Copy the demo environment file:

   ```bash
   cd magnivision/deploy
   cp .env.demo.example .env
   ```

   Every secret in it is fixed and public. It is for your machine only, never for a real site. Caddy is
   published on `127.0.0.1` (`MV_BIND_ADDR`), so other machines on your network cannot log in with the demo
   passwords; set it to `0.0.0.0` only to show the demo to a colleague.

3. Start the backend:

   ```bash
   docker compose up -d --build
   ```

   The first start builds the API image (a few minutes). `COMPOSE_PROFILES=demo` in the file also starts
   `demo-seed` (creates the cameras and users) and `demo-feed` (14 days of history, then live events). About a
   minute after the start the history is loaded.

4. Start the dashboard, in the frontend repo:

   ```bash
   cd ../../magnivision-fe
   npm install
   npm run dev
   ```

5. Open **http://localhost:8080**. Never open `:3000`: the login cookie and the WebSocket only work through
   Caddy, which serves the dashboard and the API on this one address.

## Demo logins

| Username | Role | Password |
|---|---|---|
| `demo-superadmin` | SUPERADMIN | `demo-only-password-123` |
| `demo-manager` | MANAGER | the same |
| `demo-user` | USER | the same |

There are five demo cameras, one per use case: `demo_vehicle_gate`, `demo_horse_riding`, `demo_cashier_presence`,
`demo_restaurant_counter` and `demo_restaurant_table`. Their stills are synthetic scenes marked DEMO. Clips are not
available (`RECORDING_NOT_AVAILABLE`): there is no MediaMTX in the demo stack, so `camera.liveUrls` is `null`.
Roughly every 10 minutes one camera goes silent for 2 minutes, so the offline states get exercised.

## Live video & MediaMTX in development

The demo stack runs without MediaMTX: `camera.liveUrls` is `null`, and clips answer `RECORDING_NOT_AVAILABLE`.
The frontend shows the synthetic stills from `/cameras/:id/frame` and exercises the status lifecycles.

To develop or test live WebRTC video with the dashboard:
1. Start MediaMTX natively from the `magnivision` root:
   ```powershell
   $env:MTX_AUTHINTERNALUSERS_0_PASS = "0b9751a1f5b01012172a17bf7c9564d1881bb12d27639ecc"
   $env:MTX_APIADDRESS = ":9890"; $env:MTX_PLAYBACKADDRESS = ":9891"
   .\mediamtx.exe deploy\mediamtx.yml
   ```
2. Set the MediaMTX variables in `deploy/.env`:
   ```
   MV_MEDIAMTX_API_URL=http://host.docker.internal:9890
   MV_MEDIAMTX_PLAYBACK_URL=http://host.docker.internal:9891
   MEDIAMTX_PASSWORD=0b9751a1f5b01012172a17bf7c9564d1881bb12d27639ecc
   ```
3. Restart the API (`docker compose up -d api`). Camera views now populate `liveUrls: {main, sub}`, and WHEP
   WebRTC video is accessible at `/media/webrtc/<path>/whep` with a valid session cookie.

## PDF reports and Gotenberg in the demo

`docker compose up -d --build` also starts `gotenberg`, the container that prints the PDF reports (Exports page).
Its image, `gotenberg/gotenberg:8.38.1`, is about 1.7 GB, so the first start downloads it. Nothing is set in `.env`:
the API finds it at `http://gotenberg:3000`. A PDF of the demo's history is made in a few seconds. If you set
`MV_GOTENBERG_URL=` (empty) in `deploy/.env`, creating a PDF answers 503 `UNAVAILABLE` and the page should say the
PDF service is off.

The demo has no MediaMTX, so a warning event's kept clip becomes `NO_RECORDING` (it still keeps its snapshot). The
time zone and retention days are in the Site settings page (`GET/PATCH /api/v1/site-settings`).

## Useful addresses

| Address | What |
|---|---|
| http://localhost:8080 | The dashboard and the API |
| http://localhost:8080/api/docs | Swagger UI (`MV_SWAGGER=public` in the demo file) |
| http://localhost:8080/api/docs-json | The OpenAPI document |
| `docker compose logs -f demo-feed` | What the demo feed is doing |

## Start over

`docker compose down -v` deletes **everything**: the database, Redis and Caddy's data (the demo snapshot files
stay in `deploy/data/snapshots`). The next `docker compose up -d --build` seeds and backfills again.
`docker compose down` (without `-v`) keeps the data.

## Troubleshooting

- **A port is in use.** Set it in `deploy/.env`: `MV_HTTP_PORT` (Caddy, 8080), `MV_API_PORT` (the API on the
  loopback, 3001) or `MV_REDIS_PORT` (Redis on the loopback, 6379). If you change `MV_HTTP_PORT`, open that port.
  Change `MV_WEB_UPSTREAM` too when `next dev` is not on port 3000, and start it with the same port.
- **`/` shows 502.** Caddy cannot reach `next dev`. Start `npm run dev` and check the port.
- **Login works but you are sent back to the login page.** You opened `:3000` instead of `:8080`, or
  `MV_COOKIE_SECURE` is not `false`.
- **`host.docker.internal` on Linux.** The compose file maps it to the host for Caddy (`extra_hosts`), so it needs
  no change. If `/` still answers 502, check that `next dev` listens on all interfaces
  (`npm run dev -- -H 0.0.0.0`) and that a firewall allows the Docker bridge to reach the port.
- **Nothing shows in the pages.** `docker compose ps` should list `demo-seed` as exited 0 and `demo-feed` as
  running. `docker compose logs demo-seed` says why a seed failed (`MV_DEMO=on` and a `DEMO_PASSWORD` of at least
  10 characters are required).
- **Wrong project.** Containers are named `magnivision-<service>-1`. Another stack on the same machine needs its
  own `COMPOSE_PROJECT_NAME`.
