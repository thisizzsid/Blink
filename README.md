# Blink: random video and text chat

## Run it
1. Install Node.js 18 or newer.
2. `npm install`
3. `npm start`
4. Open http://localhost:3000 in two tabs to test.

## Firebase
- In Firebase Console, enable Email/Password and Anonymous under Authentication, and create a Firestore database.
- The browser config in `public/firebase.js` is public. The server uses `~/.config/blink/firebase-service-account.json` when it contains a service-account key. It also accepts `FIREBASE_SERVICE_ACCOUNT` (service-account JSON), `GOOGLE_APPLICATION_CREDENTIALS`, or the hosting provider's service identity. Never commit service-account credentials.
- Visitors can continue with Firebase Anonymous Authentication. Guest identity and saved friends/messages are tied to that browser's Firebase session; clearing browser data or moving to another device can make them inaccessible. Use Create account while signed in as a guest to link an email and password to the same identity and keep its data. Signing out of a guest session can also make it inaccessible.
- Video match preferences let users choose a gender and a preference for anyone, men, or women. Both users' preferences must allow a match; text matching ignores gender. Gender and preference are saved on the user's Firestore profile, used only by the server matcher, and never sent to chat partners.
- Create an account in Blink, find its UID in Firebase Authentication, then set `ADMIN_UIDS` to one or more comma-separated admin UIDs. The report dashboard is at `/admin.html`; it is server-authorized using this allowlist.
- Set `FIREBASE_PROJECT_ID` if the server is not using the configured `blink-50ee5` project.
- Firestore client reads and writes are denied by [firestore.rules](./firestore.rules); all persistent operations go through the authenticated server. Deploy the rules with `firebase deploy --only firestore:rules`.
- Friend requests and direct messages persist in Firestore; no automatic message expiry is configured. Reports contain a user-provided text reason and account IDs only; Blink does not capture video or screenshots. Admins review reports and decide whether to ban an account.
- The user-facing privacy notice is available at `/privacy.html`; it documents account/profile data, live-chat behavior, stored messages and reports, retention, and the privacy contact.

Example server environment (keep the service-account file outside the project):
```sh
export GOOGLE_APPLICATION_CREDENTIALS="/secure/path/firebase-service-account.json"
export FIREBASE_PROJECT_ID="blink-50ee5"
export ADMIN_UIDS="firebase-auth-uid"
npm start
```

## Video controls
- During video chat, choose a camera or 480p, 720p, or 1080p resolution; changes are applied to the live video track.
- Color filters affect only your local preview and are not sent to the other person. Background blur requires video segmentation and is not included.

## Put it online
- For a long-lived Node host (for example Render or Railway), run one instance unless `REDIS_URL` is configured; without Redis, the queue is kept in memory.
- For Vercel, `vercel.json` enables Fluid Compute and routes API and WebSocket traffic through one Node function. The function exports the HTTP server (not just the Express app), allowing Socket.IO to handle the WebSocket upgrade before authenticated Express API middleware. Create an Upstash Redis database and add its Redis protocol connection URL (`rediss://...`, not the REST URL) as `REDIS_URL` in Vercel Project Settings → Environment Variables. This URL is a secret; never commit it or paste it into chat.
- Add `FIREBASE_SERVICE_ACCOUNT` as a secret environment variable containing the Firebase Admin service-account JSON, and set `FIREBASE_PROJECT_ID` to the project ID. Do not set `GOOGLE_APPLICATION_CREDENTIALS` to a local file path on Vercel; the service-account JSON secret is used instead. Add the variables to Production and any Preview environment where chat should work, then redeploy. Configure `ADMIN_UIDS` and optional TURN variables as needed.
- The Vercel build runs `npm run build`, which copies the Socket.IO browser client from the installed package into `public/` so the static page does not depend on the WebSocket function to load `window.io`.
- Vercel supports WebSockets on Functions with Fluid Compute, but connections can still close when a function reaches its maximum duration or during deployments. The client makes up to five reconnect attempts; after those fail, refresh the page. Active random chats may need to be started again after reconnecting.
- Camera access needs HTTPS (localhost is the exception).
- For users on strict or mobile networks, add a TURN server: `TURN_URL`, `TURN_USER`, `TURN_PASS`. These are sent to browsers, so use short-lived credentials in production.

## Before opening to the public
- The 18+ checkbox is self-declared. Add real age checks.
- The report queue requires an administrator to review it; it is not a 24/7 emergency or moderation service.
- Publish terms, a privacy policy and a contact for complaints, and check the laws that apply where you operate.
