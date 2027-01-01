const mongoose = require('mongoose');

/* A rider's sign-in on one phone. Signing in on another phone ends the first. */
const riderSessionSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    rider: { type: String, required: true, index: true },
    seenAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);
riderSessionSchema.index({ seenAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

module.exports = mongoose.model('DeliveryRiderSession', riderSessionSchema);
