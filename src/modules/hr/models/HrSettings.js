const mongoose = require('mongoose');

const hrSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    timezone: { type: String, default: 'Asia/Karachi' },
    // 1 = calendar month (1st to the last day); 26 would be 26th to 25th.
    attendanceCutoffDay: { type: Number, default: 1, min: 1, max: 28 },
    employeeNumberSequence: { type: Number, default: 1000 },
    employeeNumberPrefix: { type: String, default: 'FB' },
    defaultLeaveEntitlement: { type: Number, default: 30 },
    arrivalGraceMinutes: { type: Number, default: 15 },
    earlyGraceMinutes: { type: Number, default: 5 },
    halfDayArrivalMinutes: { type: Number, default: 240 },
    shortStayMinutes: { type: Number, default: 180 },
    punchDedupeSeconds: { type: Number, default: 60 },
    checkoutConfirmMinutes: { type: Number, default: 30 },
    // The gate machine's IN/OUT label is not reliable (people punch once on arrival and it comes
    // through as OUT), so it is not used by default.
    // shift: by the duty's clock: the first punch in the duty's first half is the check-in, the last
    //   in its second half the check-out; a missing one shows as missing. order: a day's punches
    //   alternate in, out, in... by time. machine: trust the label.
    punchDirectionMode: { type: String, enum: ['shift', 'order', 'machine'], default: 'shift' },
    // Punches this close together are one punch (people press twice: 16:00 and 16:02).
    duplicatePunchMinutes: { type: Number, default: 15, min: 1, max: 60 },
    // Someone checked in counts as inside until this long after the duty ends; after that, with no
    // check-out, the check-out is missing.
    insideAfterDutyEndMinutes: { type: Number, default: 120, min: 0, max: 600 },
    // Extension points (unused in slice 1)
    extensions: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, versionKey: false }
);

module.exports = mongoose.model('HrSettings', hrSettingsSchema);
