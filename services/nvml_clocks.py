"""
NVML GPU & Memory Clock Offset helper (MSI Afterburner-style offsets from base).

Uses Windows' native `nvml.dll` via Python `ctypes` (zero external dependencies)
to query and apply base-relative clock offsets (`nvmlDeviceGetClockOffsets` /
`nvmlDeviceSetClockOffsets`).

Usage:
    python nvml_clocks.py status
    python nvml_clocks.py set-gpu <offsetMHz>
    python nvml_clocks.py set-mem <offsetMHz>
    python nvml_clocks.py reset-all
"""

import ctypes
import json
import os
import sys

NVML_SUCCESS = 0
NVML_ERROR_NO_PERMISSION = 4

NVML_CLOCK_GRAPHICS = 0
NVML_CLOCK_MEM = 2

# Apply offsets to active performance states (P0 = 3D boost, P1/P2 = compute/mining).
TARGET_PSTATES = (0, 1, 2)


class NvmlClockOffset(ctypes.Structure):
    _fields_ = [
        ("version", ctypes.c_uint),
        ("type", ctypes.c_uint),
        ("pstate", ctypes.c_uint),
        ("clockOffsetMHz", ctypes.c_int),
        ("minClockOffsetMHz", ctypes.c_int),
        ("maxClockOffsetMHz", ctypes.c_int),
    ]


NVML_CLOCK_OFFSET_V1 = ctypes.sizeof(NvmlClockOffset) | (1 << 24)


def load_nvml():
    candidates = [
        r"C:\Windows\System32\nvml.dll",
        os.path.join(
            os.environ.get("ProgramFiles", r"C:\Program Files"),
            "NVIDIA Corporation",
            "NVSMI",
            "nvml.dll",
        ),
        "nvml.dll",
    ]
    last_err = None
    for path in candidates:
        try:
            return ctypes.WinDLL(path)
        except OSError as exc:
            last_err = exc
    raise RuntimeError(f"Unable to load nvml.dll: {last_err}")


def get_error_string(nvml, code):
    try:
        nvml.nvmlErrorString.restype = ctypes.c_char_p
        nvml.nvmlErrorString.argtypes = [ctypes.c_int]
        raw = nvml.nvmlErrorString(code)
        return raw.decode("utf-8", errors="replace") if raw else f"NVML error {code}"
    except Exception:
        return f"NVML error {code}"


def read_clock_offset(nvml, dev, clk_type, pstate=0):
    info = NvmlClockOffset(
        version=NVML_CLOCK_OFFSET_V1,
        type=clk_type,
        pstate=pstate,
    )
    rc = nvml.nvmlDeviceGetClockOffsets(dev, ctypes.byref(info))
    return rc, info


def read_status(nvml, dev):
    pstate_val = ctypes.c_uint()
    pstate = (
        int(pstate_val.value)
        if nvml.nvmlDeviceGetPerformanceState(dev, ctypes.byref(pstate_val)) == NVML_SUCCESS
        else None
    )

    cur_gpu = ctypes.c_uint()
    max_gpu = ctypes.c_uint()
    cur_mem = ctypes.c_uint()
    max_mem = ctypes.c_uint()

    has_cur_gpu = nvml.nvmlDeviceGetClockInfo(dev, NVML_CLOCK_GRAPHICS, ctypes.byref(cur_gpu)) == NVML_SUCCESS
    has_max_gpu = nvml.nvmlDeviceGetMaxClockInfo(dev, NVML_CLOCK_GRAPHICS, ctypes.byref(max_gpu)) == NVML_SUCCESS
    has_cur_mem = nvml.nvmlDeviceGetClockInfo(dev, NVML_CLOCK_MEM, ctypes.byref(cur_mem)) == NVML_SUCCESS
    has_max_mem = nvml.nvmlDeviceGetMaxClockInfo(dev, NVML_CLOCK_MEM, ctypes.byref(max_mem)) == NVML_SUCCESS

    offset_supported = hasattr(nvml, "nvmlDeviceGetClockOffsets") and hasattr(nvml, "nvmlDeviceSetClockOffsets")
    gpu_off, gpu_min, gpu_max = 0, -500, 500
    mem_off, mem_min, mem_max = 0, -1000, 2000

    if offset_supported:
        rc_g, g_info = read_clock_offset(nvml, dev, NVML_CLOCK_GRAPHICS, 0)
        rc_m, m_info = read_clock_offset(nvml, dev, NVML_CLOCK_MEM, 0)
        if rc_g == NVML_SUCCESS and rc_m == NVML_SUCCESS:
            gpu_off = int(g_info.clockOffsetMHz)
            gpu_min = int(g_info.minClockOffsetMHz)
            gpu_max = int(g_info.maxClockOffsetMHz)
            mem_off = int(m_info.clockOffsetMHz)
            mem_min = int(m_info.minClockOffsetMHz)
            mem_max = int(m_info.maxClockOffsetMHz)
        else:
            offset_supported = False

    return {
        "supported": True,
        "offsetSupported": offset_supported,
        "pstate": pstate,
        "currentGpuClockMHz": int(cur_gpu.value) if has_cur_gpu else None,
        "baseMaxGpuClockMHz": int(max_gpu.value) if has_max_gpu else 0,
        "gpuOffsetMHz": gpu_off,
        "minGpuOffsetMHz": gpu_min,
        "maxGpuOffsetMHz": gpu_max,
        "currentMemClockMHz": int(cur_mem.value) if has_cur_mem else None,
        "baseMaxMemClockMHz": int(max_mem.value) if has_max_mem else 0,
        "memOffsetMHz": mem_off,
        "minMemOffsetMHz": mem_min,
        "maxMemOffsetMHz": mem_max,
    }


