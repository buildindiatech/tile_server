import mongoose from "mongoose";

const TILE_STATUS = Object.freeze({
  ACTIVE: "ACTIVE",
  INACTIVE: "INACTIVE",
});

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
  },
  {
    timestamps: true,
  },
);

tileSchema.index({
  projectName: "text",
  tileName: "text",
});

tileSchema.set("toJSON", {
  transform: (doc, ret) => {
    delete ret.filePath;
    delete ret.__v;
    return ret;
  },
});

const Tile = mongoose.model("Tile", tileSchema);

Tile.STATUS = TILE_STATUS;

export default Tile;
