const mongoose = require('mongoose');

const journalSchema = new mongoose.Schema(
  {
    rev: { type: Number, required: true, unique: true },
    at: { type: Date, default: Date.now },
    outlet: { type: String, required: true, index: true },
    device: { type: String, default: '' },
    role: { type: String, default: '' },
    account: { type: String, default: '' }, // who, when signed in with their own email (1 Jan 2027)
    kind: { type: String, required: true },
    id: { type: String, required: true },
    u: { type: Number, required: true },
    data: { type: mongoose.Schema.Types.Mixed, required: true },
  },
  {
    timestamps: false,
    versionKey: false,
  }
);

journalSchema.index({ outlet: 1, rev: 1 });
/* the Activity page: newest first, and what a record was before a change */
journalSchema.index({ outlet: 1, at: -1, rev: -1 });
journalSchema.index({ outlet: 1, kind: 1, id: 1, rev: -1 });

module.exports = mongoose.model('PosJournal', journalSchema);
