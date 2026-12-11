const mongoose = require('mongoose');

const hrSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    timezone: { type: String, default: 'Asia/Karachi' },
    attendanceCutoffDay: { type: Number, default: 26, min: 2, max: 28 },
    employeeNumberSequence: { type: Number, default: 1000 },
    employeeNumberPrefix: { type: String, default: 'FB' },
    defaultLeaveEntitlement: { type: Number, default: 30 },
    arrivalGraceMinutes: { type: Number, default: 15 },
    earlyGraceMinutes: { type: Number, default: 5 },
    halfDayArrivalMinutes: { type: Number, default: 240 },
    shortStayMinutes: { type: Number, default: 180 },
    punchDedupeSeconds: { type: Number, default: 60 },
    checkoutConfirmMinutes: { type: Number, default: 30 },
    // order: a day's punches alternate in, out, in... by time (the gate machine's IN/OUT label is not
    // reliable: people punch once on arrival and it comes through as OUT). machine: trust the label.
    punchDirectionMode: { type: String, enum: ['order', 'machine'], default: 'order' },
    // Extension points (unused in slice 1)
    extensions: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, versionKey: false }
);

module.exports = mongoose.model('HrSettings', hrSettingsSchema);
