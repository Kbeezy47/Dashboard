---

# Implementation Plan: Live GPU Power Limit Slider & Auto-Thermal Guard

## Objective

Add a live **GPU Power Limit slider** (plus an optional **Auto-Thermal Guard** toggle) to the dashboard so the user can smoothly adjust RTX 5060 Ti wattage directly from the UI via `nvidia-smi -pl` instead of relying on discrete MSI Afterburner profiles or HWiNFO64 alert scripts.

## Architecture Overview

* **Backend (`server.ts` + new `services/gpuPower.ts`)**: Queries hardware power limits and live telemetry via `nvidia-smi`, reads GPU Memory Junction (VRAM) temperature from HWiNFO64's registry output (or existing HWiNFO polling in `server.ts` if already present), applies power limits via `nvidia-smi -pl <watts>`, and runs an optional background auto-thermal loop with hysteresis and cooldowns.


* **Frontend (`services/api.ts`, `types.ts`, new `components/GpuPowerControl.tsx`, `components/SystemInfoPanel.tsx`)**: Renders a continuous wattage/percentage slider, quick-preset buttons (`83%`, `90%`, `95%`), an Auto-Thermal Guard toggle (`90°C` cap default), and a non-elevated warning badge if the server was not started as Administrator.



> **Instruction for Cursor:** Before writing code, inspect `server.ts`, `types.ts`, `services/api.ts`, and `components/SystemInfoPanel.tsx` to match existing code style, Tailwind classes, error handling, and any existing HWiNFO64 / GPU telemetry polling already implemented in `server.ts`.
> 
> 

---

## 1. Shared Types (`types.ts`)

Add the following interfaces to `types.ts`:

```ts
export interface AutoThermalConfig {
  enabled: boolean;
  maxTempC: number;       // Default: 90 (step down at >= maxTempC)
  hysteresisC: number;    // Default: 5  (step up at <= maxTempC - hysteresisC)
  stepWatts: number;      // Default: 5  (watt adjustment per step)
  minWatts: number;       // Floor for auto-throttling (clamped to hardware min)
  maxWatts: number;       // Ceiling for auto-scaling (clamped to hardware max)
  cooldownSec: number;    // Default: 45 (seconds between automatic adjustments)
}

export interface GpuPowerStatus {
  supported: boolean;
  isAdmin: boolean;
  currentDrawWatts: number | null;
  currentLimitWatts: number;
  defaultLimitWatts: number;
  minLimitWatts: number;
  maxLimitWatts: number;
  coreTempC: number | null;
  vramTempC: number | null; // From HWiNFO64 Registry VSB (or existing sensor source)
  autoThermal: AutoThermalConfig;
  lastAction: string | null;
  lastActionAt: string | null;
}

```

---

## 2. Backend GPU Power Service (`services/gpuPower.ts`)

Create a dedicated module `services/gpuPower.ts` (matching the existing `services/` folder structure):

1. **Query GPU Power & Core Temp (`getNvidiaPowerInfo`)**:
* Spawn `nvidia-smi` using an argument array (no shell string interpolation) to prevent command injection:
```text
nvidia-smi --query-gpu=power.draw,power.limit,power.default_limit,power.min_limit,power.max_limit,temperature.gpu --format=csv,noheader,nounits

```


* Parse the CSV line into numbers (`currentDrawWatts`, `currentLimitWatts`, `defaultLimitWatts`, `minLimitWatts`, `maxLimitWatts`, `coreTempC`).


2. **Read VRAM / Memory Junction Temp (`getVramTempC`)**:
* Check if `server.ts` already reads HWiNFO64 sensors. If not, query the Windows Registry key `HKCU\Software\HWiNFO64\VSB` using `reg query HKCU\Software\HWiNFO64\VSB`, find the index `N` where `LabelN` contains `"Memory Junction"` (case-insensitive), and parse `ValueRawN` as a float.


* Return `null` gracefully if HWiNFO64 Gadget reporting isn't enabled.


3. **Apply Power Limit (`setPowerLimitWatts(watts: number)`)**:
* Validate that `watts` is a finite number and clamp it strictly to `[Math.ceil(minLimitWatts), Math.floor(maxLimitWatts)]`.
* Run `nvidia-smi -pl <clampedWatts>` via `Bun.spawn` / `execFile` (no shell).
* If `stderr`/`stdout` indicates insufficient permissions (`Insufficient Permissions` or non-zero exit), mark `isAdmin = false` and return a clear 403 error message to the UI.


4. **Admin Check (`checkIsAdmin`)**:
* On startup, run `net session` (exit code `0` = Administrator) so `GET /api/gpu/power` immediately reports `isAdmin` before the user even touches the slider.


5. **Auto-Thermal Control Loop**:
* Keep `autoThermal` config in memory (and persist to a local JSON file like `gpu-power-config.json` in the project root so settings survive restarts; add it to `.gitignore`).


