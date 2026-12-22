import mongoose from "mongoose";

/**
 * Audit record of one administrator-approved storage cleanup (Phase 4).
 * Additive collection: nothing else reads or depends on it.
 */
const fileResultSchema = new mongoose.Schema(
  {
    fileName: { type: String, required: true },
    location: { type: String, enum: ["storage", "temporary"], required: true },
    category: { type: String, default: null },
    sizeBytes: { type: Number, default: 0 },
    // Only for skipped files: why the file was not deleted.
    reason: { type: String, default: null },
  },
  { _id: false },
);

const cleanupLogSchema = new mongoose.Schema(
  {
    performedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    performedByName: { type: String, default: "" },
    requestedCount: { type: Number, default: 0 },
    deleted: { type: [fileResultSchema], default: [] },
    skipped: { type: [fileResultSchema], default: [] },
    reclaimedBytes: { type: Number, default: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "storage_cleanups" },
);

cleanupLogSchema.index({ createdAt: -1 });

cleanupLogSchema.set("toJSON", {
  transform: (doc, ret) => {
    delete ret.__v;
    return ret;
  },
});

export default mongoose.model("StorageCleanupLog", cleanupLogSchema);
