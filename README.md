# PulseMesh

> Real-time API health monitor with live latency tracking, automatic incident detection and email alerts.

PulseMesh is a full-stack MERN application. Add any HTTP/HTTPS endpoint and PulseMesh pings it on a schedule, records uptime and latency, and streams the results to your dashboard live over WebSockets. When an endpoint goes down or becomes slow, an incident is opened automatically and you are notified by email.

This project runs locally and is covered by an automated test suite.

<!-- Add a screenshot or GIF of the dashboard here:
![PulseMesh dashboard](docs/dashboard.png)
-->

---

## Features

- **Live dashboard**: latency charts and endpoint status update in real time through Socket.IO, with no page refresh.
- **Automatic incident detection**: an incident opens when an endpoint is down or exceeds its latency threshold, and resolves when it recovers.
- **Email alerts**: incident notifications sent through Resend.
- **Per-endpoint configuration**: custom check interval (5 to 3600 seconds) and latency threshold for every endpoint.
- **Multi-user accounts**: register and log in with JWT authentication. Each user sees only their own endpoints, incidents and live events (per-user Socket.IO rooms).
- **Synthetic test endpoint**: a built-in endpoint that can be switched between `normal`, `slow` and `down`, so you can demo alerting without breaking a real service.
- **SSRF protection**: because the server makes requests to user-supplied URLs, outgoing requests are filtered (details below).

---

## Tech Stack

| Layer    | Technology |
|----------|------------|
| Frontend | React 19, Vite, Recharts, Sonner, Socket.IO client |
| Backend  | Node.js, Express 5, Socket.IO, Mongoose |
| Database | MongoDB (Atlas or local) |
| Security | JWT, bcrypt, Helmet, Joi validation, custom SSRF filter |
| Email    | Resend |

---

## Security

- **SSRF filter** (`server/utils/ssrfFilter.js`): blocks loopback, private (RFC 1918), link-local and cloud-metadata addresses (such as `169.254.169.254`), plus multicast and reserved ranges, for both IPv4 and IPv6. It rejects non-HTTP(S) protocols and URLs containing embedded credentials, and re-validates every redirect.
- **Input validation**: all request bodies are validated with Joi.
- **Passwords** are hashed with bcrypt; API and Socket.IO connections require a valid JWT.
- **Helmet** sets secure HTTP headers.

---

## Testing

The server has an automated test suite covering:

- SSRF and IP filter unit tests (loopback, private ranges, metadata IP, IPv6, protocol and credential rejection)
- bcrypt hashing and JWT signing and verification
- API and database integration tests (register, login, endpoint CRUD, auth rejection, SSRF rejection through the API)
- Socket.IO authentication (rejects connections without a token, accepts a valid one)

Run it with the backend configured and MongoDB reachable:

```bash
npm test
```

---

## Project Structure

```
pulsemesh/
├── client/                  # React + Vite dashboard
│   └── src/
│       ├── App.jsx          # Login, dashboard and live socket listeners
│       └── App.css
├── server/
│   ├── models/              # Mongoose schemas (User, Endpoint, PingResult, Incident, Admin)
│   ├── services/
│   │   ├── pingService.js   # Scheduled ping engine and incident logic
│   │   └── mailer.js        # Email alerts (Resend)
│   ├── utils/
│   │   └── ssrfFilter.js    # SSRF protection
│   ├── index.js             # Express API and Socket.IO server
│   ├── test-suite.js        # Automated tests
│   └── .env.example
└── package.json             # Root scripts
```

---

## Running Locally

### Prerequisites

- Node.js 18 or newer
- A MongoDB database (a free MongoDB Atlas cluster works)

### 1. Install dependencies

```bash
npm run install:all
```

### 2. Configure environment variables

Create `server/.env` from `server/.env.example`:

```env
PORT=5001
MONGO_URI=mongodb+srv://<username>:<password>@cluster0.mongodb.net/pulsemesh
JWT_SECRET=choose_a_long_random_string
CLIENT_URL=http://localhost:5173

# Optional: email alerts via Resend
RESEND_API_KEY=
RESEND_FROM_EMAIL=PulseMesh Alerts <onboarding@resend.dev>
ALERT_EMAIL_TO=you@example.com

# Only set to true in development to allow monitoring local addresses
ALLOW_LOCAL_MONITORING=false
```

The client works without configuration in local development (it defaults to `http://localhost:5001`). To override it, create `client/.env` from `client/.env.example` and set `VITE_API_URL`.

### 3. Start the app

In two terminals:

```bash
# Terminal 1: backend
npm run dev:server

# Terminal 2: frontend
npm run dev:client
```

Open `http://localhost:5173`, register an account and add an endpoint.

### Trying the alerts

1. Add your own backend's synthetic endpoint as a monitored URL: `http://localhost:5001/api/synthetic-test`. Because it is a local address, set `ALLOW_LOCAL_MONITORING=true` in `server/.env` for this demo.
2. Switch the synthetic endpoint to `slow` or `down` (`POST /api/synthetic-test/mode` with `{ "mode": "down" }` and your JWT).
3. Watch the dashboard open an incident in real time, and check your inbox if email alerts are configured.

---

## API Overview

| Method | Route | Auth | Description |
|--------|-------|------|-------------|
| GET | `/api/health` | No | Server and database status |
| POST | `/api/register` | No | Create an account |
| POST | `/api/login` | No | Log in and receive a JWT |
| GET | `/api/endpoints` | Yes | List your endpoints |
| POST | `/api/endpoints` | Yes | Add an endpoint |
| DELETE | `/api/endpoints/:id` | Yes | Delete an endpoint and its data |
| GET | `/api/pings` | Yes | Recent ping results |
| GET | `/api/incidents` | Yes | Incident history |
| GET | `/api/synthetic-test` | No | Synthetic endpoint (normal, slow or down) |
| POST | `/api/synthetic-test/mode` | Yes | Change the synthetic endpoint mode |

---

## Roadmap

- Deploy the app online
- Slack and webhook notifications
- Uptime percentage and historical reports