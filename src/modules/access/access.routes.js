const express = require('express');
const asyncHandler = require('../../shared/utils/asyncHandler');
const ApiResponse = require('../../shared/utils/ApiResponse');
const { requireSuper } = require('../hr/middleware/hrAuth');
const service = require('./access.service');

/* The Department permissions page: /api/v1/hr/access. Only the super admin gets past the first line. */
const router = express.Router();
router.use(requireSuper);

const send = (fn, message) =>
  asyncHandler(async (req, res) => ApiResponse.success(res, await fn(req), message));

router.get('/', send((req) => service.overview(req.hrUser)));
router.post('/', send((req) => service.grant(req.hrUser, req.body || {}), 'Access given'));
router.post('/pins', send((req) => service.setPins(req.hrUser, req.body?.on === true)));
router.post('/me/password', send((req) => service.setOwnPassword(req.hrUser, req.body || {}), 'Password changed'));
router.patch('/:id', send((req) => service.edit(req.hrUser, req.params.id, req.body || {}), 'Saved'));
router.post('/:id/password', send((req) => service.setPassword(req.hrUser, req.params.id, req.body || {}), 'Password changed'));
router.post('/:id/on', send((req) => service.setOn(req.hrUser, req.params.id, true)));
router.post('/:id/off', send((req) => service.setOn(req.hrUser, req.params.id, false)));

module.exports = router;
