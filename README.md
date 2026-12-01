# Windows Hardware Telemetry & GPU Control Dashboard

A full-stack local monitoring and hardware management dashboard for Windows systems, built with TypeScript, React, Express, PowerShell, and Python (`ctypes` / NVML). It surfaces live CPU, memory, and GPU telemetry, enforces automated thermal power-limit throttling, and exposes a network-restricted control API for power, clock offsets, and local process management.

## Key Features

- **Live System & Hardware Telemetry:** Polls CPU load, memory usage, disk/OS metrics (`systeminformation`), GPU core/hotspot temperatures (HWiNFO64 shared memory + `nvidia-smi`), and process uptime.
- **GPU Power & Auto-Thermal Guard:** Adjusts NVIDIA GPU power limits live via `nvidia-smi -pl` with configurable presets and an automated thermal-guard loop that steps wattage down when hotspot temperatures exceed a threshold and restores it after cooldown.
- **Base-Relative GPU Clock Offsets:** Interfaces directly with `nvml.dll` via a zero-dependency Python `ctypes` helper (`services/nvml_clocks.py`) to read and apply signed core and memory clock offsets across active performance states (`P0`–`P2`).
- **Process & System Controls:** Start/stop managed background processes, trigger Windows lock/sleep/restart/shutdown actions, or gracefully shut down the dashboard server via a confirmation-gated kill switch.
- **Mining & Wallet Telemetry (Optional):** Tracks live hashrate, pool balance splits, explorer wallet balances, and CoinGecko market price history when configured via environment variables.

## Architecture & Security Controls

- **Network Allowlisting (`requireLocal`):** Mutating control endpoints (`/api/gpu/*`, `/api/miner/*`, `/api/system/*`, `/api/bridge/*`) reject requests unless the client originates from loopback (`127.0.0.1` / `::1`), RFC 1918 private LAN ranges (`192.168.0.0/16`, `10.0.0.0/8`), or Tailscale CGNAT (`100.64.0.0/10`), and block untrusted `X-Forwarded-For` headers unless arriving via a local reverse proxy.
- **HTTP Hardening:** Uses `helmet` for security headers and `express-rate-limit` on API routes.
- **Least-Privilege Elevation:** Provides `scripts/setup-elevated-task.ps1` and `start_miner.vbs` to register a Windows Task Scheduler job so `nvidia-smi -pl` and NVML calls run without interactive UAC prompts.
- **Optional TLS Reverse Proxy:** Includes `Caddyfile.example` for optional Tailscale HTTPS termination and `basicauth` protection.

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite, Lucide Icons
- **Backend:** Node.js / Bun, Express, `helmet`, `express-rate-limit`, `systeminformation`
- **Windows / Hardware:** Python 3 (`ctypes` -> `nvml.dll`), `nvidia-smi`, HWiNFO64 Shared Memory, PowerShell (`Get-CimInstance`, `Start-Process`)

## Setup & Configuration

**Prerequisites:** Bun (or Node.js 20+), Python 3.10+, NVIDIA GPU drivers (`nvidia-smi` / `nvml.dll`), and HWiNFO64 (optional, for GPU hotspot sensor).

1. Install dependencies:
   ```bash
   bun install
   ```
2. Copy `.env.example` to `.env` and populate only the integrations you use:
   ```powershell
   Copy-Item .env.example .env
   ```
3. *(Optional)* Copy `Caddyfile.example` to `Caddyfile` if exposing the dashboard over a private Tailscale tailnet.
4. Start the development server:
   ```bash
   bun run dev
   ```
5. Build for production:
   ```bash
   bun run build
   bun run start
   ```

## Verification

```bash
bun run lint
```

## Screenshots / Architecture

*Add dashboard screenshots or a network/telemetry flow diagram here.*

## License

[MIT](LICENSE)
