<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/706aacad-208d-487f-9c73-3b2c0999d11e

## Run Locally (No Tailscale Required)

**Prerequisites:** Node.js, Python (for wallet balance), HWiNFO64 (with Shared Memory enabled)

The dashboard runs **localhost-only** by default — no Tailscale or Caddy needed.

1. Install dependencies:
   `npm install`
2. Configure `.env` with your Telegram credentials (`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION`)
3. Run the app:
   `npm run dev`
4. Open **http://127.0.0.1:3000** in your browser

The server binds to `127.0.0.1` so it's only reachable from this machine. Nothing leaves your network.

### Optional: Remote access via Tailscale

If you later want to access the dashboard from outside your home network, the included `Caddyfile` is pre-configured for Tailscale. See the comments at the top of `Caddyfile` for setup steps. This is **completely optional** — you don't need it for local use.

## GPU Power Control (live slider + Auto-Thermal Guard)

The **GPU Power Control** card (in the hardware panel) sets the RTX 5060 Ti power limit live via `nvidia-smi -pl`, with quick `83% / 90% / 95%` presets and an optional **Auto-Thermal Guard** that steps the limit down when the GPU Hot Spot (or GPU core) temperature reaches a configurable cap and back up once it cools (hysteresis + cooldown).

- **Backend:** `services/gpuPower.ts` queries `nvidia-smi` for power limits / core temp, reads the HWiNFO64 `GPU Hot Spot Temperature` sensor from the registry VSB, and applies limits. Auto-Thermal settings persist to `gpu-power-config.json` (git-ignored).
- **Endpoints:** `GET /api/gpu/power`, `POST /api/gpu/power` (`{ "watts": 150 }`), `POST /api/gpu/auto-thermal` (partial config: `enabled`, `maxTempC`, `hysteresisC`, `stepWatts`, `cooldownSec`).
- **Admin required:** `nvidia-smi -pl` needs an elevated token. When the server is **not** Administrator, the card still shows live wattage/limits but disables the controls and displays a "Run server as Admin to adjust" badge.
- **Security:** because the server binds `0.0.0.0` (LAN) and may be exposed via the Caddy/Tailscale proxy, the two `POST /api/gpu/*` routes only accept requests from trusted networks: loopback (`127.0.0.1` / `::1`), private LAN (`192.168.*` / `10.*`) and Tailscale (`100.64.0.0/10`). Both the socket IP and `X-Forwarded-For` (set by Caddy) are checked, and `::ffff:` IPv4-mapped prefixes are stripped. Set `GPU_POWER_ALLOW_REMOTE=1` to disable the check on a fully trusted network.

### Running elevated silently (no UAC prompt, no console flash)

`nvidia-smi -pl` only works when the server runs as Administrator. To launch it elevated without a UAC prompt or a console window:

1. From an **elevated** PowerShell, register the scheduled task once:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\setup-elevated-task.ps1
   ```
   This creates `StartMiningDashboard` with **Run with highest privileges**, running `bun run dev` in the project directory. Use `-Script start` to run the built `dist/server.cjs` instead (run `bun run build` first), or `-AtLogOn` to auto-start at sign-in.
2. Launch (or re-launch) the dashboard silently by running `start_miner.vbs` (e.g. from a Startup shortcut). It calls `schtasks /run /tn "StartMiningDashboard"` with the window hidden — no UAC prompt, no console flash.

Verify with `GET /api/gpu/power`: `isAdmin` should be `true` and the slider enabled.