def apply_offset(nvml, dev, clk_type, offset_mhz):
    if not hasattr(nvml, "nvmlDeviceSetClockOffsets"):
        return {
            "ok": False,
            "error": "NVML clock offset API is not supported by the installed NVIDIA driver.",
            "noPermission": False,
        }, 1

    rc_q, bounds = read_clock_offset(nvml, dev, clk_type, 0)
    if rc_q != NVML_SUCCESS:
        return {
            "ok": False,
            "error": f"Unable to query hardware offset bounds: {get_error_string(nvml, rc_q)}",
            "noPermission": rc_q == NVML_ERROR_NO_PERMISSION,
        }, 2 if rc_q == NVML_ERROR_NO_PERMISSION else 1

    clamped = max(int(bounds.minClockOffsetMHz), min(int(bounds.maxClockOffsetMHz), int(offset_mhz)))

    # Apply to P0 (required), and best-effort to P1 & P2 so compute/mining workloads
    # running in P1/P2 also receive the offset.
    applied_pstates = []
    for pstate in TARGET_PSTATES:
        req_struct = NvmlClockOffset(
            version=NVML_CLOCK_OFFSET_V1,
            type=clk_type,
            pstate=pstate,
            clockOffsetMHz=clamped,
        )
        rc = nvml.nvmlDeviceSetClockOffsets(dev, ctypes.byref(req_struct))
        if rc == NVML_SUCCESS:
            applied_pstates.append(pstate)
        elif pstate == 0:
            return {
                "ok": False,
                "error": f"NVML failed to set clock offset ({get_error_string(nvml, rc)}).",
                "code": rc,
                "noPermission": rc == NVML_ERROR_NO_PERMISSION,
            }, 2 if rc == NVML_ERROR_NO_PERMISSION else 1

    return {
        "ok": True,
        "appliedOffsetMHz": clamped,
        "appliedPStates": applied_pstates,
    }, 0


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Missing subcommand (status | set-gpu | set-mem | reset-all)"}))
        sys.exit(1)

    cmd = sys.argv[1].lower()
    nvml = None
    initialized = False
    try:
        nvml = load_nvml()
        rc = nvml.nvmlInit_v2()
        if rc != NVML_SUCCESS:
            print(json.dumps({"supported": False, "error": get_error_string(nvml, rc)}))
            sys.exit(1)
        initialized = True

        dev = ctypes.c_void_p()
        rc = nvml.nvmlDeviceGetHandleByIndex_v2(0, ctypes.byref(dev))
        if rc != NVML_SUCCESS:
            print(json.dumps({"supported": False, "error": get_error_string(nvml, rc)}))
            sys.exit(1)

        if cmd == "status":
            print(json.dumps(read_status(nvml, dev)))
            sys.exit(0)

        if cmd in ("set-gpu", "set-mem"):
            if len(sys.argv) < 3:
                print(json.dumps({"error": "Missing integer offsetMHz argument"}))
                sys.exit(1)
            offset_val = int(round(float(sys.argv[2])))
            clk_type = NVML_CLOCK_GRAPHICS if cmd == "set-gpu" else NVML_CLOCK_MEM
            res, code = apply_offset(nvml, dev, clk_type, offset_val)
            if code != 0:
                print(json.dumps(res))
                sys.exit(code)
            status = read_status(nvml, dev)
            status["appliedOffsetMHz"] = res["appliedOffsetMHz"]
            print(json.dumps(status))
            sys.exit(0)

        if cmd == "reset-all":
            res_g, code_g = apply_offset(nvml, dev, NVML_CLOCK_GRAPHICS, 0)
            if code_g != 0:
                print(json.dumps(res_g))
                sys.exit(code_g)
            res_m, code_m = apply_offset(nvml, dev, NVML_CLOCK_MEM, 0)
            if code_m != 0:
                print(json.dumps(res_m))
                sys.exit(code_m)
            print(json.dumps(read_status(nvml, dev)))
            sys.exit(0)

        print(json.dumps({"error": f"Unknown subcommand: {cmd}"}))
        sys.exit(1)
    except Exception as exc:
        print(json.dumps({"supported": False, "error": str(exc)}))
        sys.exit(1)
    finally:
        if nvml is not None and initialized:
            try:
                nvml.nvmlShutdown()
            except Exception:
                pass


if __name__ == "__main__":
    main()
