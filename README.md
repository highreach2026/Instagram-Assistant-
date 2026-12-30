# Concierge: Instagram DM assistant

Answers customer DMs from your own knowledge base (**Ollama local LLM** or Claude), with keyword automations, business hours and human handoff.
Borrowed ideas: **ManyChat** (keyword + comment-to-DM automations), **SleekFlow** (shared inbox, bot/agent takeover), **Wati** (business hours, handoff messages).

```
ig-assistant/
├─ .env.example
├─ backend/src/
│  ├─ server.js     Express: Meta webhook + dashboard API + static frontend
│  ├─ flow.js       Decision logic: handoff > keyword rule > AI answer
│  ├─ ai.js         Prompt + HANDOFF handling using only retrieved context
│  ├─ llm.js        LLM provider layer (Ollama local model or Anthropic Claude)
│  ├─ knowledge.js  Retrieval over your knowledge entries
│  ├─ instagram.js  Send DM, private reply, webhook signature check
│  ├─ migrate.js    Idempotent Neon Postgres schema migration runner
│  └─ db.js         Neon Postgres (contacts, messages, knowledge, rules, settings)
├─ gateway/
│  ├─ server.js     Auth + queue gateway in front of local Ollama (port 11435)
│  ├─ setup-production.ps1  Windows host setup (GPU env vars + auto-start task)
│  └─ README.md     Two-machine & permanent tunnel setup guide
└─ frontend/index.html   Dashboard: Inbox, Knowledge, Automations, Settings
```

## Run it
1. Requires Node 24+ and [Ollama](https://ollama.com/) (`ollama pull qwen2.5:7b-instruct`). Copy `.env.example` to `.env` and set `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `ADMIN_TOKEN`, `LLM_PROVIDER=ollama`, `OLLAMA_MODEL=qwen2.5:7b-instruct` (or run `neon env pull` for Neon credentials).
2. `npm install && npm --prefix backend install && npm run db:migrate && npm start`, then open http://localhost:3000 and enter the admin token.
3. For Vercel production with a local GPU host, run `.\gateway\setup-production.ps1` on the Ollama machine and follow [gateway/README.md](gateway/README.md).
4. Add entries under **Knowledge** (services, prices, hours, policies). The bot never answers beyond them.

## Connect Instagram
1. Convert the account to Instagram **Professional** (Business or Creator).
2. At developers.facebook.com create an app and add **Instagram API with Instagram Login**.
3. Add the Instagram account as a tester, generate a token, put it in `IG_TOKEN`. Put the app secret in `IG_APP_SECRET`.
4. Expose your server over HTTPS (`ngrok http 3000` locally, or deploy). Set the webhook callback to `https://YOUR-HOST/webhook` and the verify token to your `IG_VERIFY_TOKEN`.
5. Subscribe to **messages** and **comments**. Permissions: `instagram_business_basic`, `instagram_business_manage_messages`, `instagram_business_manage_comments`.
6. DM your account to test. To serve the public, submit **App Review** and complete Business Verification (Meta requires it).

## Rules to respect
- Freeform replies work only within 24 hours of the customer's last message.
- Don't send promotional DMs to people who didn't contact you.
- Tell customers they are chatting with an automated assistant (add it to your first-reply automation).

## Before production
Put it behind HTTPS, rotate `ADMIN_TOKEN`, back up `data.db` (or move to Postgres), and rate-limit `/api`.

## Not included yet (next steps)
Broadcast templates, multi-agent accounts and assignment, analytics, embeddings retrieval, WhatsApp/Messenger channels, long-lived token refresh, Docker.
