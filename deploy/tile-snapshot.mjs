#!/usr/bin/env node
// Read-only fingerprint of a deployment through its public URLs: for every listed tileset,
// the ID, format and SHA-256 of the tile at its stored center. Run before and after a
// deployment and compare with diff. Needs Node 18+; sends only GET requests.
//
//   node deploy/tile-snapshot.mjs https://tile.example.com > before.txt
//   node deploy/tile-snapshot.mjs https://tile.example.com > after.txt
//   diff before.txt after.txt && echo "identical"
//
// A cache-busting query string makes every tile come from the server, not a CDN copy.
import crypto from "node:crypto";

const base = (process.argv[2] || "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(base)) {
  console.error("Usage: node tile-snapshot.mjs https://tile.example.com");
  process.exit(2);
}

const bust = `snapshot=${Date.now()}`;
const getJson = async (url) => {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
};

const tiles = [];
for (let page = 1; ; page += 1) {
  const body = await getJson(`${base}/api/v1/tiles?page=${page}&limit=50`);
  const { tiles: items = [], meta = {} } = body.data ?? {};
  tiles.push(...items);
  if (!items.length || page >= (meta.totalPages ?? 1)) break;
}

const tileAt = (lon, lat, z) => {
  const n = 2 ** z;
  const x = Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
  const r = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
  const y = Math.min(n - 1, Math.max(0, Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n)));
  return { x, y };
};

const lines = [];
for (const t of tiles.sort((a, b) => String(a._id).localeCompare(String(b._id)))) {
  const minZ = Number.isInteger(t.minZoom) ? t.minZoom : 0;
  const maxZ = Number.isInteger(t.maxZoom) ? t.maxZoom : 14;
  const [lon = 0, lat = 0, cz = minZ] = Array.isArray(t.center) ? t.center : [];
  const z = Math.min(maxZ, Math.max(minZ, Math.round(cz)));
  const { x, y } = tileAt(lon, lat, z);
  const url = `${base}/api/v1/tiles/${t._id}/${z}/${x}/${y}.${t.format}?${bust}`;
  let result;
  try {
    const res = await fetch(url);
    const bytes = Buffer.from(await res.arrayBuffer());
    result = `${res.status} ${res.status === 200 ? crypto.createHash("sha256").update(bytes).digest("hex") : "-"}`;
  } catch (err) {
    result = `ERROR ${err.message}`;
  }
  lines.push(`${t._id} ${t.format} ${t.status ?? "-"} ${z}/${x}/${y} ${result}`);
}

console.log(lines.join("\n"));
console.error(`${lines.length} tilesets, ${lines.filter((l) => / 200 [0-9a-f]{64}$/.test(l)).length} tiles fingerprinted`);
