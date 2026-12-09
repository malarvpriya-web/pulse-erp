// backend/src/modules/assets/itDevices.routes.js
/**
 * Laptops & Desktops — IT device inventory (8 Dec 26).
 *
 * Two routers:
 *
 *   deviceRouter  (NO user session — mounted before verifyToken)
 *     POST /it-devices/agent/enroll   company enrollment key → per-device token
 *     POST /it-devices/agent/checkin  X-Device-Token + device_uid → daily report
 *     POST /it-devices/agent/policy   every 15 min: applied state in, policy out
 *                                     (USB lock, NAS drive + folders, remote agent)
 *     Both answer with the compliance result (what is missing / not allowed /
 *     unsafe), which PulseDeviceCheck.ps1 prints on the machine's screen.
 *
 *   router        (verifyToken — the Pulse page)
 *     GET    /it-devices              list + KPI summary
 *     GET    /it-devices/:id          one machine: specs, software, issues, history
 *     PUT    /it-devices/:id          holder / notes / retire
 *     DELETE /it-devices/:id          retired machines only
 *     GET|POST|PUT|DELETE /it-devices/rules[/:id]   Required / Not allowed software
 *     GET|POST|DELETE     /it-devices/keys[/:id]    enrollment keys
 *     GET|PUT  /it-devices/settings     remote server, USB policy, NAS (PUT: admins)
 *     GET      /it-devices/actions      access log: remote sessions, USB unlocks
 *     POST     /it-devices/:id/remote   log + MeshCentral link (admins only)
 *     POST     /it-devices/:id/usb      unlock 1–72 h / lock now (never while on notice)
 *
 * Access mirrors Employee Assets: read = assets:view, write = HR/admin roles.
 * Every query is scoped with companyOf(req); a row outside scope is a 404.
 *
 * Holder: a machine whose serial number matches a LIVE employee_asset_allocations
 * row (same company) is linked to that employee automatically. Setting the
 * holder by hand on the page wins and is never overwritten by a check-in.
 */
import express from 'express';
import crypto from 'crypto';
import os from 'os';
import fsp from 'fs';
import { fileURLToPath } from 'url';
import pool from '../../config/db.js';
import { logAudit } from '../../services/AuditService.js';
import { requirePermission, allowRoles } from '../../middlewares/auth.middleware.js';
import { companyOf } from '../../shared/scope.js';
import { memoryRateLimit } from '../../middlewares/rateLimit.js';
import { evaluate } from './itDeviceCompliance.js';
import { meshEmbedEnabled, meshEmbedPath } from './meshRemote.js';

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
/** The login token carries userId (not id). */
const actor = (req) => req.user?.userId ?? req.user?.id ?? null;
/** Manage machines, rules, keys, USB: HR/admin roles and the IT Administrator (it_admin, migration 20261209000001). */
const MANAGE_ROLES = ['admin', 'super_admin', 'hr', 'hr_manager', 'hr_exec', 'it_admin', 'HR', 'Admin', 'SuperAdmin'];
/** Allocation statuses where nobody holds the item any more. */
const CLOSED_ALLOC = ['returned', 'disposed', 'damaged'];
const MAX_SOFTWARE = 3000;

// ── small parsing helpers (everything from the device is untrusted) ─────────
const str = (v, n) => {
  if (v == null) return null;
  const s = String(v).replace(/[\u0000-\u001f]/g, ' ').trim();
  return s ? s.slice(0, n) : null;
};
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e7 ? Math.round(n * 10) / 10 : null;
};
const int = (v) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 && n < 100000 ? n : null;
};
const bool = (v) => (v === true || v === false ? v : null);
const day = (v) => {
  const s = str(v, 30);
  if (!s || !/^\d{4}-\d{2}-\d{2}/.test(s)) return null;
  const d = s.slice(0, 10);
  return Number.isNaN(new Date(`${d}T00:00:00Z`).getTime()) ? null : d;
};
const DEVICE_TYPES = ['Laptop', 'Desktop'];

/** Normalise the `device` block a script sends. */
function parseDevice(d = {}) {
  const type = DEVICE_TYPES.includes(d.device_type) ? d.device_type : 'Desktop';
  const admins = Array.isArray(d.local_admins)
    ? d.local_admins.map((a) => str(a, 160)).filter(Boolean).slice(0, 50) : [];
  return {
    hostname: str(d.hostname, 120),
    device_type: type,
    manufacturer: str(d.manufacturer, 120),
    model: str(d.model, 160),
    serial_number: str(d.serial_number, 120),
    bios_version: str(d.bios_version, 120),
    os_name: str(d.os_name, 160),
    os_version: str(d.os_version, 60),
    os_build: str(d.os_build, 60),
    os_install_date: day(d.os_install_date),
    cpu: str(d.cpu, 200),
    cpu_cores: int(d.cpu_cores),
    ram_gb: num(d.ram_gb),
    disk_total_gb: num(d.disk_total_gb),
    disk_free_gb: num(d.disk_free_gb),
    ip_address: str(d.ip_address, 60),
    mac_addresses: str(Array.isArray(d.mac_addresses) ? d.mac_addresses.join(', ') : d.mac_addresses, 600),
    logged_in_user: str(d.logged_in_user, 160),
    domain_or_workgroup: str(d.domain_or_workgroup, 160),
    bitlocker_on: bool(d.bitlocker_on),
    antivirus_on: bool(d.antivirus_on),
    antivirus_name: str(d.antivirus_name, 160),
    antivirus_updated: bool(d.antivirus_updated),
    firewall_on: bool(d.firewall_on),
    last_os_update: day(d.last_os_update),
    pending_reboot: bool(d.pending_reboot),
    local_admins: admins,
    agent_version: str(d.agent_version, 20),
  };
}

