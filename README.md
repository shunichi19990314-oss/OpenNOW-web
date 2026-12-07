# OpenNOW Web

OpenNOW Web is a browser-native GeForce NOW client. It reuses the proven catalog, CloudMatch, signaling, input, and WebRTC protocol work from the desktop OpenNOW project without Electron or the native streamer.

The client UI is the official OpenNOW renderer copied from `OpenNOW/opennow-stable/src/renderer/src`, including the original stylesheet, assets, home and library views, settings modal, queue experience, stream loading screens, and in-stream controls. The intentional web-only UI removals are redirect-based sign-in, native-streamer settings, and desktop application updater controls.

## What changed

- QR-code device authorization is the only sign-in flow. There is no redirect-based NVIDIA sign-in.
- Sign-in is low-friction: a code is requested automatically when the login screen appears, an expired code is re-issued twice without any click, a live countdown shows how long it stays valid, and the last used provider is remembered per device.
- The same code can be approved on the device you are already holding. A tappable link opens NVIDIA's verification page (with the code pre-filled) in a new tab, and the code can be copied by hand; on touch-first devices the link leads, because a phone cannot scan its own screen.
- Each visitor's profile, QR attempt, NVIDIA tokens, and owned stream IDs are stored in compressed AES-256-GCM encrypted, HTTP-only cookies. They are never returned to page JavaScript.
- Session cookies are scoped to `/api`, use `SameSite=Strict`, and are marked `Secure` in production.
- Cookies request the longest lifetime browsers honour (~400 days) and slide that window forward while the app is used, so a returning visitor stays signed in indefinitely. The practical limit is the lifetime of the NVIDIA refresh token, not the cookie.
- The session layer is stateless: any server instance can handle any visitor when every instance uses the same `SESSION_SECRET`.
- Game video, audio, keyboard, mouse, and controller input use browser WebRTC.
- Region latency is measured from each visitor's browser with bounded HTTPS checks; unreachable regions remain selectable and show a neutral unavailable state.
- A command palette (`Ctrl`/`⌘` + `K`) launches games and navigates without leaving the keyboard, and works mid-stream; game input is paused while it is open.
- The home page resumes play quickly: a "Continue playing" rail lists recently played games with total playtime, and favorites stay pinned to the front of the library grid.
- "Automatic quality tuning" in the video settings reuses the connection test to measure latency, throughput, WebRTC candidates and codec support, then proposes a full profile (resolution, fps, bitrate, codec, color quality) and applies it on review.
- NVIDIA signaling is relayed through an ownership-checked same-origin WebSocket.
- Electron updates, native streaming, local media recording, Discord RPC, and desktop window controls are not part of the web app.

## Development

Requires Node.js 22 or newer.

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

## Production

```bash
npm install
npm run build
NODE_ENV=production OPENNOW_ORIGIN=https://your-domain.example SESSION_SECRET=replace-with-at-least-32-random-characters npm start
```

On PowerShell:

```powershell
$env:NODE_ENV = "production"
$env:OPENNOW_ORIGIN = "https://your-domain.example"
$env:SESSION_SECRET = "replace-with-at-least-32-random-characters"
npm start
```

Put the Node server behind a reverse proxy that provides HTTPS and forwards WebSocket upgrades for `/api/signaling`. Browser streaming and microphone access should be served over HTTPS in production.

### Password-protecting the site

Set `OPENNOW_ACCESS_PASSWORD` and the whole site sits behind an in-app password
screen (not the browser's Basic auth dialog): the server answers with its own
HTML form, and a correct password sets a signed `HttpOnly` cookie.

```bash
OPENNOW_ACCESS_PASSWORD='the password you want to share' npm start
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPENNOW_ACCESS_PASSWORD` | *(unset = no lock)* | Password asked for on first visit |
| `OPENNOW_ACCESS_SESSION_TTL_SECONDS` | `2592000` (30 days) | How long one unlock lasts on a device |

Notes:

- Sharing the password with family/friends is the intended use. If you need real multi-user authentication, this is not it.
- Changing the password invalidates every already-unlocked device immediately.
- The unlock screen supports `path`-relative returns only, is rate-limited (5 failed attempts per 10 minutes per client address), and never caches itself, so a shared browser profile cannot be walked back into the app.
- The in-app account menu gets a 「サイトをロック」 item while the lock is on, so a shared device can be re-locked without closing the browser.
- `SESSION_SECRET` (when set) is mixed into the cookie signature; without it the key is derived from the password.

Important deployment notes:

- Use the same strong `SESSION_SECRET` on every server instance. Sticky sessions and a shared session database are not required.
- Rotating `SESSION_SECRET` signs everyone out immediately. Keep it in your deployment secret manager, never in source control.
- Set `OPENNOW_ORIGIN` to the exact public origin so signaling WebSocket origin checks are strict.
- Do not deploy the Vite development server publicly.

## Checks

```bash
npm run typecheck
npm test
npm run build
```

Deployment to Render can be verified from CI or locally with the Render API
(see `DEPLOY_GUIDE.md` → "Render API 連携"):

```bash
RENDER_API_KEY=... RENDER_SERVICE_ID=srv-... npm run render:status -- --wait
```

With the development server running, the isolated-session concurrency check can be run with:

```bash
npm run test:load
```

Set `LOAD_TEST_REQUESTS`, `LOAD_TEST_CONCURRENCY`, or `LOAD_TEST_URL` to change its scope.

Full login, queue, and gameplay validation requires a real NVIDIA/GeForce NOW account. The unauthenticated provider discovery and QR-device authorization start/cancel flow can be tested without entering credentials.

## Credits

This project is based on [OpenNOW](https://github.com/OpenCloudGaming/OpenNOW) by the OpenCloudGaming community, used under the MIT License. The catalog, CloudMatch, signaling, input, and WebRTC protocol work — and the original renderer UI — come from that upstream project.

## Disclaimer

OpenNOW Web is an unofficial community project. It is not affiliated with, endorsed by, or sponsored by NVIDIA Corporation. "GeForce NOW" and "NVIDIA" are trademarks of NVIDIA Corporation. Use this software in compliance with NVIDIA's GeForce NOW terms of service and the terms of your own subscription.
