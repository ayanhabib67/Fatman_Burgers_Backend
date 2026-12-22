const crypto = require('crypto');
const Employee = require('../models/Employee');
const AppError = require('../../../shared/errors/AppError');
const config = require('../../../config');
const { publicEmployee } = require('./employee.service');
const { getSettings } = require('./settings.service');

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

/** `ver` is the person's access version: a changed password makes every earlier token stop working. */
const signToken = (employeeId, ver = 0) => {
  const secret = config.hrTokenSecret || 'fatman-hr-dev-secret';
  const exp = Date.now() + TOKEN_TTL_MS;
  const body = Buffer.from(JSON.stringify({ sub: String(employeeId), exp, ver: Number(ver) || 0 })).toString(
    'base64url'
  );
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
};

const verifyToken = (token) => {
  if (!token) return null;
  const secret = config.hrTokenSecret || 'fatman-hr-dev-secret';
  const [body, sig] = String(token).split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  if (sig !== expected) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return { sub: payload.sub, ver: Number(payload.ver) || 0 };
  } catch {
    return null;
  }
};

const login = async ({ email, password }) => {
  if (!email || !password) throw new AppError('Email and password required', 400);

  const { checkPassword } = require('../../access/access.service');
  const { rights, error } = await checkPassword({ email, password });
  if (error === 'locked') throw new AppError('Too many wrong tries. Wait two minutes.', 429);
  if (!rights) throw new AppError('Invalid credentials', 401);

  return { token: signToken(rights.id, rights.ver), user: await me(rights.id) };
};

const me = async (employeeId) => {
  const settings = await getSettings();
  const populated = await Employee.findOne({
    _id: employeeId,
    deletedAt: null,
    status: 'active',
  })
    .populate('department')
    .populate('shift');
  const rights = require('../../access/access.service').rightsOf(populated);
  if (!rights) throw new AppError('Session expired', 401);
  return {
    ...publicEmployee(populated, settings),
    isSuper: rights.super,
    perms: rights.perms,
    accessRole: rights.role,
  };
};

module.exports = {
  login,
  me,
  signToken,
  verifyToken,
};