/** Normalise and de-duplicate the installed-software list. */
function parseSoftware(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const s of list.slice(0, MAX_SOFTWARE * 2)) {
    const name = str(s?.name, 300);
    if (!name) continue;
    const version = str(s?.version, 120);
    const k = `${name.toLowerCase()}|${version || ''}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ name, version, publisher: str(s?.publisher, 200), install_date: day(s?.install_date) });
    if (out.length >= MAX_SOFTWARE) break;
  }
  return out;
}

// Compliance rules live in itDeviceCompliance.js (pure; unit-tested).

async function loadRules(db, cid) {
  const { rows } = await db.query(
    `SELECT id, name, match_text, rule_type, applies_to, winget_id, is_active
       FROM it_software_rules WHERE company_id = $1 AND is_active = true ORDER BY rule_type, name`,
    [cid],
  );
  return rows;
}

/** Re-run compliance for every active machine in a company (after a rule change). */
async function recheckCompany(cid) {
  const rules = await loadRules(pool, cid);
  const { rows: devices } = await pool.query(
    `SELECT * FROM it_devices WHERE company_id = $1 AND status = 'active' AND last_seen_at IS NOT NULL`, [cid]);
  for (const d of devices) {
    const { rows: sw } = await pool.query(`SELECT name FROM it_device_software WHERE device_id = $1`, [d.id]);
    const r = evaluate(d, sw.map((s) => s.name), rules);
    await pool.query(
      `UPDATE it_devices SET compliance_status = $2, issues = $3::jsonb, updated_at = NOW() WHERE id = $1`,
      [d.id, r.status, JSON.stringify(r.issues)],
    );
  }
  return devices.length;
}

/** Live allocation in this company carrying the same serial number. */
async function allocationForSerial(db, cid, serial) {
  const sn = String(serial ?? '').trim();
  if (!sn || /^(to be filled|default string|system serial number|0+|none|n\/a)$/i.test(sn)) return null;
  const { rows } = await db.query(
    `SELECT a.id, a.employee_id
       FROM employee_asset_allocations a
      WHERE a.company_id = $1
        AND a.status <> ALL($2::text[])
        AND LOWER(BTRIM(a.serial_number)) = LOWER($3)
      ORDER BY a.allocated_date DESC NULLS LAST, a.id DESC
      LIMIT 1`,
    [cid, CLOSED_ALLOC, sn],
  );
  return rows[0] || null;
}

/**
 * Write a full report (enroll or check-in) for one machine inside a transaction:
 * update specs, replace software, re-link holder, record compliance + history.
 */
async function storeReport(client, cid, deviceRow, dev, software, kind) {
  const rules = await loadRules(client, cid);
  const result = evaluate(dev, software.map((s) => s.name), rules);

  let holder = {};
  if (deviceRow.holder_source !== 'manual') {
    const alloc = await allocationForSerial(client, cid, dev.serial_number);
    holder = alloc
      ? { employee_id: alloc.employee_id, asset_allocation_id: alloc.id, holder_source: 'serial' }
      : { employee_id: null, asset_allocation_id: null, holder_source: null };
  }

  const cols = { ...dev, local_admins: JSON.stringify(dev.local_admins), ...holder,
    software_count: software.length, compliance_status: result.status, issues: JSON.stringify(result.issues) };
  const keys = Object.keys(cols);
  const sets = keys.map((k, i) => `${k} = $${i + 2}${k === 'local_admins' || k === 'issues' ? '::jsonb' : ''}`);
  await client.query(
    `UPDATE it_devices SET ${sets.join(', ')}, last_seen_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [deviceRow.id, ...keys.map((k) => cols[k])],
  );

  await client.query(`DELETE FROM it_device_software WHERE device_id = $1`, [deviceRow.id]);
  for (let i = 0; i < software.length; i += 500) {
    const chunk = software.slice(i, i + 500);
    const vals = [];
    const params = [deviceRow.id];
    chunk.forEach((s, j) => {
      const b = j * 4;
      vals.push(`($1, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5})`);
      params.push(s.name, s.version, s.publisher, s.install_date);
    });
    await client.query(
      `INSERT INTO it_device_software (device_id, name, version, publisher, install_date) VALUES ${vals.join(', ')}`,
      params,
    );
  }

  await client.query(
    `INSERT INTO it_device_checkins (device_id, kind, compliance_status, issues, software_count, disk_free_gb, ip_address, logged_in_user)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
    [deviceRow.id, kind, result.status, JSON.stringify(result.issues), software.length, dev.disk_free_gb, dev.ip_address, dev.logged_in_user],
  );
  // Keep ~1 year of daily history per machine.
  await client.query(
    `DELETE FROM it_device_checkins WHERE device_id = $1 AND received_at < NOW() - INTERVAL '400 days'`, [deviceRow.id]);
  return result;
}

// ── Controls: remote access, USB lock, NAS folders (migration …10) ─────────
const USB_POLICIES = ['block', 'readonly', 'allow'];
const USB_STATES = ['blocked', 'readonly', 'open'];
/** Remote screen view / control and the Controls settings: administrators and the IT Administrator (not HR). */
const REMOTE_ROLES = ['admin', 'super_admin', 'it_admin', 'Admin', 'SuperAdmin'];
const POLL_MINUTES = 15;
const SETTINGS_DEFAULTS = {
  remote_url: null, remote_agent_url: null, usb_policy: 'block', nas_share: null,
  nas_drive_letter: 'Z', redirect_folders: false, redirect_root: null, redirect_applies_to: 'Desktop',
};

async function loadSettings(db, cid) {
  const { rows } = await db.query(`SELECT * FROM it_device_settings WHERE company_id = $1`, [cid]);
  return { ...SETTINGS_DEFAULTS, ...(rows[0] || {}) };
}

// ── The check script: one copy, served from here (9 Dec 26) ────────────────
// agent/PulseDeviceCheck.ps1 is THE script. The Set up tab builds the setup
// file from GET /it-devices/agent/script, and every set-up computer compares
// its own $AgentVersion with agent.version in each policy answer; when they
// differ it downloads the script, checks agent.sha256 and that it parses, and
// replaces its stored copy. Raise $AgentVersion in the script to roll out.
const AGENT_FILE = fileURLToPath(new URL('./agent/PulseDeviceCheck.ps1', import.meta.url));
let agentCache = null;
export function agentScript() {
  const st = fsp.statSync(AGENT_FILE);
  if (!agentCache || agentCache.mtimeMs !== st.mtimeMs || agentCache.size !== st.size) {
    const body = fsp.readFileSync(AGENT_FILE);
    const version = (body.toString('latin1').match(/^\$AgentVersion\s*=\s*'([0-9.]+)'/m) || [])[1] || null;
    agentCache = { mtimeMs: st.mtimeMs, size: st.size, body, version, sha256: crypto.createHash('sha256').update(body).digest('hex') };
  }
  return agentCache;
}

/** What a machine must enforce right now. */
function policyFor(settings, device) {
  // Someone serving notice never gets USB back, even inside an unlock window.
  const unlocked = !device.on_notice && device.usb_unlock_until && new Date(device.usb_unlock_until).getTime() > Date.now();
  const appliesHere = settings.redirect_applies_to === 'All' || settings.redirect_applies_to === device.device_type;
  return {
    usb: unlocked ? 'allow' : settings.usb_policy,
    usb_unlock_until: unlocked ? device.usb_unlock_until : null,
    nas: settings.nas_share ? {
      share: settings.nas_share,
      drive_letter: settings.nas_drive_letter || 'Z',
      redirect: !!(settings.redirect_folders && settings.redirect_root && appliesHere),
      redirect_root: settings.redirect_root,
    } : null,
    remote_agent_url: settings.remote_agent_url || null,
    poll_minutes: POLL_MINUTES,
    agent: (() => { try { const a = agentScript(); return { version: a.version, sha256: a.sha256 }; } catch { return null; } })(),
  };
}

/** Record what the machine says it has applied (all optional, all untrusted). */
async function recordState(db, deviceId, s) {
  if (!s || typeof s !== 'object') return;
  await db.query(
    `UPDATE it_devices SET usb_state = COALESCE($2, usb_state), remote_agent_on = COALESCE($3, remote_agent_on),
            folders_on_nas = COALESCE($4, folders_on_nas), nas_reachable = COALESCE($5, nas_reachable),
            agent_version = COALESCE($6, agent_version), policy_seen_at = NOW()
      WHERE id = $1`,
    [deviceId, USB_STATES.includes(s.usb_state) ? s.usb_state : null, bool(s.remote_agent_on), bool(s.folders_on_nas), bool(s.nas_reachable),
      /^[0-9.]{1,20}$/.test(String(s.agent_version || '')) ? String(s.agent_version) : null],
  );
}

/** Open (not cancelled / closed) resignation for this employee → serving notice. */
const ON_NOTICE_SQL = (empCol) => `EXISTS (SELECT 1 FROM exit_requests x
  WHERE x.employee_id = ${empCol} AND COALESCE(LOWER(x.status), '') NOT IN ('cancelled','closed','rejected','withdrawn'))`;

/** What the script shows the person setting up the machine. */
const agentAnswer = (deviceId, result, extra = {}) => ({
  device_id: deviceId,
  compliance_status: result.status,
  missing: result.issues.filter((i) => i.code === 'missing').map((i) => ({ name: i.text.replace(/^Not installed: /, ''), winget_id: i.winget_id })),
  blocked: result.issues.filter((i) => i.code === 'blocked').map((i) => i.text.replace(/^Not allowed, remove it: /, '')),
  issues: result.issues,
  ...extra,
});

// ════════════════════════════════════════════════════════════════════════════
// Device-facing router (no user session)
// ════════════════════════════════════════════════════════════════════════════
export const deviceRouter = express.Router();

const enrollLimit = memoryRateLimit({ windowMs: 10 * 60 * 1000, max: 30, bucket: 'it-enroll' });
const checkinLimit = memoryRateLimit({ windowMs: 60 * 60 * 1000, max: 20, bucket: 'it-checkin',
  key: (req) => `it:${str(req.body?.device_uid, 160) || req.ip}` });

deviceRouter.post('/agent/enroll', enrollLimit, async (req, res) => {
  const rawKey = str(req.get('X-Enrollment-Key') || req.body?.enrollment_key, 200);
  const deviceUid = str(req.body?.device_uid, 160);
  if (!rawKey || !deviceUid) return res.status(400).json({ message: 'enrollment_key and device_uid are required' });

  const { rows: keys } = await pool.query(
    `SELECT id, company_id FROM it_device_enrollment_keys WHERE key_hash = $1 AND revoked_at IS NULL`, [sha256(rawKey)]);
  if (!keys.length) return res.status(401).json({ message: 'Enrollment key is wrong or has been revoked. Get a new key from Pulse → Laptops & Desktops.' });
  const cid = keys[0].company_id;

  const dev = parseDevice(req.body?.device);
  const software = parseSoftware(req.body?.software);
  const token = crypto.randomBytes(32).toString('base64url');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Re-enrolling the same machine (re-imaged, script run again) keeps its
    // record and history and simply issues a fresh token.
    const { rows } = await client.query(
      `INSERT INTO it_devices (company_id, device_uid, token_hash, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (company_id, device_uid)
       DO UPDATE SET token_hash = EXCLUDED.token_hash, status = 'active', updated_at = NOW()
       RETURNING id, holder_source, usb_unlock_until, (xmax = 0) AS inserted`,
      [cid, deviceUid, sha256(token)],
    );
    const result = await storeReport(client, cid, rows[0], dev, software, 'enroll');
    await recordState(client, rows[0].id, req.body?.state);
    await client.query(`UPDATE it_device_enrollment_keys SET last_used_at = NOW() WHERE id = $1`, [keys[0].id]);
    await client.query('COMMIT');
    const policy = policyFor(await loadSettings(pool, cid), { ...rows[0], device_type: dev.device_type });
    logAudit({ userId: null, module: 'it_devices', recordId: rows[0].id, recordType: 'it_device',
      action: rows[0].inserted ? 'enroll' : 're_enroll', newData: { device_uid: deviceUid, hostname: dev.hostname, serial: dev.serial_number, key_id: keys[0].id }, req });
    res.status(rows[0].inserted ? 201 : 200).json(agentAnswer(rows[0].id, result, { device_token: token, new_device: rows[0].inserted, policy }));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[it-devices] enroll failed', err.message);
    res.status(500).json({ message: 'Could not save this device' });
  } finally {
    client.release();
  }
});

/** Device token + device_uid → the device row, or sends 401/403 and returns null. */
async function deviceFromToken(req, res) {
  const raw = str(req.get('X-Device-Token') || (req.get('Authorization') || '').replace(/^Bearer\s+/i, ''), 200);
  const deviceUid = str(req.body?.device_uid, 160);
  if (!raw || !deviceUid) { res.status(401).json({ message: 'device_uid and device token are required' }); return null; }
  const { rows } = await pool.query(
    `SELECT d.id, d.company_id, d.holder_source, d.status, d.device_type, d.usb_unlock_until,
            (d.employee_id IS NOT NULL AND ${ON_NOTICE_SQL('d.employee_id')}) AS on_notice
       FROM it_devices d WHERE d.token_hash = $1 AND d.device_uid = $2`,
    [sha256(raw), deviceUid],
  );
  if (!rows.length) { res.status(401).json({ message: 'Device not recognised. Run the setup check again with an enrollment key.' }); return null; }
  if (rows[0].status !== 'active') { res.status(403).json({ message: 'This device has been retired in Pulse.' }); return null; }
  return rows[0];
}

const scriptLimit = memoryRateLimit({ windowMs: 60 * 60 * 1000, max: 120, bucket: 'it-script' });
/** The current check script (no secrets in it; the setup file and self-update fetch it). */
deviceRouter.get('/agent/script', scriptLimit, (req, res) => {
  try {
    const a = agentScript();
    res.set('Content-Type', 'text/plain; charset=us-ascii');
    res.set('Content-Disposition', 'attachment; filename="PulseDeviceCheck.ps1"');
    res.set('Cache-Control', 'no-store');
    if (a.version) res.set('X-Agent-Version', a.version);
    res.set('X-Agent-Sha256', a.sha256);
    res.set('Access-Control-Expose-Headers', 'X-Agent-Version, X-Agent-Sha256');
    res.send(a.body);
  } catch (err) {
    console.error('[it-devices] script missing', err.message);
    res.status(500).json({ message: 'Check script not found on the server' });
  }
});

const policyLimit = memoryRateLimit({ windowMs: 60 * 60 * 1000, max: 30, bucket: 'it-policy',
  key: (req) => `itp:${str(req.body?.device_uid, 160) || req.ip}` });

/** Light 15-minute poll: report applied state, get the policy back. */
deviceRouter.post('/agent/policy', policyLimit, async (req, res) => {
  const d = await deviceFromToken(req, res); if (!d) return;
  try {
    await recordState(pool, d.id, req.body?.state);
    res.json({ device_id: d.id, policy: policyFor(await loadSettings(pool, d.company_id), d) });
  } catch (err) {
    console.error('[it-devices] policy failed', err.message);
    res.status(500).json({ message: 'Could not load the device policy' });
  }
});

deviceRouter.post('/agent/checkin', checkinLimit, async (req, res) => {
  const d = await deviceFromToken(req, res); if (!d) return;
  const rows = [d];
  const dev = parseDevice(req.body?.device);
  const software = parseSoftware(req.body?.software);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await storeReport(client, rows[0].company_id, rows[0], dev, software, 'checkin');
    await recordState(client, d.id, req.body?.state);
    await client.query('COMMIT');
    const policy = policyFor(await loadSettings(pool, d.company_id), { ...d, device_type: dev.device_type });
    res.json(agentAnswer(rows[0].id, result, { policy }));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[it-devices] checkin failed', err.message);
    res.status(500).json({ message: 'Could not save this check-in' });
  } finally {
    client.release();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Pulse page router (user session; verifyToken applied at the mount)
// ════════════════════════════════════════════════════════════════════════════
const router = express.Router();

const needCompany = (req, res) => {
  const cid = companyOf(req);
  if (cid == null) { res.status(400).json({ message: 'Select a company first.' }); return null; }
  return cid;
};

// ── Software rules ──────────────────────────────────────────────────────────
const RULE_TYPES = ['required', 'blocked'];
const APPLIES = ['All', 'Laptop', 'Desktop'];
function ruleBody(b = {}) {
  const r = {
    name: str(b.name, 160),
    match_text: str(b.match_text, 160) || str(b.name, 160),
    rule_type: b.rule_type,
    applies_to: b.applies_to || 'All',
    winget_id: str(b.winget_id, 160),
    notes: str(b.notes, 1000),
    is_active: b.is_active === undefined ? true : !!b.is_active,
  };
  if (!r.name) return { error: 'Program name is required.' };
  if (!RULE_TYPES.includes(r.rule_type)) return { error: 'Choose Required or Not allowed.' };
  if (!APPLIES.includes(r.applies_to)) return { error: 'Applies to must be All, Laptop or Desktop.' };
  if (r.winget_id && !/^[A-Za-z0-9._+-]+$/.test(r.winget_id)) return { error: 'winget ID may only contain letters, numbers, dots, dashes, plus and underscores.' };
  return { rule: r };
}

router.get('/rules', requirePermission('assets', 'view'), async (req, res) => {
  const cid = companyOf(req);
  const { rows } = await pool.query(
    `SELECT r.*,
            (SELECT COUNT(*)::int FROM it_devices d
              WHERE d.company_id = r.company_id AND d.status = 'active'
                AND d.issues @> jsonb_build_array(jsonb_build_object('rule_id', r.id))) AS failing_devices
       FROM it_software_rules r
      WHERE ($1::int IS NULL OR r.company_id = $1)
      ORDER BY r.rule_type, LOWER(r.name)`,
    [cid],
  );
  res.json({ data: rows });
});

router.post('/rules', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const { rule, error } = ruleBody(req.body);
  if (error) return res.status(400).json({ message: error });
  const { rows } = await pool.query(
    `INSERT INTO it_software_rules (company_id, name, match_text, rule_type, applies_to, winget_id, notes, is_active, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [cid, rule.name, rule.match_text, rule.rule_type, rule.applies_to, rule.winget_id, rule.notes, rule.is_active, actor(req)],
  );
  logAudit({ userId: actor(req), module: 'it_devices', recordId: rows[0].id, recordType: 'it_software_rule', action: 'create', newData: rows[0], req });
  const rechecked = await recheckCompany(cid);
  res.status(201).json({ data: rows[0], rechecked });
});

