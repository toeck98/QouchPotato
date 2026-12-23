# AI Agent Implementation Playbook: QouchPotato (`Windows 11 Edition`)

> **Machine-Readable Specification:** See `./AGENT_PLAN.yaml` in the same directory for the complete, structured YAML schema (directory tree, REST/WebSocket schemas, Home Assistant MQTT Auto-Discovery topics, Hyperion JSON-RPC contract, keybindings, and verification commands).

## 1. System Context & Agent Instructions

You are tasked with implementing **QouchPotato**, a modular **Windows 11 HomeTheater Appliance** on an x86 PC with an **integrated Intel GPU (iGPU)** connected to an **LG TV (SIMPLINK / HDMI-CEC)** and **Hyperion / HyperHDR Ambilight**.

### Core Rules for Any Executing AI Agent

1. **Parse `AGENT_PLAN.yaml` first:** Treat `AGENT_PLAN.yaml` as the single source of truth for file paths, API endpoints, MQTT topics, keycodes, and configuration templates.
2. **Execute phase by phase (`PHASE_1` through `PHASE_7`):** Do not skip ahead before the `verification_command` of the current phase passes with exit code `0`.
3. **Cross-Platform Development / Testing Compatibility:** Even if you develop and run unit tests on a Linux development host, ensure all Windows-specific integrations (`win32-window.ts`, `win32-input.ts`, `cec-simplink.ts`, `vpn-nordvpn.ts`, `hyperion-ambilight.ts`) use clean adapter interfaces with mockable/simulated backends so automated tests run deterministically on both Linux CI and Windows 11 target hardware.

---

## 2. Architecture Summary

1. **QouchPotato Core Daemon (`packages/daemon`):**
   - Runs as a background service on port `8080`.
   - Manages process lifecycles and window focus (`SetForegroundWindow`) for three fullscreen applications:
     - **10-Foot Home Launcher (`packages/ui-launcher`)**
     - **YouTube TV (`https://www.youtube.com/tv`)** running in Edge/Chromium Kiosk mode with a Smart-TV User-Agent (enabling native Android-TV-like D-Pad navigation, Multi-User profile switching, and YouTube Lounge phone pairing).
     - **Jellyfin Media Player (`JellyfinMediaPlayer.exe --tv --fullscreen`)** backed by `mpv` (`vo=gpu-next`, `hwdec=d3d11va`, `ao=wasapi`, `audio-exclusive=yes`) for HDR10, Dolby Vision RPU tonemapping, and Dolby Atmos / DTS:X HDMI bitstreaming.
2. **Input Router (`win32-input.ts` & `cec-simplink.ts`):**
   - Receives physical inputs from a **Bluetooth Remote** (Windows HID/Hotkeys) and the **LG TV Remote via SIMPLINK (HDMI-CEC)** using a Pulse-Eight USB-CEC adapter (`libcec` / `cec-client`).
   - Maps LG SIMPLINK color buttons for instant one-touch control:
     - **Red (`F2`)**: Launch YouTube TV
     - **Green (`F3`)**: Launch Jellyfin TV
     - **Yellow (`F4`)**: Toggle Hyperion Ambilight On/Off
     - **Blue (`F1`)**: Toggle NordVPN Country Quick-Switch Overlay
   - Receives network inputs from the **Smartphone Companion PWA (`packages/ui-remote`)** and **Home Assistant** and injects virtual keystrokes and Unicode search text into the active window via Win32 `SendInput`.
3. **NordVPN Controller (`vpn-nordvpn.ts`):**
   - Supports **Silent WireGuard Service mode** (`wireguard.exe /installtunnelservice` with NordLynx configurations that exclude RFC1918 LAN subnets so Home Assistant, local Jellyfin server, WLED/Hyperion, and Mobile PWA remain accessible) and **NordVPN Windows CLI fallback** (`NordVPN.exe -c -g "<Country>"` with immediate foreground focus restoration).
4. **Hyperion / HyperHDR Ambilight Integration (`hyperion-ambilight.ts`):**
   - Uses DirectX 11 (`DXGI Desktop Duplication`) screen grabbing on the Intel iGPU (zero external HDMI splitter required for PC playback; compatible with both **Hyperion.NG** and **HyperHDR** for HDR10 tone-mapped LED colors).
   - Controls Hyperion via its **JSON-RPC API (`http://<host>:8090/json-rpc`)**:
     - Toggle Ambilight (`componentstate`: `LEDDEVICE` / `GRABBER` / `ALL`)
     - Adjust master brightness (`0–100%`)
     - Switch between dynamic **Screen Grabber (Ambilight)**, static **Cinema Bias Light**, or **Effects**
     - Lifecycle automation: Automatically turns LEDs off when LG TV goes into CEC standby or PC suspends, and turns Ambilight back on when TV wakes or media playback starts.
5. **Home Assistant Bridge (`ha-mqtt.ts`):**
   - Publishes **MQTT Auto-Discovery** payloads (`homeassistant/.../config`) for `media_player`, `select` (active app & VPN country), `switch` (NordVPN), `sensor` (public IP), `light` (Hyperion Ambilight with brightness & effect selection), and remote control buttons.

---

## 3. Execution Checklist

- [x] **PHASE_1_MONOREPO_AND_STATE_CORE**: Initialize workspace, YAML config loader, and reactive state store.
- [x] **PHASE_2_WIN32_WINDOW_AND_APP_MANAGER**: Implement Win32 window focus manager, YouTube TV kiosk launcher, Jellyfin TV launcher, and `config/mpv.conf`.
- [x] **PHASE_3_BLUETOOTH_AND_LG_SIMPLINK_CEC_INPUT**: Implement Win32 `SendInput` key/text injector and `libcec` LG SIMPLINK service (including color button hotkeys).
- [x] **PHASE_4_NORDVPN_AND_HYPERION_AMBILIGHT_SERVICES**: Implement silent NordLynx WireGuard / `NordVPN.exe` controller and Hyperion JSON-RPC Ambilight service.
- [x] **PHASE_5_HOME_ASSISTANT_MQTT_AND_API**: Implement Fastify REST API (`/api/v1/*`), WebSocket server (`/ws`), and Home Assistant MQTT Auto-Discovery.
- [x] **PHASE_6_10FOOT_LAUNCHER_AND_MOBILE_PWA**: Build 10-Foot TV Launcher UI (`packages/ui-launcher`) and Smartphone Companion Remote PWA (`packages/ui-remote`) including Ambilight and VPN controls.
- [x] **PHASE_7_WINDOWS_11_APPLIANCE_SCRIPTS**: Create `deploy/windows/setup-appliance.ps1` for Windows 11 appliance setup.
