# DevMeet
## Run on your computer
1. Install Node.js (LTS) from nodejs.org.
2. In this folder: `npm install`, then `npm start`.
3. Open http://localhost:3000. Use a second (private) window for a second user.

## Put it online
Use a Node host with HTTPS, WebSockets and a persistent disk. Build: `npm install`. Start: `npm start`.

## Before many real users
- Move data.json to a real database.
- Add a TURN server, or calls will fail on some networks.
- Add password reset, moderation and saved sessions (logins end when the server restarts).
