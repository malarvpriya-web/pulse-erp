/**
 * Laptops & Desktops (8 Dec 26) — driven over HTTP against the real database
 * in a throwaway company.
 *
 *   · enroll needs a live key; a revoked key is refused
 *   · enroll answers with missing / not-allowed programs and a device token
 *   · check-in needs the token for THAT device; re-enroll keeps the record
 *   · holder comes from a live allocation with the same serial; manual wins
 *   · a rule change re-checks stored machines straight away
 *   · another company's device is a 404; only retired devices can be deleted
 *   · controls: settings validation, policy poll, USB unlock/lock (never while
 *     the holder is serving notice), remote link is admin-only and logged
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

if (!process.env.DATABASE_URL) {
  const here = dirname(fileURLToPath(import.meta.url));
  const envText = readFileSync(resolve(here, '../../.env'), 'utf8');
  const pw = envText.match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (!pw) throw new Error('DB_PASSWORD not found in backend/.env — this suite needs a real database.');
  process.env.DB_PASSWORD = pw;
}

const { default: pool } = await import('../config/db.js');
const { default: request } = await import('supertest');
const { buildApp } = await import('./helpers/testApp.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser } = await import('./helpers/isolatedCompany.js');
const { verifyToken } = await import('../middlewares/auth.middleware.js');
const { default: userRouter, deviceRouter } = await import('../modules/assets/itDevices.routes.js');
const { decodeMeshCookie } = await import('../modules/assets/meshRemote.js');

// The developer's backend/.env may configure MeshCentral pass-through; each
// remote test sets exactly what it needs and this restores the rest.
const MESH_ENV = ['MESHCENTRAL_INTERNAL_URL', 'MESHCENTRAL_DOMAIN', 'MESHCENTRAL_VIEW_USER', 'MESHCENTRAL_CONTROL_USER', 'MESHCENTRAL_LOGIN_KEY'];
const savedMeshEnv = Object.fromEntries(MESH_ENV.map((k) => [k, process.env[k]]));
const setMeshEnv = (on) => {
  for (const k of MESH_ENV) delete process.env[k];
  if (on) Object.assign(process.env, {
    MESHCENTRAL_INTERNAL_URL: 'https://127.0.0.1:1', MESHCENTRAL_DOMAIN: 'remote', MESHCENTRAL_VIEW_USER: 'pulseview',
    MESHCENTRAL_CONTROL_USER: 'pulsecontrol', MESHCENTRAL_LOGIN_KEY: 'ab'.repeat(80),
  });
};

const PREFIX = 'ZZITD';
let co; let other; let app; let empId; let allocId; let key;

const cleanup = async (cid) => {
  await pool.query(`DELETE FROM it_devices WHERE company_id = $1`, [cid]);
  await pool.query(`DELETE FROM it_device_settings WHERE company_id = $1`, [cid]);
  await pool.query(`DELETE FROM exit_requests WHERE employee_id IN (SELECT id FROM employees WHERE company_id = $1)`, [cid]);
  await pool.query(`DELETE FROM it_software_rules WHERE company_id = $1`, [cid]);
  await pool.query(`DELETE FROM it_device_enrollment_keys WHERE company_id = $1`, [cid]);
  await pool.query(`DELETE FROM employee_asset_allocations WHERE company_id = $1`, [cid]);
  await pool.query(`DELETE FROM employees WHERE company_id = $1`, [cid]);
  await dropIsolatedCompany(pool, cid);
};

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) await cleanup(id);
  co = await createIsolatedCompany(pool, PREFIX);
  other = await createIsolatedCompany(pool, PREFIX);
  empId = (await pool.query(
    `INSERT INTO employees (company_id, office_id, first_name, last_name, company_email, department, designation, status, joining_date)
     VALUES ($1,'EMP907101','ZZ','Holder',$2,'IT','Engineer','Active','2026-01-01') RETURNING id`,
    [co.companyId, `emp907101@${co.code.toLowerCase()}.invalid`])).rows[0].id;
  allocId = (await pool.query(
    `INSERT INTO employee_asset_allocations (company_id, employee_id, asset_type, asset_name, serial_number, status, allocated_date)
     VALUES ($1,$2,'Laptop','ZZ Laptop',' zz-sn-001 ','allocated','2026-01-02') RETURNING id`,
    [co.companyId, empId])).rows[0].id;
  app = buildApp(['/api/it-devices', deviceRouter], ['/api/it-devices', verifyToken, userRouter]);
});

afterAll(async () => {
  for (const [k, v] of Object.entries(savedMeshEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  if (co) await cleanup(co.companyId);
  if (other) await cleanup(other.companyId);
});

const as = (c) => ({ Authorization: `Bearer ${c.token()}` });
const api = (c = co) => ({
  get: (p) => request(app).get(`/api/it-devices${p}`).set(as(c)),
  post: (p, b) => request(app).post(`/api/it-devices${p}`).set(as(c)).send(b),
  put: (p, b) => request(app).put(`/api/it-devices${p}`).set(as(c)).send(b),
  del: (p) => request(app).delete(`/api/it-devices${p}`).set(as(c)),
});
const report = (over = {}) => ({
  device_uid: 'SN-ZZ-SN-001',
  device: { hostname: 'ZZ-LT-01', device_type: 'Laptop', serial_number: 'ZZ-SN-001', antivirus_on: true, firewall_on: true, bitlocker_on: true, ...over.device },
  software: over.software ?? [{ name: 'Google Chrome', version: '131' }, { name: 'uTorrent', version: '3.6' }, { name: 'Google Chrome', version: '131' }],
});
const enroll = (k, body = report()) => request(app).post('/api/it-devices/agent/enroll').set('X-Enrollment-Key', k).send(body);
const checkin = (token, body = report()) => request(app).post('/api/it-devices/agent/checkin').set('X-Device-Token', token).send(body);

describe('Laptops & Desktops', () => {
  let token; let deviceId;

  it('creates rules and a key; the raw key is returned once', async () => {
    expect((await api().post('/rules', { name: 'Chrome', rule_type: 'required' })).status).toBe(201);
    expect((await api().post('/rules', { name: 'Zoom', rule_type: 'required', winget_id: 'Zoom.Zoom' })).status).toBe(201);
    expect((await api().post('/rules', { name: 'uTorrent', rule_type: 'blocked' })).status).toBe(201);
    expect((await api().post('/rules', { name: 'Bad', rule_type: 'maybe' })).status).toBe(400);
    expect((await api().post('/rules', { name: 'Bad', rule_type: 'required', winget_id: 'x; rm -rf' })).status).toBe(400);
    const k = await api().post('/keys', { label: 'ZZ key' });
    expect(k.status).toBe(201);
    key = k.body.data.key;
    expect(key).toMatch(/^pdk_/);
    const list = await api().get('/keys');
    expect(JSON.stringify(list.body)).not.toContain(key);
  });

  it('enroll refuses a wrong key and accepts the right one', async () => {
    expect((await enroll('pdk_wrong')).status).toBe(401);
    const r = await enroll(key);
    expect(r.status).toBe(201);
    expect(r.body.compliance_status).toBe('non_compliant');
    expect(r.body.missing).toEqual([{ name: 'Zoom', winget_id: 'Zoom.Zoom' }]);
    expect(r.body.blocked).toEqual(['uTorrent']);
    token = r.body.device_token;
    deviceId = r.body.device_id;
    expect(token).toBeTruthy();
  });

  it('links the holder from the live allocation with the same serial (trimmed, any case)', async () => {
    const d = (await api().get(`/${deviceId}`)).body.data;
    expect(d.employee_id).toBe(empId);
    expect(d.asset_allocation_id).toBe(allocId);
    expect(d.holder_source).toBe('serial');
    expect(d.software).toHaveLength(2); // duplicate row dropped
    expect(d).not.toHaveProperty('token_hash');
  });

  it('check-in needs the right token for this device', async () => {
    expect((await checkin('nope')).status).toBe(401);
    expect((await checkin(token, { ...report(), device_uid: 'SN-OTHER' })).status).toBe(401);
    const r = await checkin(token, report({ software: [{ name: 'Google Chrome' }, { name: 'Zoom Workplace' }] }));
    expect(r.status).toBe(200);
    expect(r.body.compliance_status).toBe('compliant');
  });

  it('a rule change re-checks stored machines', async () => {
    const r = await api().post('/rules', { name: '7-Zip', rule_type: 'required' });
    expect(r.body.rechecked).toBe(1);
    const d = (await api().get(`/${deviceId}`)).body.data;
    expect(d.compliance_status).toBe('non_compliant');
    expect(d.issues.map((i) => i.text)).toEqual(['Not installed: 7-Zip']);
  });

  it('a manual holder survives check-ins; clearing it returns to the serial match', async () => {
    const other2 = (await pool.query(
      `INSERT INTO employees (company_id, office_id, first_name, last_name, company_email, department, designation, status, joining_date)
       VALUES ($1,'EMP907102','ZZ','Manual',$2,'IT','Engineer','Active','2026-01-01') RETURNING id`,
      [co.companyId, `emp907102@${co.code.toLowerCase()}.invalid`])).rows[0].id;
    expect((await api().put(`/${deviceId}`, { employee_id: other2 })).body.data.holder_source).toBe('manual');
    await checkin(token);
    expect((await api().get(`/${deviceId}`)).body.data.employee_id).toBe(other2);
    const cleared = (await api().put(`/${deviceId}`, { employee_id: null })).body.data;
    expect(cleared.employee_id).toBe(empId);
    expect(cleared.holder_source).toBe('serial');
  });

  it('re-enrolling keeps the record and replaces the token', async () => {
    const r = await enroll(key);
    expect(r.status).toBe(200);
    expect(r.body.device_id).toBe(deviceId);
    expect((await checkin(token)).status).toBe(401);
    token = r.body.device_token;
    expect((await checkin(token)).status).toBe(200);
    const h = (await api().get(`/${deviceId}`)).body.data.history;
    expect(h.map((x) => x.kind)).toContain('enroll');
  });

  it("another company cannot see or change this company's device", async () => {
    expect((await api(other).get(`/${deviceId}`)).status).toBe(404);
    expect((await api(other).put(`/${deviceId}`, { notes: 'x' })).status).toBe(404);
    expect((await api(other).get('')).body.data).toHaveLength(0);
    expect((await api(other).put(`/${deviceId}`, { employee_id: empId })).status).toBe(404);
  });

  it('controls settings are validated and only admins may change them', async () => {
    expect((await api().put('/settings', { remote_url: 'ftp://x' })).status).toBe(400);
    expect((await api().put('/settings', { nas_share: 'C:\\data' })).status).toBe(400);
    expect((await api().put('/settings', { nas_drive_letter: 'C' })).status).toBe(400);
    expect((await api().put('/settings', { redirect_folders: true })).status).toBe(400);
    const hr = await addUser(pool, co, { label: 'hr', roleCode: 'hr_manager' });
    expect((await request(app).put('/api/it-devices/settings').set(as(hr)).send({ usb_policy: 'allow' })).status).toBe(403);
    const r = await api().put('/settings', {
      remote_url: 'https://mesh.zz.invalid/', remote_agent_url: 'https://mesh.zz.invalid/meshagents?id=4',
      usb_policy: 'block', nas_share: '\\\\NAS01\\staff', nas_drive_letter: 'z',
      redirect_folders: true, redirect_root: '\\\\NAS01\\home', redirect_applies_to: 'Laptop',
    });
    expect(r.status).toBe(200);
    expect(r.body.data.remote_url).toBe('https://mesh.zz.invalid');
    expect(r.body.data.nas_drive_letter).toBe('Z');
  });

  it('the policy poll needs the device token and returns the controls', async () => {
    expect((await request(app).post('/api/it-devices/agent/policy').set('X-Device-Token', 'nope').send({ device_uid: 'SN-ZZ-SN-001' })).status).toBe(401);
    const r = await request(app).post('/api/it-devices/agent/policy').set('X-Device-Token', token)
      .send({ device_uid: 'SN-ZZ-SN-001', state: { usb_state: 'blocked', remote_agent_on: true, folders_on_nas: 'yes', nas_reachable: true } });
    expect(r.status).toBe(200);
    expect(r.body.policy).toMatchObject({ usb: 'block', usb_unlock_until: null, remote_agent_url: 'https://mesh.zz.invalid/meshagents?id=4',
      nas: { share: '\\\\NAS01\\staff', drive_letter: 'Z', redirect: true } });
    const d = (await api().get(`/${deviceId}`)).body.data;
    expect(d).toMatchObject({ usb_state: 'blocked', remote_agent_on: true, folders_on_nas: null, nas_reachable: true });
  });

  it('serves the one check script, and every policy names its version and fingerprint (self-update)', async () => {
    const s = await request(app).get('/api/it-devices/agent/script').buffer(true).parse((res, cb) => {
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(s.status).toBe(200);
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(s.body).digest('hex');
    expect(s.headers['x-agent-sha256']).toBe(sha);
    expect(s.body.toString('latin1')).toContain(`$AgentVersion = '${s.headers['x-agent-version']}'`);
    const p = await request(app).post('/api/it-devices/agent/policy').set('X-Device-Token', token)
      .send({ device_uid: 'SN-ZZ-SN-001', state: { agent_version: '1.0.0' } });
    expect(p.body.policy.agent).toEqual({ version: s.headers['x-agent-version'], sha256: sha });
    expect((await api().get(`/${deviceId}`)).body.data.agent_version).toBe('1.0.0');
  });

  it('USB unlock needs a reason and 1–72 h, reaches the policy, and can be locked again', async () => {
    expect((await api().post(`/${deviceId}/usb`, { action: 'unlock', hours: 2 })).status).toBe(400);
    expect((await api().post(`/${deviceId}/usb`, { action: 'unlock', hours: 99, reason: 'copy drivers' })).status).toBe(400);
    expect((await api().post(`/${deviceId}/usb`, { action: 'unlock', hours: 2, reason: 'copy drivers' })).status).toBe(200);
    const p = await request(app).post('/api/it-devices/agent/policy').set('X-Device-Token', token).send({ device_uid: 'SN-ZZ-SN-001' });
    expect(p.body.policy.usb).toBe('allow');
    expect(p.body.policy.usb_unlock_until).toBeTruthy();
    expect((await api().post(`/${deviceId}/usb`, { action: 'lock' })).status).toBe(200);
    const p2 = await request(app).post('/api/it-devices/agent/policy').set('X-Device-Token', token).send({ device_uid: 'SN-ZZ-SN-001' });
    expect(p2.body.policy.usb).toBe('block');
  });

  it('a holder serving notice never gets USB, even inside an unlock window', async () => {
    expect((await api().post(`/${deviceId}/usb`, { action: 'unlock', hours: 4, reason: 'before notice' })).status).toBe(200);
    await pool.query(`INSERT INTO exit_requests (employee_id, separation_type, reason, last_working_date, resignation_date, notice_period, status)
                      VALUES ($1, 'Resignation', 'ZZ test', '2027-01-31', '2026-12-01', 60, 'pending')`, [empId]);
    const d = (await api().get(`/${deviceId}`)).body.data;
    expect(d.on_notice).toBe(true);
    expect(d.policy.usb).toBe('block');
    const p = await request(app).post('/api/it-devices/agent/policy').set('X-Device-Token', token).send({ device_uid: 'SN-ZZ-SN-001' });
    expect(p.body.policy.usb).toBe('block');
    expect((await api().post(`/${deviceId}/usb`, { action: 'unlock', hours: 1, reason: 'please' })).status).toBe(409);
    expect((await api().get('?notice=1')).body.data.map((x) => x.id)).toEqual([deviceId]);
  });

  it('remote view: admins only, needs a reason, is logged, returns the MeshCentral link', async () => {
    const hr = await addUser(pool, co, { label: 'hr2', roleCode: 'hr_manager' });
    expect((await request(app).post(`/api/it-devices/${deviceId}/remote`).set(as(hr)).send({ mode: 'view', reason: 'check files' })).status).toBe(403);
    expect((await api().post(`/${deviceId}/remote`, { mode: 'view' })).status).toBe(400);
    expect((await api(other).post(`/${deviceId}/remote`, { mode: 'view', reason: 'check files' })).status).toBe(404);
    setMeshEnv(false); // no pass-through configured: the server address, in a new tab
    const r = await api().post(`/${deviceId}/remote`, { mode: 'control', reason: 'check files before exit' });
    expect(r.status).toBe(200);
    expect(r.body.url).toBe('https://mesh.zz.invalid/?gotodevicename=ZZ-LT-01&viewmode=11');
    const d = (await api().get(`/${deviceId}`)).body.data;
    expect(d.actions.map((a) => a.action)).toEqual(['remote_control', 'usb_unlock', 'usb_lock', 'usb_unlock']);
    expect(d.actions[0].user_name).toBeTruthy();
    expect((await api().get('/actions')).body.data).toHaveLength(4);
  });

  it('inside Pulse: a one-time signed path as the view-only or the control MeshCentral user', async () => {
    setMeshEnv(true);
    const view = await api().post(`/${deviceId}/remote`, { mode: 'view', reason: 'Outlook not opening' });
    expect(view.status).toBe(200);
    expect(view.body.url).toBeUndefined();
    const u = new URL(view.body.embed_path, 'http://pulse.invalid');
    expect(u.pathname).toBe('/remote/');
    expect(Object.fromEntries([...u.searchParams].filter(([k]) => k !== 'login'))).toEqual({ gotodevicename: 'ZZ-LT-01', viewmode: '11', hide: '5' });
    const cookie = decodeMeshCookie(u.searchParams.get('login'), 'ab'.repeat(80));
    expect(cookie).toMatchObject({ u: 'user/remote/pulseview', a: 3 });
    expect(cookie.once).toMatch(/^[0-9a-f]{24}$/);
    expect(Math.abs(cookie.time - Date.now() / 1000)).toBeLessThan(60);
    const ctl = await api().post(`/${deviceId}/remote`, { mode: 'control', reason: 'Outlook not opening' });
    const c2 = decodeMeshCookie(new URL(ctl.body.embed_path, 'http://pulse.invalid').searchParams.get('login'), 'ab'.repeat(80));
    expect(c2.u).toBe('user/remote/pulsecontrol');
    expect(c2.once).not.toBe(cookie.once);
    expect((await api().get(`/${deviceId}`)).body.data).toMatchObject({ remote_ready: true, remote_embedded: true });
  });

  it('the IT Administrator (it_admin) can open screens, change controls and allocate a laptop', async () => {
    const it_ = await addUser(pool, co, { label: 'it', roleCode: 'it_admin' });
    const asIt = (m, p) => request(app)[m](`/api/it-devices${p}`).set(as(it_));
    expect((await asIt('get', `/${deviceId}`)).status).toBe(200);
    const r = await asIt('post', `/${deviceId}/remote`).send({ mode: 'view', reason: 'Outlook not opening' });
    expect(r.status).toBe(200);
    expect((await asIt('put', '/settings').send({ usb_policy: 'block', remote_url: 'https://mesh.zz.invalid' })).status).toBe(200);
    expect((await asIt('post', '/rules').send({ name: 'ZZ Notepad++', rule_type: 'required' })).status).toBe(201);
    // Asset Management accepts the role too (allocating the laptop by serial).
    const { default: assetRouter } = await import('../modules/hr/employee-assets.routes.js');
    const assetApp = buildApp(['/api/employee-assets', assetRouter]);
    const a = await request(assetApp).post('/api/employee-assets').set(as(it_))
      .send({ employee_id: empId, asset_type: 'Laptop', asset_name: 'ZZ IT laptop', serial_number: 'ZZ-SN-IT-01', allocated_date: '2026-12-09' });
    expect(a.status).toBe(201);
  });

  it('only a retired device can be deleted; retiring stops check-ins', async () => {
    expect((await api().del(`/${deviceId}`)).status).toBe(409);
    expect((await api().put(`/${deviceId}`, { status: 'retired' })).status).toBe(200);
    expect((await checkin(token)).status).toBe(401);
    expect((await api().del(`/${deviceId}`)).status).toBe(200);
  });

  it('a revoked key can no longer enroll', async () => {
    const keys = (await api().get('/keys')).body.data;
    expect((await api().del(`/keys/${keys[0].id}`)).status).toBe(200);
    expect((await enroll(key)).status).toBe(401);
  });
});
