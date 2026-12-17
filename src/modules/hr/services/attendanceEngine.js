const Punch = require('../models/Punch');
const AttendanceDay = require('../models/AttendanceDay');
const AttendanceMovement = require('../models/AttendanceMovement');
const ProcessLock = require('../models/ProcessLock');
const Employee = require('../models/Employee');
const Holiday = require('../models/Holiday');
const { getSettings } = require('./settings.service');
const {
  toLocalParts,
  toLocalDateString,
  offsetMsFor,
  ymdCompare,
} = require('../utils/time');

const ENGINE_VERSION = 2;
const pad = (n) => String(n).padStart(2, '0');

const parseHm = (hm) => {
  const [h, m] = String(hm || '00:00').split(':').map(Number);
  return h * 60 + m;
};

const hmFromParts = (p) => `${pad(p.hour)}:${pad(p.minute)}`;

const localDateTimeToUtc = (ymd, hm, timezone) => {
  const [y, mo, d] = ymd.split('-').map(Number);
  const [h, mi] = String(hm).split(':').map(Number);
  // construct as if UTC then subtract zone offset
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, 0);
  return new Date(asUtc - offsetMsFor(timezone));
};

const addDaysYmd = (ymd, days) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
};

const weekdayOfYmd = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};

const dutyWindowForEmployee = (employee, workDate) => {
  const hist = (employee.dutyHistory || []).find(
    (w) =>
      ymdCompare(workDate, w.fromDate) >= 0 &&
      (!w.toDate || ymdCompare(workDate, w.toDate) < 0)
  );
  const roster = (employee.weeklyRoster || []).find(
    (r) => Number(r.weekday) === weekdayOfYmd(workDate)
  );
  if (hist) {
    // The duty times come from the history; the weekly off still counts (as the HR portal shows it).
    const workingDays = employee.shift?.workingDays || [1, 2, 3, 4, 5, 6];
    const off = roster ? Boolean(roster.off) : !workingDays.includes(weekdayOfYmd(workDate));
    return {
      dutyStart: hist.start,
      dutyEnd: hist.end,
      shiftName: employee.shift?.name || 'Duty',
      type: off ? 'off' : hist.end <= hist.start ? 'night' : 'general',
      ...(off ? { offDay: true } : {}),
    };
  }

  if (roster?.off) {
    return {
      dutyStart: employee.dutyStart || '09:00',
      dutyEnd: employee.dutyEnd || '17:00',
      shiftName: employee.shift?.name || 'Duty',
      type: 'off',
      offDay: true,
    };
  }
  if (roster?.start && roster?.end) {
    return {
      dutyStart: roster.start,
      dutyEnd: roster.end,
      shiftName: employee.shift?.name || 'Custom',
      type: roster.end <= roster.start ? 'night' : 'general',
    };
  }

  const start = employee.dutyStart || employee.shift?.dutyStart || '09:00';
  const end = employee.dutyEnd || employee.shift?.dutyEnd || '17:00';
  const workingDays = employee.shift?.workingDays || [1, 2, 3, 4, 5, 6];
  const wd = weekdayOfYmd(workDate);
  if (!workingDays.includes(wd)) {
    return {
      dutyStart: start,
      dutyEnd: end,
      shiftName: employee.shift?.name || 'General Day',
      type: 'off',
      offDay: true,
    };
  }
  return {
    dutyStart: start,
    dutyEnd: end,
    shiftName: employee.shift?.name || 'General Day',
    type: end <= start ? 'night' : employee.shift?.type || 'general',
  };
};

const lunchWindow = (workDate) => {
  const wd = weekdayOfYmd(workDate);
  // Fri 13:00–14:30, else Mon–Thu & Sat 13:00–14:00
  if (wd === 5) return { start: 13 * 60, end: 14 * 60 + 30 };
  return { start: 13 * 60, end: 14 * 60 };
};

/* Each work day owns a 24-hour window around its duty: from 6 hours before the duty starts to
   18 hours after. For a 16:00–02:00 night duty that is 10:00 to 10:00 the next morning, so a
   check-out at 02:30 or 03:30, after the date has changed, still belongs to the night it started,
   and every punch falls in exactly one day. */
const WINDOW_BEFORE_START_MIN = 6 * 60;
const WINDOW_AFTER_START_MIN = 18 * 60;
/* Two arrivals (or two leavings) this far apart: the later arrival was really an early leaving
   (or the earlier leaving a late arrival). */
