const mongoose = require('mongoose');

/* A customer's review, sent from the page behind the receipt's QR code (22 Dec 2026).
   ref is the id of the order the receipt was for; '' when the page was opened without one.
   One order gives one review. */
const reviewSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true },
    ref: { type: String, default: '' },
    stars: { type: Number, required: true, min: 1, max: 5 },
    tags: { type: [String], default: [] },
    text: { type: String, default: '' },
    name: { type: String, default: '' },
    phone: { type: String, default: '' },
    at: { type: Date, required: true },
  },
  { versionKey: false }
);

reviewSchema.index({ outlet: 1, at: -1 });
reviewSchema.index({ outlet: 1, ref: 1 }, { unique: true, partialFilterExpression: { ref: { $gt: '' } } });

module.exports = mongoose.model('PosReview', reviewSchema);
