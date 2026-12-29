const express = require('express');
const { requireAuth, requireAdmin, requirePasswordConfirm } = require('../middleware/auth');
const settings = require('../lib/hardwareSettings');

const router = express.Router();
router.use(requireAuth);

// Every signed-in till needs the scale barcode layout to read a scan.
router.get('/', (req, res) => res.json(settings.read()));

router.put('/', requireAdmin, requirePasswordConfirm, (req, res) => {
  const parsed = settings.schema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
  // partial() still fills defaults, so keep only the keys that were sent.
  const patch = Object.fromEntries(Object.entries(parsed.data).filter(([k]) => k in req.body));
  res.json(settings.write(patch));
});

module.exports = router;