router.put('/rules/:id', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const { rule, error } = ruleBody(req.body);
  if (error) return res.status(400).json({ message: error });
  const { rows: prev } = await pool.query(`SELECT * FROM it_software_rules WHERE id = $1 AND company_id = $2`, [req.params.id, cid]);
  if (!prev.length) return res.status(404).json({ message: 'Rule not found' });
  const { rows } = await pool.query(
    `UPDATE it_software_rules SET name=$3, match_text=$4, rule_type=$5, applies_to=$6, winget_id=$7, notes=$8, is_active=$9, updated_at=NOW()
      WHERE id = $1 AND company_id = $2 RETURNING *`,
    [req.params.id, cid, rule.name, rule.match_text, rule.rule_type, rule.applies_to, rule.winget_id, rule.notes, rule.is_active],
  );
  logAudit({ userId: actor(req), module: 'it_devices', recordId: rows[0].id, recordType: 'it_software_rule', action: 'update', oldData: prev[0], newData: rows[0], req });
  const rechecked = await recheckCompany(cid);
  res.json({ data: rows[0], rechecked });
});

router.delete('/rules/:id', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const { rows } = await pool.query(`DELETE FROM it_software_rules WHERE id = $1 AND company_id = $2 RETURNING *`, [req.params.id, cid]);
  if (!rows.length) return res.status(404).json({ message: 'Rule not found' });
  logAudit({ userId: actor(req), module: 'it_devices', recordId: rows[0].id, recordType: 'it_software_rule', action: 'delete', oldData: rows[0], req });
  const rechecked = await recheckCompany(cid);
  res.json({ ok: true, rechecked });
});