const SPLIT_MIN = 120;

const dayTimes = (employee, workDate, tz) => {
  const duty = dutyWindowForEmployee(employee, workDate);
  const crossesMidnight = duty.dutyEnd <= duty.dutyStart;
  const shiftStartUtc = localDateTimeToUtc(workDate, duty.dutyStart, tz);
  const shiftEndUtc = localDateTimeToUtc(
    crossesMidnight ? addDaysYmd(workDate, 1) : workDate,
    duty.dutyEnd,
    tz
  );
  return {
    duty,
    crossesMidnight,
    shiftStartUtc,
    shiftEndUtc,
    windowStart: new Date(shiftStartUtc.getTime() - WINDOW_BEFORE_START_MIN * 60000),
    windowEnd: new Date(shiftStartUtc.getTime() + WINDOW_AFTER_START_MIN * 60000),
  };
};

/**
 * 'shift' mode: reads a day's punches by the duty's clock instead of the machine's IN/OUT label.
 * - Punches a few minutes apart are one punch (people press twice: 16:00 and 16:02 is one check-in).
 * - A punch in the first half of the duty is an arrival, one in the second half a leaving.
 * - The first arrival is the check-in and the last leaving the check-out, so a missing check-out
 *   (or check-in) shows as missing instead of the wrong punch being paired up.
 * Punches in between come back as `middle` (stepping out and back in).
 */
const readShiftPunches = (punches, times, duplicateMinutes = 15) => {
  const clusters = [];
  for (const p of punches) {
    const t = new Date(p.eventTimeUtc).getTime();
    const last = clusters[clusters.length - 1];
    if (last && t - last.startMs < duplicateMinutes * 60000) {
      last.lastPunch = p;
      continue;
    }
    clusters.push({ startMs: t, firstPunch: p, lastPunch: p });
  }
  const mid = (times.shiftStartUtc.getTime() + times.shiftEndUtc.getTime()) / 2;
  const arrivals = clusters.filter((c) => c.startMs < mid);
  const leavings = clusters.filter((c) => c.startMs >= mid);
  let inC = arrivals[0] || null;
  let outC = leavings[leavings.length - 1] || null;
  const splitMs = SPLIT_MIN * 60000;
  if (!outC && arrivals.length > 1 && arrivals[arrivals.length - 1].startMs - inC.startMs >= splitMs) {
    outC = arrivals[arrivals.length - 1];
  }
  if (!inC && leavings.length > 1 && outC.startMs - leavings[0].startMs >= splitMs) {
    inC = leavings[0];
  }
  const middle = clusters
    .filter(
      (c) =>
        c !== inC &&
        c !== outC &&
        (!inC || c.startMs > inC.startMs) &&
        (!outC || c.startMs < outC.startMs)
    )
    .map((c) => c.firstPunch);
  return {
    inPunch: inC ? inC.firstPunch : null,
    outPunch: outC ? outC.lastPunch : null,
    middle,
    duplicates: punches.length - clusters.length,
  };
};

const dedupePunches = (punches, dedupeSeconds) => {
  const sorted = [...punches].sort(
    (a, b) => new Date(a.eventTimeUtc) - new Date(b.eventTimeUtc)
  );
  const out = [];
  for (const p of sorted) {
    const prev = out[out.length - 1];
    if (
      prev &&
      Math.abs(new Date(p.eventTimeUtc) - new Date(prev.eventTimeUtc)) <
        dedupeSeconds * 1000
    ) {
      continue;
    }
    out.push(p);
  }
  return out;
};

const pairSessions = (punches, mode = 'machine') => {
  const sessions = [];
  let openIn = null;
  let inside = false;
  for (const p of punches) {
    // 'order': the first punch of the day is the arrival, the next the leaving, and so on
    let dir = mode === 'order' ? null : p.direction;
    if (!dir) dir = inside ? 'OUT' : 'IN';
    if (dir === 'IN') {
      if (!inside) {
        openIn = p;
        inside = true;
      }
      // second IN while inside ignored for pairing start
    } else if (dir === 'OUT') {
      if (inside && openIn) {
        sessions.push({ inPunch: openIn, outPunch: p });
        openIn = null;
        inside = false;
      }
    }
  }
  if (inside && openIn) {
    sessions.push({ inPunch: openIn, outPunch: null, open: true });
  }
  return sessions;
};

