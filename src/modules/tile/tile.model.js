import mongoose from "mongoose";

const TILE_STATUS = Object.freeze({
  ACTIVE: "ACTIVE",
  INACTIVE: "INACTIVE",
});

const WEBP_STATUS = Object.freeze({
  NOT_GENERATED: "NOT_GENERATED",
  QUEUED: "QUEUED",
  PROCESSING: "PROCESSING",
  READY: "READY",
  FAILED: "FAILED",
});

const WEBP_QUALITY = Object.freeze(["lossless", "q90", "q80"]);

/**
 * Optional WebP version of a PNG tileset (Phase 3). The document doubles as the
 * persistent conversion queue entry: QUEUED -> PROCESSING -> READY | FAILED.
 * Existing records have no `webp` field and read as NOT_GENERATED.
 */
const webpSchema = new mongoose.Schema(
  {
    status: { type: String, enum: Object.values(WEBP_STATUS), default: WEBP_STATUS.NOT_GENERATED },
    quality: { type: String, enum: WEBP_QUALITY, default: "lossless" },
    // Name of the generated file in uploads/mbtiles (path is derived, never stored).
    fileName: { type: String, default: null },
    // Source file the job was started for / the ready file was made from.
    sourceFileName: { type: String, default: null },
    // Random per-job token: a job may only publish if its token is still current.
    jobToken: { type: String, default: null },
    heartbeatAt: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    progress: { type: Number, default: 0 },
    processedTiles: { type: Number, default: 0 },
    totalTiles: { type: Number, default: 0 },
    // Sizes in bytes: of the source tile images and of the WebP images (and the WebP file).
    originalBytes: { type: Number, default: 0 },
    convertedBytes: { type: Number, default: 0 },
    fileSize: { type: Number, default: 0 },
    savingsPercent: { type: Number, default: 0 },
    queuedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    durationMs: { type: Number, default: 0 },
    // Safe, user-facing message only (details go to the server log).
    error: { type: String, default: null },
  },
  { _id: false },
);

const tileSchema = new mongoose.Schema(
  {
    projectName: {
      type: String,
      required: [true, "Project name is required"],
      trim: true,
      maxlength: 150,
    },

    tileName: {
      type: String,
      required: [true, "Tile name is required"],
      trim: true,
      maxlength: 150,
    },

    originalFileName: {
      type: String,
      required: true,
    },

    fileName: {
      type: String,
      required: true,
    },

    // Absolute/local storage path — internal detail, never sent to clients.
    filePath: {
      type: String,
      required: true,
      select: false,
    },

    tileUrl: {
      type: String,
      required: true,
    },

    minZoom: {
      type: Number,
      default: 0,
    },

    maxZoom: {
      type: Number,
      default: 22,
    },

    bounds: {
      type: [Number],
      default: [],
    },

    center: {
      type: [Number],
      default: [],
    },

    format: {
      type: String,
      enum: ["pbf", "png", "jpg", "jpeg", "webp"],
      default: "pbf",
    },

    // Layer names and fields inside vector (pbf) tiles; use as MapLibre `source-layer`.
    vectorLayers: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },

    fileSize: {
      type: Number,
      required: true,
    },

    // Recoverable problems found when the current file was validated (dashboard only).
    validationWarnings: {
      type: [String],
      default: [],
    },

    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    status: {
      type: String,
      enum: Object.values(TILE_STATUS),
      default: TILE_STATUS.ACTIVE,
    },

    webp: {
      type: webpSchema,
      default: () => ({}),
    },
  },
  {
    timestamps: true,
  },
);

// Conversion queue lookups (oldest queued job first).
tileSchema.index({ "webp.status": 1, "webp.queuedAt": 1 });

tileSchema.index({
  projectName: "text",
  tileName: "text",
});

tileSchema.set("toJSON", {
  transform: (doc, ret) => {
    delete ret.filePath;
    delete ret.__v;

    if (ret.webp) {
      // A WebP file made from the current source file can be served (.webp URL).
      ret.webp.available = Boolean(ret.webp.fileName && ret.webp.sourceFileName === ret.fileName);
      // Internal job bookkeeping is never sent to clients.
      delete ret.webp.jobToken;
      delete ret.webp.heartbeatAt;
      delete ret.webp.fileName;
      delete ret.webp.sourceFileName;
    }

    return ret;
  },
});

const Tile = mongoose.model("Tile", tileSchema);

Tile.STATUS = TILE_STATUS;
Tile.WEBP_STATUS = WEBP_STATUS;
Tile.WEBP_QUALITY = WEBP_QUALITY;

export default Tile;