// ── Enrollment keys ─────────────────────────────────────────────────────────
router.get('/keys', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = companyOf(req);
  const { rows } = await pool.query(
    `SELECT id, label, key_hint, created_at, last_used_at, revoked_at
       FROM it_device_enrollment_keys WHERE ($1::int IS NULL OR company_id = $1)
      ORDER BY revoked_at NULLS FIRST, created_at DESC`,
    [cid],
  );
  res.json({ data: rows });
});

router.post('/keys', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const raw = `pdk_${crypto.randomBytes(24).toString('base64url')}`;
  const { rows } = await pool.query(
    `INSERT INTO it_device_enrollment_keys (company_id, label, key_hash, key_hint, created_by)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, label, key_hint, created_at`,
    [cid, str(req.body?.label, 120) || 'Device setup key', sha256(raw), raw.slice(-4), actor(req)],
  );
  logAudit({ userId: actor(req), module: 'it_devices', recordId: rows[0].id, recordType: 'it_enrollment_key', action: 'create', newData: rows[0], req });
  // The raw key is returned ONCE and never stored.
  res.status(201).json({ data: { ...rows[0], key: raw } });
});

router.delete('/keys/:id', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const { rows } = await pool.query(
    `UPDATE it_device_enrollment_keys SET revoked_at = NOW() WHERE id = $1 AND company_id = $2 AND revoked_at IS NULL RETURNING id, label`,
    [req.params.id, cid],
  );
  if (!rows.length) return res.status(404).json({ message: 'Key not found or already revoked' });
  logAudit({ userId: actor(req), module: 'it_devices', recordId: rows[0].id, recordType: 'it_enrollment_key', action: 'revoke', newData: rows[0], req });
  res.json({ ok: true });
});

