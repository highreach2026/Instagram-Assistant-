# Local Ollama Auth Gateway & Production Host Guide

This gateway sits between the public internet tunnel and your local Ollama server (`127.0.0.1:11434`).
**Never expose Ollama port `11434` directly** — Ollama has no built-in authentication.

```
Instagram DM -> Vercel (/webhook) -> Neon Postgres
                   |
                   +--> HTTPS + Bearer token -> Tunnel -> gateway/server.js (127.0.0.1:11435) -> Ollama (127.0.0.1:11434)
```

## Two-Machine Setup
- **Development PC (Ryzen 7 5800HS, 16 GB RAM, CPU-only):** Runs `qwen2.5:7b-instruct` (~15-25s/reply) or `llama3.2:3b` (~5-10s/reply) for local dev and testing.
- **Production Host PC (`HighReach` — i5-13420H, 48 GB RAM, RTX 4050 6 GB VRAM):** `qwen2.5:7b-instruct` (~4.7 GB) fits **100% in VRAM**, giving **~1.5-3s replies** with `MAX_CONCURRENT=2`.

## Setup on the Production PC (`HighReach`)

1. Install **Node.js 24+** and **Ollama** (with up-to-date NVIDIA drivers so Ollama uses the RTX 4050).
2. Clone this repo and run:
   ```powershell
   .\gateway\setup-production.ps1 -Model qwen2.5:7b-instruct -MaxConcurrent 2 -DisableSleep
   ```
   - Sets `OLLAMA_KEEP_ALIVE=-1`, `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, `OLLAMA_NUM_PARALLEL=2`.
   - Pulls `qwen2.5:7b-instruct`.
   - Creates `gateway/.env` with a strong random `GATEWAY_TOKEN`.
   - Registers an auto-start Scheduled Task (`IG-Assistant-Ollama-Gateway`).
3. **Restart Ollama** from the Windows tray so it picks up the new GPU env vars, then verify it uses the RTX 4050:
   ```powershell
   npm run gateway
   # In another terminal after sending a test chat:
   ollama ps   # Should show 100% GPU
   ```

## Permanent HTTPS Tunnel (No Custom Domain Needed)

Choose **one** of these free permanent-URL tunnel options and point it at `http://127.0.0.1:11435`:

### Option 1: Tailscale Funnel (Recommended — free permanent `*.ts.net` HTTPS URL, auto-starts as a Windows service)
1. Install Tailscale: `winget install Tailscale.Tailscale` and sign in.
2. Enable **MagicDNS** and **Funnel** in the Tailscale Admin Console.
3. Run once (persists across reboots):
   ```powershell
   tailscale funnel --bg 11435
   ```
4. Copy the printed `https://<machine>.<tailnet>.ts.net` URL — that is your `OLLAMA_BASE_URL`.

### Option 2: ngrok Free Static Domain (1 free permanent `*.ngrok-free.app` URL)
1. Install ngrok: `winget install ngrok.ngrok`
2. Sign in at https://dashboard.ngrok.com/, claim your free static domain, and run:
   ```powershell
   ngrok config add-authtoken <YOUR_NGROK_TOKEN>
   ngrok http --domain=<YOUR-STATIC-DOMAIN>.ngrok-free.app 11435
   ```
   *(Our backend already sends `ngrok-skip-browser-warning: 1` automatically.)*

### Option 3: Cloudflare Named Tunnel (later, once you connect a domain such as `highreach.media`)
```powershell
winget install Cloudflare.cloudflared
cloudflared tunnel login
cloudflared tunnel create ig-ollama
cloudflared tunnel route dns ig-ollama llm.highreach.media
cloudflared tunnel run --url http://127.0.0.1:11435 ig-ollama
```

## Connect Vercel to Your Gateway

In **Vercel -> Project Settings -> Environment Variables (Production)**, set:

| Variable | Value |
|---|---|
| `LLM_PROVIDER` | `ollama` |
| `OLLAMA_BASE_URL` | Your tunnel HTTPS URL (e.g. `https://highreach.tailxxxx.ts.net`, no trailing slash) |
| `OLLAMA_MODEL` | `qwen2.5:7b-instruct` |
| `OLLAMA_API_KEY` | Exact `GATEWAY_TOKEN` from `gateway/.env` |
| `LLM_FALLBACK` | `none` *(hands off to a human if the PC is offline)* |
| `LLM_TIMEOUT_MS` | `120000` |

Click **Redeploy** on Vercel, then open your dashboard **Settings** tab -> **AI Model** to verify it shows **`ollama · qwen2.5:7b-instruct · Connected`**.
