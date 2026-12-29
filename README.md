# Chat-calls 3.0

A responsive dark-violet chat application with persistent accounts, profiles, public rooms, private one-to-one messages, message search, online presence and one-to-one WebRTC calling.

## Requirements and local setup

- Node.js 20 or newer
- A native build toolchain may be needed by `better-sqlite3` if a prebuilt binary is unavailable.
- Install the dependencies declared in `package.json`, then start the app with `npm start` and open `http://localhost:10000` (or the port shown by the server).
- The browser and server must share the same origin. The app uses relative API paths and same-origin Socket.IO.

The SQLite database is created in `DATA_DIR` (default: `./data/chat-calls.sqlite`). Do not point `DATA_DIR` at an ephemeral directory if you need durable data. Back up the database file and its SQLite WAL files only when the server is stopped, or use a SQLite-aware backup procedure.

## Render deployment

1. Create a Node web service connected to this repository. Use Node 20+.
2. Set the install/build step to install the package dependencies and the start command to `npm start`.
3. Attach a **persistent disk** to the service and set `DATA_DIR` to its mount path (for example `/var/data`). The service must have write permission there. Without a persistent disk, accounts, sessions, profiles and messages can be lost when the instance is replaced.
4. Render supplies `PORT`; the server binds to `0.0.0.0` and exposes `GET /health`.
5. Use the HTTPS URL provided by Render. Do not put secrets in frontend code. There are no database credentials or hardcoded signing keys; session tokens are random and stored in the database as SHA-256 hashes.

## Security and behavior notes

- Usernames are case-insensitively unique and restricted to 3–24 ASCII letters, numbers, `_` and `-`. Passwords are 8–128 characters and stored using per-account random salts with `crypto.scrypt`.
- Random bearer session tokens are persisted as hashes and expire after 30 days. The browser stores the token in local storage so refreshes can restore the session; protect access to the device and use HTTPS.
- Public room history and private messages are stored in SQLite. Private history is returned only to the authenticated account and the requested conversation partner; private events are sent only to those users' authenticated socket rooms.
- Profile pictures accept PNG, JPEG or WebP up to 500 KB and are stored as validated data URLs in the user's profile row.
- Calls are peer-to-peer WebRTC with authenticated signaling and Google's public STUN endpoint. Calls are one-to-one only. A TURN server is strongly recommended for restrictive networks; provide a TURN service and credentials by adapting the `ICE_SERVERS` configuration in `script.js`. STUN alone cannot guarantee connectivity. Calls require HTTPS in deployment (localhost is allowed for development). Screen share is a local preview in this version; it is not sent to the remote peer.
- Socket.IO signaling and app errors are surfaced; monitor server logs and use a persistent disk with backups for production. This starter has basic login/register rate limiting, not a complete edge/WAF or abuse-prevention solution.

## Verification status

This editor workspace does not provide a server runtime, dependency installation, browser sessions, or a second test client, so the integration checklist has **not been executed here**. In particular, confirm startup and `/health`, exercise registration/login/logout across refresh, verify persistence after restart with a persistent `DATA_DIR`, test public/private messaging with two accounts, and test calls from two browsers on HTTPS. Do not treat those behaviors as deployment-tested until you do.
