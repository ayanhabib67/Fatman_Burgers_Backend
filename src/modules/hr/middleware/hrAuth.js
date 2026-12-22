const AppError = require('../../../shared/errors/AppError');
const Employee = require('../models/Employee');
const { verifyToken } = require('../services/auth.service');
const { rightsOf } = require('../../access/access.service');

/*
 * Who is asking, and what they may do. Rights come from the Department permissions page and are read
 * fresh on every request (access.service).
 *
 * The HR services know two kinds of actor: 'admin' sees and changes everyone, 'employee' only their own
 * things. So a permission makes its holder 'admin' for that one route and nothing else.
 */
const requireHrAuth = async (req, res, next) => {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-hr-token'];
    const signed = verifyToken(token);
    if (!signed) throw new AppError('Unauthorized', 401);

    const employee = await Employee.findOne({ _id: signed.sub, deletedAt: null, status: 'active' }).populate('department');
    const rights = rightsOf(employee);
    /* a changed password, or a person switched off, ends the sign-ins made before it */
    if (!rights || rights.ver !== signed.ver) throw new AppError('Unauthorized', 401);

    req.hrUser = {
      _id: employee._id,
      displayName: employee.displayName,
      department: employee.department,
      isSuper: rights.super,
      can: rights.can,
      rights,
      hrRole: rights.super ? 'admin' : 'employee',
    };
    next();
  } catch (err) {
    next(err);
  }
};

const asAdmin = (user) => ({ ...user, hrRole: 'admin' });

/** The route needs one of these permissions. */
const requirePerm = (...keys) => (req, res, next) => {
  if (!req.hrUser) return next(new AppError('Unauthorized', 401));
  if (!req.hrUser.can(...keys)) return next(new AppError('You do not have permission for this', 403));
  req.hrUser = asAdmin(req.hrUser);
  return next();
};

/** With one of these permissions the route shows everyone, without them only the person's own things. */
const everyoneWith = (...keys) => (req, res, next) => {
  if (req.hrUser?.can(...keys)) req.hrUser = asAdmin(req.hrUser);
  return next();
};

const requireSuper = (req, res, next) =>
  next(req.hrUser?.isSuper ? undefined : new AppError('Only the super admin can do this', 403));

module.exports = { requireHrAuth, requirePerm, everyoneWith, requireSuper };
