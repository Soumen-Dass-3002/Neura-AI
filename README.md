# Neura AI

React, Express and MongoDB with Groq streaming. Training files in model-service are independent of chat.

## Setup

Use Node 20.20 or newer. In backend/.env set MONGODB_URI, a private random JWT_SECRET and GROQ_API_KEY.
Use a [Groq key](https://console.groq.com/keys) from a free plan. Keep secrets on the backend.
Check [account limits](https://console.groq.com/settings/limits) before use.

Start each service in a separate terminal from the project root.

### Start Backend
```bash
cd backend
npm ci
npm run dev
```

### Start Frontend (new terminal)
```bash
cd frontend
npm ci
npm run dev
```

Visit http://localhost:3000 and sign in. The backend defaults to port 5000.
On Render set the same three secrets and deploy the backend alongside the Vercel frontend.
The frontend uses the rewrite in frontend/vercel.json unless VITE_API_URL is set.

## Chat

Easy uses GPT-OSS 20B (low), Moderate uses Qwen 3.8 27B (medium) and Deep Thinking uses GPT-OSS 120B (high).
Use Moderate for JPEG, PNG or WebP images. All modes accept text and code files.
Each request includes up to 20 previous text messages. Reattach files when their contents are needed again.
Quota errors stop generation. There is no paid fallback.
GET /api/model-health checks configuration only. Run `npm test` in backend for offline route tests.

## Experimental local model

The experimental checkpoints are separate from the Groq chat service. Evaluate their responses before using them for chat.
