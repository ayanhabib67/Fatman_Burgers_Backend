const Setting = require('../models/Setting');
const { authKey, seqKey, isOutletOk } = require('../../../shared/utils/outlet');
const { randomSalt } = require('../../../shared/utils/crypto');

const getSetting = async (key) => {
  const row = await Setting.findOne({ key }).lean();
  return row ? row.value : null;
};

const setSetting = async (key, value) => {
  await Setting.findOneAndUpdate(
    { key },
    { $set: { value } },
    { upsert: true, new: true }
  );
  return value;
};

const ensureOutlet = async (outlet) => {
  if (!isOutletOk(outlet)) {
    throw new Error('outlet must be 2 to 20 characters: lowercase letters, digits, - or _');
  }

  const auth = authKey(outlet);
  const seq = seqKey(outlet);

  await Setting.updateOne(
    { key: auth },
    {
      $setOnInsert: {
        key: auth,
        value: {
          salt: randomSalt(),
          pins: {},
          pv: { barista: 0, owner: 0 },
          fail: {},
        },
      },
    },
    { upsert: true }
  );

  await Setting.updateOne(
    { key: seq },
    { $setOnInsert: { key: seq, value: 0 } },
    { upsert: true }
  );

  await Setting.updateOne(
    { key: 'epoch' },
    { $setOnInsert: { key: 'epoch', value: randomSalt().slice(0, 32) } },
    { upsert: true }
  );
};

const getAuth = async (outlet) => getSetting(authKey(outlet));

const saveAuth = async (outlet, value) => setSetting(authKey(outlet), value);

const getSeq = async (outlet) => {
  const value = await getSetting(seqKey(outlet));
  return Number(value || 0);
};

/* atomic: order numbers are also handed out by waiters.service nextOrderNo, outside the sync lock,
   and a read-then-write here could set the counter back under one just given out */
const bumpSeq = async (outlet, clientSeq) => {
  const n = Math.max(0, Math.floor(Number(clientSeq) || 0));
  const row = await Setting.findOneAndUpdate(
    { key: seqKey(outlet) },
    { $max: { value: n } },
    { upsert: true, returnDocument: 'after' }
  ).lean();
  return Number(row?.value || 0);
};

const getEpoch = async () => {
  const value = await getSetting('epoch');
  return value == null ? null : String(value);
};

module.exports = {
  getSetting,
  setSetting,
  ensureOutlet,
  getAuth,
  saveAuth,
  getSeq,
  bumpSeq,
  getEpoch,
};