// ── Controls settings (remote access server, USB, NAS) ──────────────────────
const httpUrl = (v) => {
  const s = str(v, 1000);
  if (!s) return { value: null };
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error();
    return { value: s.replace(/\/+$/, '') };
  } catch { return { error: true }; }
};
const UNC = /^\\\\[^\\/:*?"<>|\s][^\\/:*?"<>|]*\\[^\\/:*?"<>|]+(\\[^\\/:*?"<>|]+)*\\?$/;
// %USERNAME% may appear inside a path (Windows expands it for each user).

/**
 * Addresses other office computers can use to reach this Pulse server, best
 * first (192.168.x before 10.x / 172.16–31.x). The Set up tab fills the
 * setup file with the first one instead of "localhost", which only works on
 * the server itself. Behind a proxy / in the cloud, PULSE_PUBLIC_API_URL wins.
 */
function serverHints() {
  if (process.env.PULSE_PUBLIC_API_URL) return [process.env.PULSE_PUBLIC_API_URL.replace(/\/+$/, '')];
  const port = process.env.PORT || 5000;
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 1 : ip.startsWith('10.') ? 2 : 9);
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal && rank(a.address) < 9)
    .map((a) => a.address).sort((x, y) => rank(x) - rank(y))
    .map((ip) => `http://${ip}:${port}/api`);
}

