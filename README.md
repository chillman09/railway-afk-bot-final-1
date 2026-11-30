# 🤖 Aurora Bot — Multi-User Minecraft AFK Bot Control Panel

Aurora Bot is a control panel where each logged-in user manages their **own, isolated** Minecraft AFK bot
([mineflayer](https://github.com/PrismarineJS/mineflayer)): its own server connection, AuthMe login, chat log and saved
route. Nobody sees or controls anyone else's bot. Bots can run on the panel itself or on remote **node agents**.

---

### 🔐 How accounts work

- **Admin** — created in MongoDB on first boot from `ADMIN_USERNAME` / `ADMIN_PASSWORD` (bcrypt hash). The admin opens
  `/admin` to create users, bots, nodes and access codes.
- **Users** — created by the admin. Public sign-up is **off by default** (invite-only). The admin can switch
  **Open registration** on under *Access codes* in `/admin`; only then do `/register`, the "Create an account" link on
  the sign-in page and the registration API accept new accounts. Passwords are 6–128 characters.
- **Bots** — an account starts without a bot. A bot is added by the admin or by redeeming an access code on `/servers`.

---

### 🚀 Setup

```bash
npm install
cp .env.example .env     # then fill it in
npm start
```

Variables (see `.env.example`):

| Variable | Notes |
| --- | --- |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | Admin account. The panel refuses to start without a password. |
| `MONGODB_URI`, `MONGODB_DB` | MongoDB connection (users, sessions, bots, codes). |
| `SESSION_SECRET` | Signs session cookies. Required. |
| `DATA_ENCRYPTION_KEY` | 64 hex chars, AES-256-GCM key for the stored Minecraft passwords. **Required when `NODE_ENV=production`**; outside production the key is derived from `SESSION_SECRET`. Never change it afterwards. |
| `MC_PROXY` | Optional `socks5://[user:pass@]host:port`, used when a server rejects the IP for its connection limit. |
| `PORT`, `NODE_ENV` | Railway sets `PORT` for you. Use `NODE_ENV=production` when deployed (secure cookies, HSTS). |

Generate secrets with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

On Railway set these as **Service Variables**; everything is stored in MongoDB, so no volume is needed.

---

### 🌐 Remote nodes

Create a node in `/admin` → Nodes; the token is shown once. On the other machine:

```bash
PANEL_URL=https://your-panel.example.com NODE_TOKEN=ndk_... npm run start:node
```

The agent (`node-agent/agent.js`) connects to the panel's `/node` Socket.IO namespace, runs the bots assigned to it, forwards
their console/state events and config saves, and reports load, free memory and bot statuses every 10 seconds. Bots keep
running if the panel is unreachable. The live 3D view is only available for bots on the main node.

---

### 🧠 Bot features

- Auto login/register on AuthMe servers (only for real server prompts, once per connection; the password is never logged)
- Accepts teleport requests **only from players you list** in Server settings (or from everyone, if you switch that on)
- AFK movement that never digs or places blocks, with a watchdog that un-sticks the bot
- Replies to chat and whispers (`!help`, `!ping`, "hello"), rate-limited so it can't loop or spam
- Auto-reconnect with backoff; shows *Queued* while waiting for a connection slot on a busy host
- Saved routes with named checkpoints; optional live 3D view on Pro/Premium plans

---

### 🛡 Security notes

- Strict CSP and other headers via `helmet`; the 3D viewer iframe gets its own, looser policy.
- `/viewer` (HTTP and WebSocket) checks login, ownership, active plan and Pro/Premium on every request.
- Rate limits on sign-in, registration, redeem, chat and settings; deleting a user also deletes their sessions and closes their sockets.
- The server only talks to the Minecraft host you enter; consider restricting private/internal addresses if you let untrusted users create bots.

---

### 📜 License

Open-source, free to use, modify, and share.
