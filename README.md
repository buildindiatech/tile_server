# Node.js + Express + Mongoose — Modular Boilerplate

Production-ready, module-based REST API starter with authentication, static
role-based access control (RBAC), file upload, and reusable utilities.

## Folder Structure

```
src/
├── config/            # env, db connection, app-wide constants
├── constants/          # roles.js (static RBAC roles)
├── middlewares/        # auth, rbac, error, validate, upload, rate-limit
├── utils/               # ApiError, ApiResponse, asyncHandler, logger, tokens, pagination
├── modules/
│   ├── auth/            # register, login, refresh, logout, change password
│   └── user/             # user model, profile, avatar upload, admin management
├── routes/              # aggregates all module routes
├── app.js               # express app + global middleware
└── server.js            # entrypoint, DB connect, graceful shutdown
```

### Why module-based?
Each feature (auth, user, and any future feature like `product` or `order`)
owns its own `model / service / controller / routes / validation` files.
This keeps features self-contained and easy to scale — adding a new module
means adding a new folder under `src/modules`, not touching existing code.

## Getting Started

```bash
npm install
cp .env.example .env   # then fill in real secrets
npm run dev            # nodemon
# or
npm start
```

Make sure MongoDB is running and `MONGO_URI` in `.env` points to it.

## What's included

**Common production middleware (already wired in `app.js`)**
- `helmet` — secure HTTP headers
- `cors` — configurable cross-origin access
- `express-mongo-sanitize` + `xss-clean` — NoSQL injection & XSS protection
- `compression` — gzip responses
- `morgan` — request logging (piped into winston)
- `express-rate-limit` — global + stricter auth-route limiter
- Centralized error handling (`errorConverter` + `errorHandler`)
- 404 handler

**Auth module** (`/api/v1/auth`)
- `POST /register`
- `POST /login`
- `POST /refresh-token`
- `POST /logout` (protected)
- `PATCH /change-password` (protected)

Uses short-lived JWT access tokens + long-lived refresh tokens (stored in
httpOnly cookie + DB for revocation).

**User module** (`/api/v1/users`)
- `GET /me` — current user
- `PATCH /me` — update own profile
- `POST /me/avatar` — file upload (multer)
- `GET /` — list users (admin/moderator only)
- `GET /:id` — get user by id (admin/moderator only)
- `PATCH /:id/role` — change a user's role (admin only)
- `PATCH /:id/deactivate` — deactivate a user (admin only)
- `DELETE /:id` — delete a user (admin only)

**Static RBAC** (`src/constants/roles.js`)
Roles: `admin`, `moderator`, `user`. Enforced via `authorize(...roles)`
middleware, used after `authenticate` on any route.

**File upload** (`src/middlewares/upload.middleware.js`)
Multer disk storage, mime-type whitelist, configurable size limit
(`MAX_FILE_UPLOAD_MB`), unique filenames, served statically from `/uploads`.

**Reusable utilities** (`src/utils`)
- `ApiError` — typed error class with status-code helpers
- `ApiResponse` — consistent success response shape
- `asyncHandler` — removes try/catch boilerplate in controllers
- `logger` — winston logger (console + file transports)
- `generateTokens` — JWT access/refresh token helpers
- `pagination` — `getPagination` / `buildMeta` for list endpoints

## Adding a new module
1. Create `src/modules/<name>/` with `<name>.model.js`, `.service.js`,
   `.controller.js`, `.validation.js`, `.routes.js`.
2. Register it in `src/routes/index.js`.
3. Reuse `authenticate`, `authorize(...ROLES)`, `validate(schema)`, and
   `asyncHandler` exactly as the `user` module does.