router.get('/settings', requirePermission('assets', 'view'), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  res.json({ data: await loadSettings(pool, cid), poll_minutes: POLL_MINUTES, server_hints: serverHints() });
});

router.put('/settings', allowRoles(...REMOTE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const b = req.body || {};
  const remote = httpUrl(b.remote_url);
  if (remote.error) return res.status(400).json({ message: 'Remote access server must be a web address starting with https:// (or http://).' });
  const agent = httpUrl(b.remote_agent_url);
  if (agent.error) return res.status(400).json({ message: 'Agent download link must be a web address starting with https:// (or http://).' });
  const usb = b.usb_policy || 'block';
  if (!USB_POLICIES.includes(usb)) return res.status(400).json({ message: 'USB policy must be block, readonly or allow.' });
  const share = str(b.nas_share, 300);
  if (share && !UNC.test(share)) return res.status(400).json({ message: 'NAS share must look like \\\\NAS-NAME\\share-name.' });
  const letter = String(b.nas_drive_letter || 'Z').toUpperCase();
  if (!/^[D-Z]$/.test(letter)) return res.status(400).json({ message: 'Drive letter must be one letter from D to Z.' });
  const root = str(b.redirect_root, 300);
  if (root && !UNC.test(root)) return res.status(400).json({ message: 'Desktop/Documents folder must look like \\\\NAS-NAME\\home or \\\\NAS-NAME\\staff\\%USERNAME%.' });
  const redirect = !!b.redirect_folders;
  if (redirect && !root) return res.status(400).json({ message: 'Give the NAS folder for Desktop and Documents, or turn that option off.' });
  const applies = b.redirect_applies_to || 'Desktop';
  if (!APPLIES.includes(applies)) return res.status(400).json({ message: 'Applies to must be All, Laptop or Desktop.' });

  const prev = await loadSettings(pool, cid);
  const { rows } = await pool.query(
    `INSERT INTO it_device_settings (company_id, remote_url, remote_agent_url, usb_policy, nas_share, nas_drive_letter,
                                     redirect_folders, redirect_root, redirect_applies_to, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
     ON CONFLICT (company_id) DO UPDATE SET remote_url=$2, remote_agent_url=$3, usb_policy=$4, nas_share=$5,
       nas_drive_letter=$6, redirect_folders=$7, redirect_root=$8, redirect_applies_to=$9, updated_by=$10, updated_at=NOW()
     RETURNING *`,
    [cid, remote.value, agent.value, usb, share, letter, redirect, root, applies, actor(req)],
  );
  logAudit({ userId: actor(req), module: 'it_devices', recordId: cid, recordType: 'it_device_settings', action: 'update', oldData: prev, newData: rows[0], req });
  res.json({ data: rows[0], poll_minutes: POLL_MINUTES });
});

/** Company-wide access log (remote sessions, USB unlocks). */
router.get('/actions', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = companyOf(req);
  const { rows } = await pool.query(
    `SELECT a.id, a.device_id, a.action, a.reason, a.until_at, a.created_at, a.user_id,
            COALESCE(u.name, u.email, a.user_name) AS user_name, d.hostname
       FROM it_device_actions a
       JOIN it_devices d ON d.id = a.device_id
       LEFT JOIN users u ON u.id = a.user_id
      WHERE ($1::int IS NULL OR a.company_id = $1)
      ORDER BY a.created_at DESC LIMIT 500`,
    [cid],
  );
  res.json({ data: rows });
});

// ── Devices ─────────────────────────────────────────────────────────────────
const LIST_COLS = `
  d.id, d.device_uid, d.hostname, d.device_type, d.manufacturer, d.model, d.serial_number,
  d.os_name, d.os_version, d.os_build, d.cpu, d.ram_gb, d.disk_total_gb, d.disk_free_gb,
  d.ip_address, d.logged_in_user, d.bitlocker_on, d.antivirus_on, d.firewall_on,
  d.last_os_update, d.software_count, d.compliance_status, d.issues, d.employee_id,
  d.asset_allocation_id, d.holder_source, d.status, d.notes, d.enrolled_at, d.last_seen_at,
  e.office_id AS employee_code,
  NULLIF(BTRIM(COALESCE(e.first_name,'') || ' ' || COALESCE(e.last_name,'')), '') AS employee_name,
  e.department AS employee_department,
  a.asset_tag,
  d.usb_unlock_until, d.usb_state, d.remote_agent_on, d.folders_on_nas, d.nas_reachable, d.policy_seen_at,
  (d.employee_id IS NOT NULL AND ${ON_NOTICE_SQL('d.employee_id')}) AS on_notice`;