* Run a `setInterval` every `5000ms`. When `autoThermal.enabled && isAdmin`:
* Use `vramTempC ?? coreTempC` as the active temperature (preferring `vramTempC` when available).
* Skip if `(Date.now() - lastSwitchMs) < autoThermal.cooldownSec * 1000`.
* If `activeTemp >= autoThermal.maxTempC` and `currentLimitWatts > autoThermal.minWatts`: step down by `stepWatts` (clamped to `minWatts`).
* Else if `activeTemp <= (autoThermal.maxTempC - autoThermal.hysteresisC)` and `currentLimitWatts < autoThermal.maxWatts`: step up by `stepWatts` (clamped to `maxWatts`).
* Record `lastAction` (e.g., `"Stepped down to 155W (VRAM 90°C)"`) and `lastActionAt`.


* **Manual Override Behavior:** If the user manually drags the slider while Auto-Thermal is enabled, update `autoThermal.maxWatts` to the newly selected value (or pause Auto-Thermal—clearly reflect whichever behavior in the UI).



---

## 3. API Endpoints (`server.ts`)

Wire the service into `server.ts`:

* `GET /api/gpu/power` → Returns `GpuPowerStatus`.
* `POST /api/gpu/power` → Body `{ watts: number }`. Validates number, calls `setPowerLimitWatts(watts)`, returns updated `GpuPowerStatus`.
* `POST /api/gpu/auto-thermal` → Body `Partial<AutoThermalConfig>`. Validates ranges (`maxTempC` 60–95, `hysteresisC` 2–15, `stepWatts` 1–20, `cooldownSec` 10–300), persists config, returns updated `GpuPowerStatus`.

(Security note: Because the project includes a `Caddyfile`, verify whether the dashboard is exposed externally over Tailscale/LAN. If exposed beyond localhost, restrict `POST /api/gpu/*` to local/trusted requests or apply whatever auth middleware `server.ts` already uses.)

---

## 4. Frontend API Client (`services/api.ts`)

Add three typed helpers to `services/api.ts` matching the existing fetch pattern:

* `fetchGpuPowerStatus(): Promise<GpuPowerStatus>`
* `updateGpuPowerLimit(watts: number): Promise<GpuPowerStatus>`
* `updateGpuAutoThermal(config: Partial<AutoThermalConfig>): Promise<GpuPowerStatus>`

---

## 5. Frontend UI Component (`components/GpuPowerControl.tsx` & `components/SystemInfoPanel.tsx`)

Create `components/GpuPowerControl.tsx` matching the dark theme and card styling of `components/StatCard.tsx` and `components/SystemInfoPanel.tsx`:

* **Header Row:** Title (`GPU Power Control`), live badge showing `Current Draw / Limit` (e.g., `152W / 162W (90%)`), and a warning pill (`Run server as Admin to adjust`) if `!status.isAdmin`.
* **Interactive Slider:**
* `<input type="range" min={minLimitWatts} max={maxLimitWatts} step={1} />`
* Track local `draftWatts` while dragging so the slider feels instant and doesn't snap back during polling.
* Display both **Watts** and **% of Default TDP** (`Math.round((draftWatts / defaultLimitWatts) * 100)%`).
* Only fire `updateGpuPowerLimit(draftWatts)` on release (`onMouseUp` / `onTouchEnd` / `onKeyUp`) to avoid spamming `nvidia-smi`.


* **Quick Preset Buttons:** Three compact buttons (`83%`, `90%`, `95%`) calculated from `defaultLimitWatts` that immediately apply that wattage.
* **Auto-Thermal Guard Section:**
* Toggle switch to enable/disable.
* Compact numeric inputs for **Max Temp (`90°C`)**, **Step (`5W`)**, and **Cooldown (`45s`)**.
* Subtle status line showing active sensor (`VRAM: 86°C` or fallback `Core: 71°C`) and `lastAction`.


* **Integration:** Embed `<GpuPowerControl/>` inside `components/SystemInfoPanel.tsx` (or `components/MiningStatsPanel.tsx` if GPU telemetry lives there—check both files first), and poll `GET /api/gpu/power` every `5s` (pausing slider sync while the user is actively dragging).



---

## 6. Running Elevated Silently (Windows Setup)

Since `nvidia-smi -pl` requires Administrator privileges:

1. Create a Windows **Task Scheduler** task (e.g., `StartMiningDashboard`) configured with **Run with highest privileges** that runs `bun run start` (or `bun run dev`) in your dashboard directory.


2. Update `start_miner.vbs` to trigger `schtasks /run /tn "StartMiningDashboard"` so the dashboard launches elevated with **zero UAC prompts** and **zero console flashes**.



---

## 7. Verification Checklist (For Cursor / Testing)

1. **Non-Admin Graceful Fallback:** Start the server normally and confirm `GET /api/gpu/power` returns `isAdmin: false`, shows live wattage/limits, and disables the slider cleanly without crashing.
2. **Admin Slider Control:** Run the server as Admin, drag the slider to `83%` and `95%`, and verify the change immediately reflects in `nvidia-smi` and HWiNFO64.
3. **Auto-Thermal Test:** Enable Auto-Thermal with a temporarily low `maxTempC` (e.g., `75°C`), wait one poll cycle, and verify `lastAction` logs a `-5W` step-down and respects `cooldownSec` before stepping again.
4. **Typecheck & Build:** Run `bun run build` / `tsc --noEmit` to confirm zero TypeScript errors across `server.ts`, `types.ts`, and `components/`.