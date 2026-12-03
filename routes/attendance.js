const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/attendanceController');
const { authenticate, adminOnly } = require('../middleware/auth');
const { tenantContext } = require('../middleware/tenant');

router.use(authenticate, tenantContext);

router.get('/', ctrl.list);
router.get('/export', ctrl.exportCsv);
router.get('/weekly-off', ctrl.getWeeklyOff);
router.put('/weekly-off', adminOnly, ctrl.setWeeklyOff);
router.post('/check-in', ctrl.checkIn);
router.post('/check-out', ctrl.checkOut);

module.exports = router;