router.get('/', requirePermission('assets', 'view'), async (req, res) => {
  const cid = companyOf(req);
  const { status = 'active', compliance, type, q } = req.query;
  const params = [cid];
  const where = ['($1::int IS NULL OR d.company_id = $1)'];
  if (status && status !== 'all') { params.push(status); where.push(`d.status = $${params.length}`); }
  if (compliance === 'offline') where.push(`(d.last_seen_at IS NULL OR d.last_seen_at < NOW() - INTERVAL '3 days')`);
  else if (compliance) { params.push(compliance); where.push(`d.compliance_status = $${params.length}`); }
  if (type) { params.push(type); where.push(`d.device_type = $${params.length}`); }
  if (req.query.notice === '1') where.push(`(d.employee_id IS NOT NULL AND ${ON_NOTICE_SQL('d.employee_id')})`);
  if (q) {
    params.push(`%${String(q).trim()}%`);
    const p = `$${params.length}`;
    where.push(`(d.hostname ILIKE ${p} OR d.serial_number ILIKE ${p} OR d.model ILIKE ${p} OR d.logged_in_user ILIKE ${p}
               OR e.first_name ILIKE ${p} OR e.last_name ILIKE ${p} OR e.office_id ILIKE ${p} OR a.asset_tag ILIKE ${p})`);
  }
  try {
    const { rows } = await pool.query(
      `SELECT ${LIST_COLS}
         FROM it_devices d
         LEFT JOIN employees e ON e.id = d.employee_id
         LEFT JOIN employee_asset_allocations a ON a.id = d.asset_allocation_id
        WHERE ${where.join(' AND ')}
        ORDER BY CASE d.compliance_status WHEN 'non_compliant' THEN 0 WHEN 'attention' THEN 1 WHEN 'unknown' THEN 2 ELSE 3 END,
                 d.last_seen_at DESC NULLS LAST, d.id DESC
        LIMIT 1000`,
      params,
    );
    const { rows: [summary] } = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE compliance_status = 'compliant')::int     AS compliant,
              COUNT(*) FILTER (WHERE compliance_status = 'attention')::int     AS attention,
              COUNT(*) FILTER (WHERE compliance_status = 'non_compliant')::int AS non_compliant,
              COUNT(*) FILTER (WHERE last_seen_at IS NULL OR last_seen_at < NOW() - INTERVAL '3 days')::int AS offline,
              COUNT(*) FILTER (WHERE employee_id IS NULL)::int                AS no_holder,
              COUNT(*) FILTER (WHERE device_type = 'Laptop')::int             AS laptops,
              COUNT(*) FILTER (WHERE device_type = 'Desktop')::int            AS desktops,
              COUNT(*) FILTER (WHERE employee_id IS NOT NULL AND ${ON_NOTICE_SQL('it_devices.employee_id')})::int AS on_notice,
              COUNT(*) FILTER (WHERE usb_unlock_until > NOW())::int           AS usb_unlocked
         FROM it_devices WHERE ($1::int IS NULL OR company_id = $1) AND status = 'active'`,
      [cid],
    );
    res.json({ data: rows, summary });
  } catch (err) {
    console.error('[it-devices] list failed', err.message);
    res.status(500).json({ message: 'Could not load devices' });
  }
});

async function scopedDevice(req) {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return null;
  const { rows } = await pool.query(
    `SELECT d.*, e.office_id AS employee_code,
            NULLIF(BTRIM(COALESCE(e.first_name,'') || ' ' || COALESCE(e.last_name,'')), '') AS employee_name,
            e.department AS employee_department, a.asset_tag, a.asset_name,
            (d.employee_id IS NOT NULL AND ${ON_NOTICE_SQL('d.employee_id')}) AS on_notice,
            (SELECT MAX(x.last_working_date) FROM exit_requests x
              WHERE x.employee_id = d.employee_id
                AND COALESCE(LOWER(x.status), '') NOT IN ('cancelled','closed','rejected','withdrawn')) AS last_working_date
       FROM it_devices d
       LEFT JOIN employees e ON e.id = d.employee_id
       LEFT JOIN employee_asset_allocations a ON a.id = d.asset_allocation_id
      WHERE d.id = $1 AND ($2::int IS NULL OR d.company_id = $2)`,
    [id, companyOf(req)],
  );
  return rows[0] || null;
}

router.get('/:id', requirePermission('assets', 'view'), async (req, res) => {
  const d = await scopedDevice(req);
  if (!d) return res.status(404).json({ message: 'Device not found' });
  const [{ rows: software }, { rows: history }, { rows: actions }, settings] = await Promise.all([
    pool.query(`SELECT name, version, publisher, install_date FROM it_device_software WHERE device_id = $1 ORDER BY LOWER(name)`, [d.id]),
    pool.query(`SELECT received_at, kind, compliance_status, issues, software_count, disk_free_gb, ip_address, logged_in_user
                  FROM it_device_checkins WHERE device_id = $1 ORDER BY received_at DESC LIMIT 60`, [d.id]),
    pool.query(`SELECT a.id, a.action, a.reason, a.until_at, a.created_at, COALESCE(u.name, u.email, a.user_name) AS user_name
                  FROM it_device_actions a LEFT JOIN users u ON u.id = a.user_id
                 WHERE a.device_id = $1 ORDER BY a.created_at DESC LIMIT 100`, [d.id]),
    loadSettings(pool, d.company_id),
  ]);
  delete d.token_hash;
  res.json({ data: { ...d, software, history, actions, policy: policyFor(settings, d), remote_ready: meshEmbedEnabled() || !!settings.remote_url, remote_embedded: meshEmbedEnabled() } });
});

async function logAction(req, d, action, reason, untilAt = null) {
  const uid = actor(req);
  const { rows } = await pool.query(
    `INSERT INTO it_device_actions (company_id, device_id, action, reason, until_at, user_id, user_name)
     VALUES ($1,$2,$3,$4,$5,$6,(SELECT COALESCE(name, email) FROM users WHERE id = $6)) RETURNING *`,
    [d.company_id, d.id, action, reason, untilAt, uid],
  );
  logAudit({ userId: uid, module: 'it_devices', recordId: d.id, recordType: 'it_device', action, newData: { reason, until: untilAt, hostname: d.hostname }, req });
  return rows[0];
}

/**
 * Remote screen view / control through the company's MeshCentral server.
 * Pulse logs who opened which machine and why, then hands back the link;
 * MeshCentral itself keeps the session recording / its own log.
 */
router.post('/:id/remote', allowRoles(...REMOTE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const d = await scopedDevice(req);
  if (!d) return res.status(404).json({ message: 'Device not found' });
  if (d.status !== 'active') return res.status(409).json({ message: 'This device is retired.' });
  const mode = req.body?.mode === 'control' ? 'control' : 'view';
  const reason = str(req.body?.reason, 500);
  if (!reason || reason.length < 5) return res.status(400).json({ message: 'Write why you are opening this computer (at least 5 characters).' });
  const settings = await loadSettings(pool, cid);
  if (!settings.remote_url && !meshEmbedEnabled()) return res.status(409).json({ message: 'Set the remote access server first (Controls tab).' });
  if (!d.hostname) return res.status(409).json({ message: 'This computer has not reported its name yet.' });
  await logAction(req, d, mode === 'control' ? 'remote_control' : 'remote_view', reason);
  // MeshCentral: gotodevicename finds the machine, viewmode=11 opens its Desktop tab.
  // Configured for Pulse (meshRemote.js): a one-time signed path on Pulse's own
  // origin, shown in a frame on the page — no second site, no second login.
  if (meshEmbedEnabled()) return res.json({ embed_path: meshEmbedPath(d.hostname, mode), mode });
  const url = `${settings.remote_url}/?gotodevicename=${encodeURIComponent(d.hostname)}&viewmode=11`;
  res.json({ url, mode });
});

/** Unlock USB storage for a few hours, or lock it again now. */
router.post('/:id/usb', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const d = await scopedDevice(req);
  if (!d) return res.status(404).json({ message: 'Device not found' });
  const action = req.body?.action;
  if (action === 'lock') {
    await pool.query(`UPDATE it_devices SET usb_unlock_until = NULL, usb_unlock_reason = NULL, updated_at = NOW() WHERE id = $1`, [d.id]);
    await logAction(req, d, 'usb_lock', str(req.body?.reason, 500) || 'Locked again from Pulse');
    return res.json({ data: await scopedDevice(req), poll_minutes: POLL_MINUTES });
  }
  if (action !== 'unlock') return res.status(400).json({ message: 'Action must be unlock or lock.' });
  if (d.status !== 'active') return res.status(409).json({ message: 'This device is retired.' });
  if (d.on_notice) return res.status(409).json({ message: `${d.employee_name || 'The holder'} is serving notice. USB stays locked on this computer.` });
  const hours = parseInt(req.body?.hours, 10);
  if (!Number.isFinite(hours) || hours < 1 || hours > 72) return res.status(400).json({ message: 'Unlock for 1 to 72 hours.' });
  const reason = str(req.body?.reason, 500);
  if (!reason || reason.length < 5) return res.status(400).json({ message: 'Write why USB is needed (at least 5 characters).' });
  const { rows } = await pool.query(
    `UPDATE it_devices SET usb_unlock_until = NOW() + make_interval(hours => $2), usb_unlock_reason = $3, updated_at = NOW()
      WHERE id = $1 RETURNING usb_unlock_until`, [d.id, hours, reason]);
  await logAction(req, d, 'usb_unlock', reason, rows[0].usb_unlock_until);
  res.json({ data: await scopedDevice(req), poll_minutes: POLL_MINUTES });
});

router.put('/:id', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const prev = await scopedDevice(req);
  if (!prev) return res.status(404).json({ message: 'Device not found' });
  const b = req.body || {};
  const sets = [];
  const params = [prev.id, cid];
  if ('employee_id' in b) {
    if (b.employee_id === null || b.employee_id === '') {
      // Clearing the holder hands it back to automatic serial matching.
      sets.push('employee_id = NULL', 'asset_allocation_id = NULL', 'holder_source = NULL');
    } else {
      const { rows: emp } = await pool.query(
        `SELECT id FROM employees WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL`, [b.employee_id, cid]);
      if (!emp.length) return res.status(404).json({ message: 'Employee not found in this company.' });
      params.push(emp[0].id);
      sets.push(`employee_id = $${params.length}`, `holder_source = 'manual'`, 'asset_allocation_id = NULL');
    }
  }
  if ('notes' in b) { params.push(str(b.notes, 2000)); sets.push(`notes = $${params.length}`); }
  if ('status' in b) {
    if (!['active', 'retired'].includes(b.status)) return res.status(400).json({ message: 'Status must be active or retired.' });
    params.push(b.status); sets.push(`status = $${params.length}`);
    // A retired machine's token stops working; re-enrolling brings it back.
    if (b.status === 'retired') sets.push('token_hash = NULL');
  }
  if (!sets.length) return res.status(400).json({ message: 'Nothing to change.' });
  await pool.query(`UPDATE it_devices SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1 AND company_id = $2`, params);
  if ('employee_id' in b && (b.employee_id === null || b.employee_id === '')) {
    const alloc = await allocationForSerial(pool, cid, prev.serial_number);
    if (alloc) {
      await pool.query(
        `UPDATE it_devices SET employee_id = $2, asset_allocation_id = $3, holder_source = 'serial' WHERE id = $1`,
        [prev.id, alloc.employee_id, alloc.id]);
    }
  }
  const next = await scopedDevice(req);
  delete prev.token_hash; delete next.token_hash;
  logAudit({ userId: actor(req), module: 'it_devices', recordId: prev.id, recordType: 'it_device', action: 'update',
    oldData: { employee_id: prev.employee_id, notes: prev.notes, status: prev.status },
    newData: { employee_id: next.employee_id, notes: next.notes, status: next.status }, req });
  res.json({ data: next });
});

router.delete('/:id', allowRoles(...MANAGE_ROLES), async (req, res) => {
  const cid = needCompany(req, res); if (cid == null) return;
  const prev = await scopedDevice(req);
  if (!prev) return res.status(404).json({ message: 'Device not found' });
  if (prev.status !== 'retired') return res.status(409).json({ message: 'Retire the device first. Only retired devices can be deleted.' });
  await pool.query(`DELETE FROM it_devices WHERE id = $1 AND company_id = $2`, [prev.id, cid]);
  logAudit({ userId: actor(req), module: 'it_devices', recordId: prev.id, recordType: 'it_device', action: 'delete',
    oldData: { hostname: prev.hostname, serial_number: prev.serial_number, device_uid: prev.device_uid }, req });
  res.json({ ok: true });
});

export default router;
