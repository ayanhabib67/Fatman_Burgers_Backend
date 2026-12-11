const mongoose = require('mongoose');

/* The gas cylinders stand on a scale (ANYLOAD AN204) wired to a till's USB port (11 Dec 2026).
   The till reads the scale many times a second and sends one row per minute: the minute's
   median weight, its lowest and highest reading, how many readings, and the share of them the
   scale called stable. The analysis (how much gas a day, when it burns, when it is off) is
   worked out from these rows. Kept about 13 months. */
const gasMinuteSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true },
    t: { type: Date, required: true }, // the minute's start
    w: { type: Number, required: true }, // kg, median of the minute
    lo: { type: Number, default: null },
    hi: { type: Number, default: null },
    n: { type: Number, default: 0 },
    st: { type: Number, default: 1 }, // 0..1, readings the scale called stable
    by: { type: String, default: '', maxlength: 60 },
  },
  { versionKey: false }
);

gasMinuteSchema.index({ outlet: 1, t: 1 }, { unique: true });
gasMinuteSchema.index({ t: 1 }, { expireAfterSeconds: 400 * 24 * 3600 });

module.exports = mongoose.model('PosGasMinute', gasMinuteSchema);
