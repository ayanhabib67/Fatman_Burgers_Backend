const express = require('express');
const {
  ping,
  login,
  sync,
  getMenu,
  getCustomerMenu,
  seedMenu,
  upsertMenuItem,
  uploadImage,
  deleteImage,
  salesReport,
  rpcDispatch,
} = require('./pos.controller');

const router = express.Router();

// Explicit POS endpoints
router.get('/ping', ping);
router.post('/ping', ping);
router.post('/login', login);
router.post('/sync', sync);
router.post('/set-pin', (req, res, next) => {
  req.params.fn = 'pos_set_pin';
  return rpcDispatch(req, res, next);
});

// Menu (DB-oriented) — till loads this on boot
router.get('/menu', getMenu);
router.get('/menu/table', getCustomerMenu);
router.post('/menu/seed', seedMenu);
router.post('/menu/upsert', upsertMenuItem);

// Day-close bank slip photos → Cloudinary (secret stays on server)
router.post('/upload/image', uploadImage);
router.post('/upload/delete', deleteImage);

// The sales report as a file: PDF or Excel (31 Dec 2026)
router.post('/report/sales', salesReport);

// Supabase-shaped compatibility surface used by the till client
router.post('/rpc/:fn', rpcDispatch);

module.exports = router;
