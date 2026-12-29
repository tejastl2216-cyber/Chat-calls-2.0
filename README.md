# Chat-calls 2.0

A responsive dark-themed real-time chat app with accounts, rooms, chat history, online presence, and a basic video-call interface.

## Run locally
1. Install Node.js 18 or newer.
2. Run `npm install`.
3. Run `npm start`.
4. Open `http://localhost:10000`.

## Deploy on Render
- Create a Web Service from this repository.
- Runtime: Node.
- Build command: `npm install`
- Start command: `npm start`
- Render supplies `PORT` automatically.

## Important notes
- The app stores accounts and room history in `data.json`. On Render, local filesystem data may be lost on redeploy/restart unless a persistent disk is attached. For a production service, move this data to a managed database.
- Account sessions are held in server memory and are cleared when the service restarts.
- The video-call controls request camera/microphone and screen-share permissions. This starter includes the UI and signaling relay, but multi-person WebRTC negotiation/TURN configuration still needs to be completed and tested before relying on calls.
- Use HTTPS in production. Do not share passwords or personal information in chat.
