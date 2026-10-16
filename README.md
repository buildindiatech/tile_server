# Tile Server API

A modular REST API for uploading, managing, and serving map tiles from
[MBTiles](https://github.com/mapbox/mbtiles-spec) databases. The service stores
user and tileset records in MongoDB, keeps uploaded files on local disk, and
serves individual raster or vector tiles through public XYZ-style URLs.

## Key features

- Upload and validate `.mbtiles` databases
- Read tile metadata automatically, including zoom levels, bounds, center, and format
- Serve vector (`pbf`) and raster (`png`, `jpg`, `jpeg`, `webp`) tiles
- Search, filter, and paginate tilesets
- Replace MBTiles files and clean up superseded files automatically
- Activate or deactivate tilesets without deleting them
- JWT authentication with access and refresh tokens
- Role-based access control for `admin`, `moderator`, and `user`
- User profile, avatar, role, status, and account management
- Joi request validation and consistent API responses
- Centralized error handling and Winston request/application logging
- Security middleware for HTTP headers, CORS, NoSQL sanitization, and XSS protection
- Graceful shutdown and unexpected-error handling

## Technology stack

- Node.js 18+ with ES modules
- Express 4
- MongoDB and Mongoose
- `@mapbox/mbtiles` for MBTiles metadata and tile reads
- Multer for disk-based uploads
- JSON Web Tokens and bcrypt for authentication
- Joi for validation
- Winston and Morgan for logging

## Project modules

### Tile module

The main project module. It owns the MBTiles upload lifecycle, database records,
metadata extraction, listing/search, updates, deletion, and public tile serving.

Each tileset record includes:

- Project and tile names
- Original and generated filenames
- Public tile URL template
- Minimum and maximum zoom
- Geographic bounds and center
- Tile format and file size
- Vector layer names and fields (`vectorLayers`, for `pbf` tilesets)
- Uploader, status, and timestamps

Uploaded databases are stored under `uploads/mbtiles/`. Internal filesystem paths
are excluded from API responses. Invalid uploads are removed, replacing a file
removes the previous file, and deleting a tileset removes both its MongoDB record
and local MBTiles file.

### Authentication module

Supports registration, login, token refresh, logout, and password changes.
Passwords are hashed with bcrypt. Access tokens are returned in the response;
refresh tokens are stored in MongoDB and also set as HTTP-only cookies.

### User module

Supports self-service profile access and avatar uploads, plus role-protected user
administration. User lists support pagination, role filtering, and name/email search.

### Shared infrastructure

- `config` — environment configuration, MongoDB connection, and HTTP constants
- `middlewares` — authentication, RBAC, validation, uploads, errors, and optional rate limiting
- `utils` — MBTiles access, file handling, token helpers, pagination, logging, and API response helpers
- `routes` — mounts each feature module under the versioned API prefix

## Role permissions

| Capability | Public | User | Moderator | Admin |
| --- | :---: | :---: | :---: | :---: |
| API health check | Yes | Yes | Yes | Yes |
| List/view/serve tiles | Yes | Yes | Yes | Yes |
| Upload/update/delete tiles | No | No | Yes | Yes |
| View/update own profile | No | Yes | Yes | Yes |
| List/view users | No | No | Yes | Yes |
| Create users | No | No | No | Yes |
| Change roles/status or delete users | No | No | No | Yes |

## Project structure

```text
.
├── src/
│   ├── config/                 # Environment, database, and shared constants
│   ├── constants/              # Roles and role hierarchy
│   ├── middlewares/            # Auth, RBAC, validation, uploads, and errors
│   ├── modules/
│   │   ├── auth/               # Authentication controller/service/routes/validation
│   │   ├── tile/               # Tile model/repository/service/controller/routes
│   │   └── user/               # User model/service/controller/routes/validation
│   ├── routes/                 # API route aggregation
│   ├── utils/                  # Shared helpers
│   ├── app.js                  # Express configuration
│   └── server.js               # Database connection and server entry point
├── uploads/                    # Avatar and MBTiles storage (runtime data)
├── logs/                       # Winston log files (runtime data)
├── package.json
└── README.md
```

The codebase follows a feature-based architecture. Controllers handle HTTP,
services contain business logic, models define MongoDB documents, validation
files define request rules, and routes compose middleware with controllers. The
tile module also has a repository layer for database access.

## Requirements

- Node.js 18 or newer
- npm
- A running MongoDB instance

## Installation

```bash
git clone <repository-url>
cd tile_server
npm install
```

Create a `.env` file in the project root:

```env
NODE_ENV=development
PORT=5000
MONGO_URI=mongodb://127.0.0.1:27017/tile_server
PUBLIC_BASE_URL=http://localhost:5000

JWT_ACCESS_SECRET=replace-with-a-strong-access-secret
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_SECRET=replace-with-a-strong-refresh-secret
JWT_REFRESH_EXPIRES_IN=7d

UPLOAD_DIR=uploads
MAX_FILE_UPLOAD_MB=5
MAX_MBTILES_UPLOAD_MB=500

RATE_LIMIT_WINDOW_MIN=15
RATE_LIMIT_MAX_REQUESTS=100
```

`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, and `MONGO_URI` are mandatory when
`NODE_ENV=production`. Use different, high-entropy values for the two JWT secrets.

`PUBLIC_BASE_URL` is the public origin used to build absolute tile URLs in
TileJSON responses (for example `https://tile.thebi.tech`). Set it in production:
if it is missing, the URL is built from the request, which gives `http://` when
the server runs behind an HTTPS reverse proxy.

`CLIENT_URL` is recognized by the environment configuration, but CORS currently
uses the allowlist defined in `src/app.js`; update that list when adding a client origin.
Rate-limiter configuration is also available, although the limiter is not currently
mounted globally and its auth-route usage is commented out.

## Running the server

Development mode with automatic restart:

```bash
npm run dev
```

Production/start mode:

```bash
npm start
```

By default, the API is available at `http://localhost:5000/api/v1`.

Check that the server and database connection are working:

```bash
curl http://localhost:5000/api/v1
```

## API conventions

Successful JSON responses use this shape:

```json
{
  "success": true,
  "message": "Tiles fetched successfully",
  "data": {}
}
```

Errors use this shape:

```json
{
  "success": false,
  "message": "Validation failed",
  "errors": [
    {
      "field": "tileName",
      "message": "tileName is required"
    }
  ]
}
```

Send the access token on protected endpoints:

```http
Authorization: Bearer <access-token>
```

List endpoints use `page` and `limit`. The default page is `1`, the default page
size is `10`, and the maximum page size is `100`.

## API endpoints

All routes are prefixed with `/api/v1`.

### General

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| `GET` | `/` | Public | API health check |

### Authentication

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| `POST` | `/auth/register` | Public | Register a standard user |
| `POST` | `/auth/login` | Public | Log in and receive an access token |
| `POST` | `/auth/refresh-token` | Public | Rotate a refresh token and issue a new access token |
| `POST` | `/auth/logout` | Authenticated | Revoke the stored refresh token |
| `PATCH` | `/auth/change-password` | Authenticated | Change the current user's password |

Registration passwords must be at least eight characters and contain an uppercase
letter, a lowercase letter, and a number. The refresh endpoint currently expects
`refreshToken` in the JSON body.

### Tiles

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| `GET` | `/tiles` | Public | List tilesets |
| `GET` | `/tiles/:id` | Public | Get one tileset's metadata |
| `GET` | `/tiles/:id/tilejson.json` | Public | Get a TileJSON 3.0 document for map clients |
| `GET` | `/tiles/:id/:z/:x/:y.:format` | Public | Serve one tile |
| `POST` | `/tiles` | Admin, Moderator | Upload an MBTiles database |
| `PATCH` | `/tiles/:id` | Admin, Moderator | Update metadata and/or replace the database |
| `DELETE` | `/tiles/:id` | Admin, Moderator | Delete a tileset and its file |

Tile-list query parameters:

| Parameter | Description |
| --- | --- |
| `page` | Page number, starting at 1 |
| `limit` | Results per page, from 1 to 100 |
| `search` | Case-insensitive project/tile name search |
| `status` | `ACTIVE` or `INACTIVE` |

Uploads and file replacements use `multipart/form-data`. The file field must be
named `file`, the filename must end in `.mbtiles`, and the configured default size
limit is 500 MB.

Example upload:

```bash
curl -X POST http://localhost:5000/api/v1/tiles \
  -H "Authorization: Bearer <access-token>" \
  -F "projectName=City Map" \
  -F "tileName=Buildings" \
  -F "file=@./buildings.mbtiles"
```

The returned `tileUrl` is a template such as:

```text
/api/v1/tiles/64f000000000000000000000/{z}/{x}/{y}.pbf
```

Use real XYZ coordinates in place of `{z}`, `{x}`, and `{y}`. The extension must
match the format detected from the uploaded MBTiles metadata. Inactive tilesets
remain visible in metadata endpoints but their individual tiles are not served.

Tile responses carry the stored `Content-Type` and `Content-Encoding` (vector
tiles are usually gzip-compressed) and `Cache-Control: public, max-age=3600`.
A coordinate with no tile in the database returns `204 No Content`; sparse vector
tilesets omit empty tiles, so this is expected.

#### Previewing vector tiles in MapLibre GL

`/tiles/:id/tilejson.json` returns bare TileJSON (not the usual response
envelope) with absolute tile URLs, zoom range, bounds, center and, for `pbf`
tilesets, `vector_layers`. A style layer only draws when its `source-layer`
matches one of the `vector_layers` ids, so build layers from that list:

```js
const tileJsonUrl = `${API_ORIGIN}/api/v1/tiles/${id}/tilejson.json`;
const tileJson = await fetch(tileJsonUrl).then((res) => res.json());

map.addSource("preview", { type: "vector", url: tileJsonUrl });

for (const { id: layer } of tileJson.vector_layers) {
  map.addLayer({
    id: `${layer}-fill`, type: "fill", source: "preview", "source-layer": layer,
    filter: ["==", ["geometry-type"], "Polygon"],
    paint: { "fill-color": "#3b82f6", "fill-opacity": 0.4 },
  });
  map.addLayer({
    id: `${layer}-line`, type: "line", source: "preview", "source-layer": layer,
    filter: ["!=", ["geometry-type"], "Point"],
    paint: { "line-color": "#1d4ed8", "line-width": 1 },
  });
  map.addLayer({
    id: `${layer}-point`, type: "circle", source: "preview", "source-layer": layer,
    filter: ["==", ["geometry-type"], "Point"],
    paint: { "circle-radius": 4, "circle-color": "#ef4444" },
  });
}

const [west, south, east, north] = tileJson.bounds;
map.fitBounds([[west, south], [east, north]]);
```

### Users

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| `GET` | `/users/me` | Authenticated | Get the current user |
| `PATCH` | `/users/me` | Authenticated | Update current user's name/email |
| `POST` | `/users/me/avatar` | Authenticated | Upload an avatar |
| `POST` | `/users` | Admin | Create a user with a selected role |
| `GET` | `/users` | Admin, Moderator | List users |
| `GET` | `/users/:id` | Admin, Moderator | Get a user by ID |
| `PATCH` | `/users/:id/role` | Admin | Change a user's role |
| `PATCH` | `/users/:id/toggle` | Admin | Activate or deactivate a user |
| `DELETE` | `/users/:id` | Admin | Delete a user |

User-list query parameters include `page`, `limit`, `role`, and `search`. Avatar
uploads use `multipart/form-data` with the field name `avatar`. JPEG, PNG, WebP,
GIF, and PDF MIME types are accepted by the shared uploader, with a default 5 MB
limit. Uploaded files are publicly available under `/uploads/<filename>`.

## Security and operational behavior

- Helmet supplies common HTTP security headers.
- CORS allows credentials and only configured origins (requests without an origin are allowed).
- Request bodies are limited to 10 KB, excluding multipart uploads.
- MongoDB operator sanitization and XSS cleaning run on incoming data.
- Protected routes verify bearer tokens and reject inactive users.
- Role checks run after authentication on privileged routes.
- Refresh-token rotation allows the stored token to be revoked on logout or password change.
- Logs are written to the console, `logs/combined.log`, and `logs/error.log`.
- `SIGTERM`, uncaught exceptions, and unhandled rejections are handled by the server entry point.

## Extending the project

Add a feature under `src/modules/<feature>/` and keep its model, service,
controller, validation, and route definitions together. Register the router in
`src/routes/index.js`, then reuse `authenticate`, `authorize`, `validate`,
`asyncHandler`, `ApiResponse`, and `ApiError` to preserve the existing API style.

## Current development notes

- There is no automated test suite or test script in the current repository.
- Storage is local-disk based; multi-instance deployments need shared/object storage or sticky file placement.
- Rate-limiter middleware is implemented but must be mounted before it protects routes.
- The CORS allowlist is maintained directly in `src/app.js`.

## License

No license file is currently included in this repository.
