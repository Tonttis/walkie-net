# 📻 WALKIE//NET

A retro-styled, mobile-friendly walkie-talkie web app. Real voice chat over
WebRTC (peer-to-peer), rooms/channels for up to 8 people, push-to-talk,
hands-free VOX mode, radio FX and synthesized squelch/static sound effects.
No accounts, no external audio files — one small Node process.

## Features

- **Walkie-talkie experience** — hold-to-talk PTT (big red button, mouse, touch,
  or `SPACE`), half-duplex channel lock ("channel busy" buzz when someone else
  is transmitting), ON AIR / TX LEDs per user.
- **Hands-free mode (VOX)** — toggle + sensitivity slider; transmits
  automatically when you speak, with hangover so it doesn't chatter.
- **Walkie-talkie effect toggle** — RADIO FX switch shapes your voice
  (band-pass + distortion) like a cheap handheld radio; off = clean audio.
- **Realistic sound effects** — all synthesized live with the Web Audio API:
  squelch "kssh" when a channel opens/closes, PTT click, join/leave chirps,
  busy buzz, optional static bed hum.
- **Lobbies/rooms** — live channel list, create named channels, join with one
  tap, member roster, max 8 per channel.
- **Retro CRT look** — scanlines, amber phosphor glow, wood/metal panel,
  chunky buttons. Works on phones and desktop.

## Quick start (local testing)

```bash
npm install
npm start
# → http://localhost:3000
```

Open two browser windows/tabs (or two devices), enter callsigns, create a
channel in one and join it from the other. Hold the red button (or SPACE) and
talk. Headphones recommended to avoid echo.

### Test on your phone (same Wi-Fi)

1. `npm start` on your computer.
2. Find your PC's LAN IP (`ipconfig` on Windows / `ip a` on Linux/Mac).
3. On the phone open `http://<PC_IP>:3000` and allow the microphone.

> Note: browsers only allow the microphone on **https** or **localhost**.
> Local testing on localhost is fine; for phone-over-LAN testing without
> https, Chrome flags or a tunnel (see below) may be needed. Once you have
> your https domain for deployment, phones work normally.

## Deployment

Any Node host works (Railway, Render, Fly.io, a VPS, etc.):

```bash
npm install
PORT=3000 node server.js        # PORT is picked up automatically by most hosts
```

Or with Docker:

```bash
docker build -t walkie-net .
docker run -p 3000:3000 walkie-net
```

**HTTPS:** put the app behind TLS (your host's built-in TLS, or a reverse
proxy like Caddy/nginx/Traefik). Nothing in the code needs to change — the
page, Socket.IO and WebRTC all run over the same origin. Make sure your proxy
forwards **WebSocket upgrades** for Socket.IO.

**NAT/firewall:** the app uses Google's public STUN servers by default, which
is enough for most home/mobile networks. For strict/corporate NATs, run a
TURN server (e.g. `coturn`) and point the app at it with env vars — no code
changes:

```bash
TURN_URL=turn:turn.example.com:3478 TURN_USER=user TURN_CRED=*** node server.js
```

## Controls

| Control | Action |
|---|---|
| Red button (hold) / `SPACE` | Push-to-talk |
| HANDS-FREE · VOX | Auto-transmit on voice |
| RADIO FX | Radio-voice filtering on your mic |
| CHANNEL LOCK | Half-duplex: can't talk while others transmit |
| STATIC BED | Quiet background radio hiss |
| VOX SENS / VOLUME | Sliders |

## Project structure

```
server.js        Express + Socket.IO signaling (rooms, tx relay, WebRTC relay, /ice-config)
public/index.html  Lobby + room UI
public/style.css   Retro CRT styling
public/app.js      WebRTC mesh, PTT/VOX, FX chain, synthesized SFX
Dockerfile       Optional container deployment
```

## Troubleshooting

- **No mic prompt / "listening only"** — microphone requires a secure context
  (https or localhost) and user permission.
- **One-way or no audio across the internet** — likely strict NAT; add a TURN
  server via `TURN_URL` env vars.
- **Can't hear others** — check the VOLUME slider and that your output device
  isn't muted; tap the page once (some mobile browsers need a tap to start audio).