const acquireLock = async (key, owner) => {
  try {
    await ProcessLock.create({ key, owner, lockedAt: new Date() });
    return true;
  } catch (err) {
    if (err.code === 11000) {
      const existing = await ProcessLock.findOne({ key }).lean();
      // stale lock > 2 minutes
      if (existing && Date.now() - new Date(existing.lockedAt).getTime() > 120000) {
        await ProcessLock.deleteOne({ key });
        return acquireLock(key, owner);
      }
      return false;
    }
    throw err;
  }
};

const releaseLock = async (key) => {
  await ProcessLock.deleteOne({ key });
};

/**
 * Rebuild one attendance day from punches.
 */
const rebuildDay = async (employeeId, workDate, { force = false } = {}) => {
  const settings = await getSettings();
  const tz = settings.timezone || 'Asia/Karachi';
  const lockKey = `${employeeId}:${workDate}`;
  const got = await acquireLock(lockKey, `engine-${process.pid}`);
  if (!got) return { skipped: true, reason: 'locked' };

  try {
    const employee = await Employee.findById(employeeId).populate('shift');
    if (!employee || employee.deletedAt) {
      return { skipped: true, reason: 'missing_employee' };
    }
    if (employee.status !== 'active' && !force) {
      // keep old rows; do not create new processing for inactive
      const existing = await AttendanceDay.findOne({ employee: employeeId, workDate });
      return { skipped: true, reason: 'inactive', day: existing };
    }

    const existingDay = await AttendanceDay.findOne({ employee: employeeId, workDate });
    if (existingDay?.correctionApplied && !force) {
      // corrections survive reprocess of punches — leave applied status intact later
    }

    // A night duty crosses midnight on an off day too: someone who works it still leaves after midnight.
    const times = dayTimes(employee, workDate, tz);
    const { duty, crossesMidnight, shiftStartUtc, shiftEndUtc, windowEnd } = times;

    const punches = await Punch.find({
      employee: employeeId,
      eventTimeUtc: { $gte: times.windowStart, $lt: windowEnd },
      ingestStatus: { $in: ['pending', 'processed'] },
    }).sort({ eventTimeUtc: 1 });

    const clean = dedupePunches(punches, settings.punchDedupeSeconds || 60);
    const mode = settings.punchDirectionMode || 'shift';
    const now = Date.now();
    let firstIn = null;
    let lastOut = null;
    let noLeavingYet = true;
    const movementPairs = [];

    if (mode === 'shift') {
      const read = readShiftPunches(clean, times, settings.duplicatePunchMinutes ?? 15);
      firstIn = read.inPunch;
      lastOut = read.outPunch;
      noLeavingYet = !lastOut;
      for (let i = 0; i + 1 < read.middle.length; i += 2) {
        movementPairs.push({ outPunch: read.middle[i], inPunch: read.middle[i + 1] });
      }
    } else {
      const sessions = pairSessions(clean, mode);

      // Confirm OUT only after 30 minutes with no return
      const confirmMs = (settings.checkoutConfirmMinutes || 30) * 60 * 1000;
      const confirmedSessions = [];
      for (let i = 0; i < sessions.length; i += 1) {
        const s = sessions[i];
        if (s.open || !s.outPunch) {
          confirmedSessions.push(s);
          continue;
        }
        const outAt = new Date(s.outPunch.eventTimeUtc).getTime();
        const nextIn = sessions[i + 1]?.inPunch
          ? new Date(sessions[i + 1].inPunch.eventTimeUtc).getTime()
          : null;
        if (nextIn && nextIn - outAt < confirmMs) {
          // short step-out: movement, day stays open — merge with next
          confirmedSessions.push({
            inPunch: s.inPunch,
            outPunch: null,
            open: true,
            provisionalOut: s.outPunch,
            returnIn: sessions[i + 1].inPunch,
          });
          // skip next session's IN as already consumed
          sessions[i + 1] = {
            ...sessions[i + 1],
            consumed: true,
          };
          continue;
        }
        if (now - outAt < confirmMs && !nextIn) {
          confirmedSessions.push({ ...s, pendingConfirm: true });
        } else {
          confirmedSessions.push(s);
        }
      }

      const usable = confirmedSessions.filter((s) => !s.consumed);
      firstIn = usable.find((s) => s.inPunch)?.inPunch || null;
      for (let i = usable.length - 1; i >= 0; i -= 1) {
        if (usable[i].outPunch && !usable[i].pendingConfirm && !usable[i].open) {
          lastOut = usable[i].outPunch;
          break;
        }
      }
      noLeavingYet = !lastOut || usable.some((s) => s.open || s.pendingConfirm);
      for (const s of usable) {
        if (s.provisionalOut && s.returnIn) {
          movementPairs.push({ outPunch: s.provisionalOut, inPunch: s.returnIn });
        }
      }
    }

    // Movements (preserve manual overrides)
    const oldManual = await AttendanceMovement.find({
      employee: employeeId,
      workDate,
      manualOverride: true,
    }).lean();
    await AttendanceMovement.deleteMany({
      employee: employeeId,
      workDate,
      manualOverride: { $ne: true },
    });

    let movementCount = oldManual.length;
    let lunchExceeded = false;
    for (const { outPunch, inPunch } of movementPairs) {
      const outParts = toLocalParts(new Date(outPunch.eventTimeUtc), tz);
      const inParts = toLocalParts(new Date(inPunch.eventTimeUtc), tz);
      const outMin = outParts.hour * 60 + outParts.minute;
      const inMin = inParts.hour * 60 + inParts.minute;
      const lunch = lunchWindow(workDate);
      const grace = 15;
      let type = 'office_exit';
      if (outMin >= lunch.start && outMin <= lunch.end + grace) {
        if (inMin <= lunch.end + grace) type = 'lunch';
        else {
          type = 'lunch_exceeded';
          lunchExceeded = true;
        }
      }
      const minutes = Math.max(
        0,
        Math.round((new Date(inPunch.eventTimeUtc) - new Date(outPunch.eventTimeUtc)) / 60000)
      );
      await AttendanceMovement.create({
        employee: employeeId,
        workDate,
        type,
        outAt: outPunch.eventTimeUtc,
        inAt: inPunch.eventTimeUtc,
        minutes,
      });
      movementCount += 1;
    }

    const holiday = await Holiday.findOne({ date: workDate, active: true }).lean().catch(() => null);

    let status = 'Open';
    let lateMinutes = 0;
    let earlyMinutes = 0;
    let remark = '';
    let currentlyInside = false;
    let timeIn = null;
    let timeOut = null;
    let timeInAt = null;
    let timeOutAt = null;

    if ((duty.offDay || holiday) && !firstIn && !lastOut) {
      status = holiday ? 'Public-holiday' : 'Weekend';
    }

    // Late and early are measured on the clock, not by time of day, so they stay right across midnight.
    if (firstIn) {
      timeInAt = new Date(firstIn.eventTimeUtc);
      timeIn = hmFromParts(toLocalParts(timeInAt, tz));
      const lateBy = Math.round((timeInAt - shiftStartUtc) / 60000);
      const grace = settings.arrivalGraceMinutes ?? 15;
      const halfThreshold = settings.halfDayArrivalMinutes ?? 240;
      lateMinutes = Math.max(0, lateBy);
      if (lateMinutes > grace) {
        status = 'Late';
      } else {
        status = 'Present';
        lateMinutes = 0;
      }
      if (lateBy >= halfThreshold) {
        status = 'Half-day';
      }
    }

    if (lastOut) {
      timeOutAt = new Date(lastOut.eventTimeUtc);
      timeOut = hmFromParts(toLocalParts(timeOutAt, tz));
      const earlyGrace = settings.earlyGraceMinutes ?? 5;
      earlyMinutes = Math.max(0, Math.round((shiftEndUtc - timeOutAt) / 60000));
      if (!firstIn) {
        // Left (the check-out is there) but the check-in never came through.
        status = 'Missing Check-In';
        if (earlyMinutes < earlyGrace) earlyMinutes = 0;
      } else if (earlyMinutes > 60) {
        status = 'Half-day';
      } else if (earlyMinutes >= earlyGrace) {
        // grace 5 ⇒ 16:55 early, 16:56 ok
        if (status === 'Present' || status === 'Late') status = 'Early-departure';
      } else {
        earlyMinutes = 0;
      }
    }

    // Checked in, no leaving yet: inside until a while after the duty ends (people leave at 02:30 or
    // 03:00 on a duty ending 02:00), then the check-out counts as missing. A check-out that comes
    // later, still inside the day's window, fixes the day.
    if (firstIn && noLeavingYet) {
      const insideUntil = Math.min(
        shiftEndUtc.getTime() + (settings.insideAfterDutyEndMinutes ?? 120) * 60000,
        windowEnd.getTime()
      );
      if (now < insideUntil) {
        currentlyInside = true;
      } else if (!lastOut) {
        status = 'Missing Check-Out';
      }
    }

    // Absent: no punch at all on a working day by 90 minutes after the duty ends
    if (!firstIn && !lastOut && !duty.offDay && !holiday) {
      const absentAfter = shiftEndUtc.getTime() + 90 * 60 * 1000;
      status = now >= absentAfter ? 'Absent' : 'Open';
    }

    // Short-stay rule
    const dutyLen = (() => {
      let a = parseHm(duty.dutyStart);
      let b = parseHm(duty.dutyEnd);
      if (b <= a) b += 24 * 60;
      return b - a;
    })();
    if (
      firstIn &&
      lastOut &&
      dutyLen >= 8 * 60 &&
      !currentlyInside &&
      status !== 'Absent'
    ) {
      const spanMin = Math.round((timeOutAt - timeInAt) / 60000);
      if (spanMin < (settings.shortStayMinutes || 180)) {
        status = 'Absent';
        remark =
          'Marked absent because check-in to check-out was under 3 hours.';
      }
    }

    if (lunchExceeded && (status === 'Present' || status === 'Late')) {
      remark = [remark, 'Lunch exceeded'].filter(Boolean).join(' · ');
    }

    // Preserve leave / correction overlays from existing day
    if (existingDay?.leaveApplied && !force) {
      status = existingDay.status;
      remark = existingDay.remark || remark;
    }
    if (existingDay?.correctionApplied && !force) {
      status = existingDay.status;
      timeIn = existingDay.timeIn || timeIn;
      timeOut = existingDay.timeOut || timeOut;
      timeInAt = existingDay.timeInAt || timeInAt;
      timeOutAt = existingDay.timeOutAt || timeOutAt;
      lateMinutes = existingDay.lateMinutes;
      earlyMinutes = existingDay.earlyMinutes;
      remark = existingDay.remark || remark;
    }

    // Open = still waiting on the clock (someone inside, or a duty not started yet): the worker looks
    // at open days again until they close, so they never get stuck as "inside".
    const processingState = currentlyInside || status === 'Open' ? 'open' : 'closed';

    const grossMinutesInside =
      timeInAt && timeOutAt
        ? Math.max(0, Math.round((timeOutAt - timeInAt) / 60000))
        : 0;

    const day = await AttendanceDay.findOneAndUpdate(
      { employee: employeeId, workDate },
      {
        $set: {
          status,
          timeIn,
          timeOut,
          timeInAt,
          timeOutAt,
          source: clean.some((p) => p.source === 'manual')
            ? clean.every((p) => p.source === 'manual')
              ? 'manual'
              : 'hybrid'
            : 'device',
          lateMinutes,
          earlyMinutes,
          grossMinutesInside,
          workingMinutes: grossMinutesInside,
          movementCount,
          overtimeMinutes: 0,
          overtimeHoursComplete: 0,
          remark,
          shiftSnapshot: {
            name: duty.shiftName,
            dutyStart: duty.dutyStart,
            dutyEnd: duty.dutyEnd,
            shiftType: duty.type,
            crossesMidnight,
          },
          processingState,
          currentlyInside,
          engineVersion: ENGINE_VERSION,
          leaveApplied: existingDay?.leaveApplied || false,
          correctionApplied: existingDay?.correctionApplied || false,
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    // Every punch in the window has now been looked at, the duplicates dropped above included.
    await Punch.updateMany(
      { _id: { $in: punches.map((p) => p._id) }, ingestStatus: 'pending' },
      { $set: { ingestStatus: 'processed' } }
    );

    return { day, rebuilt: true };
  } finally {
    await releaseLock(lockKey);
  }
};

/* The work day whose window holds the punch: a 02:30 check-out on a 16:00–02:00 duty belongs to
   the night before. */
const resolveWorkDateForPunch = (punch, employee, timezone) => {
  const at = new Date(punch.eventTimeUtc);
  const local = toLocalDateString(at, timezone);
  // Every punch carries its own date as a hint; one that differs was set on purpose (a manual punch).
  if (punch.workDateHint && punch.workDateHint !== local) return punch.workDateHint;
  const t = at.getTime();
  for (const d of [local, addDaysYmd(local, -1), addDaysYmd(local, 1)]) {
    const w = dayTimes(employee, d, timezone);
    if (t >= w.windowStart.getTime() && t < w.windowEnd.getTime()) return d;
  }
  return local;
};

const processPendingPunches = async ({ limit = 200 } = {}) => {
  const settings = await getSettings();
  const tz = settings.timezone || 'Asia/Karachi';
  const pending = await Punch.find({
    ingestStatus: 'pending',
    employee: { $ne: null },
  })
    .sort({ eventTimeUtc: 1 })
    .limit(limit);

  const groups = new Map();
  for (const punch of pending) {
    const employee = await Employee.findById(punch.employee).populate('shift');
    if (!employee || employee.status !== 'active' || employee.deletedAt) {
      punch.ingestStatus = 'skipped';
      punch.processError = 'employee inactive or missing';
      await punch.save();
      continue;
    }
    const workDate = resolveWorkDateForPunch(punch, employee, tz);
    const key = `${employee._id}|${workDate}`;
    if (!groups.has(key)) groups.set(key, { employeeId: employee._id, workDate, punchIds: [] });
    groups.get(key).punchIds.push(punch._id);
  }

  const results = [];
  const looked = [];
  for (const g of groups.values()) {
    const r = await rebuildDay(g.employeeId, g.workDate);
    results.push(r);
    if (r.rebuilt) looked.push(...g.punchIds);
  }
  // A punch its day did not take (it fell between two days' windows after a duty change) would
  // otherwise come back on every run and hold up newer punches.
  if (looked.length) {
    await Punch.updateMany(
      { _id: { $in: looked }, ingestStatus: 'pending' },
      { $set: { ingestStatus: 'processed', processError: 'Outside the duty window of every work day' } }
    );
  }

  return { groups: groups.size, results };
};

/**
 * Looks again at days that wait on the clock, so nobody stays "inside" after the night is over and
 * absent days appear without a new punch: every open day of the last week, plus a day for each
 * date of the last week that has none yet, for everyone the gate machine knows (people with at
 * least one punch), from their first punch on.
 */
const refreshOpenDays = async ({ lookbackDays = 7 } = {}) => {
  const settings = await getSettings();
  const tz = settings.timezone || 'Asia/Karachi';
  const today = toLocalDateString(new Date(Date.now()), tz);
  const from = addDaysYmd(today, -(lookbackDays - 1));

  const employees = await Employee.find({ deletedAt: null, status: 'active' })
    .select('_id joiningDate')
    .lean();
  const firstPunches = await Punch.aggregate([
    { $match: { employee: { $in: employees.map((e) => e._id) } } },
    { $group: { _id: '$employee', first: { $min: '$eventTimeUtc' } } },
  ]);
  const firstDate = new Map(
    firstPunches.map((r) => [String(r._id), addDaysYmd(toLocalDateString(r.first, tz), -1)])
  );
  const known = employees.filter((e) => firstDate.has(String(e._id)));
  if (!known.length) return { checked: 0, rebuilt: 0 };

  const rows = await AttendanceDay.find({
    employee: { $in: known.map((e) => e._id) },
    workDate: { $gte: from, $lte: today },
  })
    .select('employee workDate processingState')
    .lean();
  const have = new Map(rows.map((d) => [`${d.employee}|${d.workDate}`, d]));

  const todo = [];
  for (const e of known) {
    const id = String(e._id);
    let start = firstDate.get(id);
    if (e.joiningDate && ymdCompare(e.joiningDate, start) > 0) start = e.joiningDate;
    if (ymdCompare(from, start) > 0) start = from;
    for (let d = start; ymdCompare(d, today) <= 0; d = addDaysYmd(d, 1)) {
      const row = have.get(`${id}|${d}`);
      if (!row || row.processingState === 'open') todo.push([e._id, d]);
    }
  }

  let rebuilt = 0;
  for (const [employeeId, workDate] of todo) {
    const r = await rebuildDay(employeeId, workDate);
    if (r.rebuilt) rebuilt += 1;
  }
  return { checked: todo.length, rebuilt };
};

module.exports = {
  rebuildDay,
  processPendingPunches,
  refreshOpenDays,
  resolveWorkDateForPunch,
  dutyWindowForEmployee,
  dayTimes,
  readShiftPunches,
  dedupePunches,
  pairSessions,
  ENGINE_VERSION,
};
