# Ka-College

Random live video and text chat built for college and university students (18+) across Bukidnon.

## Stack

- **Backend:** Node.js, Express, Socket.IO, WebRTC signaling (`server.js`)
- **Auth & Moderation:** Supabase Auth (Google OAuth) + Postgres (`schema.sql`)
- **TURN / ICE:** Metered TURN API (`/ice-servers`)
- **Frontend:** Vanilla HTML/CSS/JS (`public/`) with 3D spatial background (`bg-3d.js`)

## Local Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create a `.env` file with:
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY` (or publishable key)
   - `SUPABASE_SERVICE_ROLE_KEY` (or secret key)
   - `METERED_DOMAIN`
   - `METERED_API_KEY`
   - `ALLOWED_ORIGINS` (e.g. `http://localhost:3000` locally, `https://ka-college.onrender.com` in production)
3. Run `schema.sql` in the Supabase SQL Editor to create `public.profiles`, `public.reports`, triggers, and RLS policies.
4. Start the server:
   ```bash
   npm start
   ```
5. Open `http://localhost:3000` (health check: `http://localhost:3000/health`).
