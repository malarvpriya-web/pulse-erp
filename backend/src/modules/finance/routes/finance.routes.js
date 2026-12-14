import express from 'express';
import multer from 'multer';
import path from 'node:path';
import pool from '../db.js';
import coaRepo from '../repositories/chartOfAccounts.repository.js';
import partiesRepo from '../repositories/parties.repository.js';
import partiesService from '../services/parties.service.js';
import partyCredit from '../services/partyCredit.service.js';
import { billService, paymentService } from '../services/bill.service.js';
import receiptService from '../services/receipt.service.js';
import { postInvoicePaymentJournal } from '../services/invoicePaymentJournal.service.js';
import { monthlyPnl, expenseByAccount, resolveLedgerDims } from '../services/ledgerFigures.service.js';
import expenseRepo from '../repositories/expense.repository.js';
import journalRepo from '../repositories/journal.repository.js';
import reportsService from '../services/reports.service.js';
import invoiceController from '../controllers/invoice.controller.js';
import { requirePermission, hasRole } from '../../../middlewares/auth.middleware.js';
import { validate } from '../../../services/ValidationEngineService.js';
import { evaluateRules } from '../../../services/RuleEngineService.js';
import { logAudit } from '../../../services/AuditService.js';
import { getInvoiceStats, getBillStats } from '../finance.controller.js';
import { isDriveConfigured, ensureCustomerDocFolder, DOC_TYPES } from '../../../services/googleDrive.service.js';
import { uploadFile, LOCAL_UPLOAD_DIR } from '../../../services/StorageService.js';
import { pickUpdatable } from '../../../shared/safeUpdate.js';
import { respondError } from '../../../shared/pgErrors.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { companyOf } from '../../../shared/scope.js';
import { setDocumentCostCentre } from '../services/costCentres.service.js';
import { costAnalysis } from '../services/costAnalysis.service.js';
import { breakEven } from '../services/breakEven.service.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// Drive subfolder labels for auto-provisioning on customer creation
const CUSTOMER_DRIVE_FOLDERS = [
  '01 Opportunities', '02 Quotations', '03 Purchase Orders', '04 Contracts',
  '05 Drawings', '06 BOM', '07 FAT Reports', '08 SAT Reports',
  '09 Commissioning Reports', '10 Service Reports', '11 AMC',
  '12 Invoices', '13 Travel Claims', '14 Correspondence',
];

async function _autoProvisionDriveForCustomer(party, companyId) {
  if (!isDriveConfigured()) return;
  const customerType = (party.type || party.party_type || '').toLowerCase();
  if (!customerType.includes('customer')) return;

  const cleanName = (party.name || party.party_name || '').replace(/[^a-zA-Z0-9\s\-_.]/g, '').trim();
  if (!cleanName) return;

  for (const label of CUSTOMER_DRIVE_FOLDERS) {
    try {
      const folderId = await ensureCustomerDocFolder(cleanName, label, companyId);
      const folderUrl = `https://drive.google.com/drive/folders/${folderId}`;
      await pool.query(
        `INSERT INTO customer_drive_folders
           (company_id, customer_id, customer_name, doc_type, drive_folder_id, drive_folder_url)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (company_id, customer_name, doc_type)
         DO UPDATE SET drive_folder_id = EXCLUDED.drive_folder_id,
                       drive_folder_url = EXCLUDED.drive_folder_url,
                       customer_id = EXCLUDED.customer_id,
                       updated_at = NOW()`,
        [companyId, party.id, cleanName, label, folderId, folderUrl]
      );
    } catch (_) { /* Drive errors must not affect party creation */ }
  }
}

const router = express.Router();

// Most of the chart is the shared standard template (company_id NULL) that
// every company posts to. A change to one of those rows changes it for every
// company, so only the Super Admin may make it (1 Dec 26).
async function sharedTemplateGuard(req, id) {
  const { rows: [a] } = await pool.query(`SELECT company_id FROM chart_of_accounts WHERE id = $1`, [id]);
  if (!a) return { status: 404, body: { error: 'Account not found.' } };
  if (a.company_id == null && !hasRole(req, 'super_admin', 'superadmin')) {
    return { status: 403, body: { code: 'SHARED_TEMPLATE_ACCOUNT',
      error: 'This is a standard account shared by every company. Only the Super Admin can change it; add your own account instead.' } };
  }
  return null;
}

// Chart of Accounts
router.post('/accounts/seed-defaults', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const accounts = await coaRepo.seedDefaults(companyId);
    res.json({ seeded: accounts.length, accounts });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/accounts', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { valid, errors } = await validate('finance', req.body, { partial: false });
    if (!valid) return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'finance', errors });
    const companyId = req.scope?.company_id ?? null;
    const account = await coaRepo.create({ ...req.body, company_id: companyId });
    res.status(201).json(account);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/accounts', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const accounts = await coaRepo.findAll(companyId);
    res.json(accounts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/accounts/tree', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const tree = await coaRepo.findTree(companyId);
    res.json(tree);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// CSV import for the Chart of Accounts. ChartOfAccounts.jsx has always shown an
// Import button that posted a multipart file here, but the route did not exist —
// every import returned 404 and the toast reported a generic failure. Unlike
// /parties/import (which takes pre-parsed JSON rows) this one receives the raw
// file, because that is what the button sends.
router.post('/accounts/import', requirePermission('finance', 'add'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file provided' });
  try {
    const companyId = req.scope?.company_id ?? null;
    const text = req.file.buffer.toString('utf8');
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return res.status(422).json({ error: 'The file has a header but no rows' });

    // Minimal CSV split — quoted fields may contain commas.
    const splitRow = (line) => {
      const out = []; let cur = ''; let inQ = false;
      for (const ch of line) {
        if (ch === '"') { inQ = !inQ; continue; }
        if (ch === ',' && !inQ) { out.push(cur.trim()); cur = ''; continue; }
        cur += ch;
      }
      out.push(cur.trim());
      return out;
    };

    const headers = splitRow(lines[0]).map(h => h.toLowerCase().replace(/\s+/g, '_'));
    const idx = (...names) => {
      for (const n of names) { const i = headers.indexOf(n); if (i !== -1) return i; }
      return -1;
    };
    const iCode = idx('code', 'account_code');
    const iName = idx('name', 'account_name');
    const iType = idx('account_type', 'type');
    const iDesc = idx('description');
    if (iCode === -1 || iName === -1) {
      return res.status(422).json({ error: 'The file needs at least a code and a name column' });
    }

    const results = { imported: 0, errors: [] };
    for (let r = 1; r < lines.length; r++) {
      const cells = splitRow(lines[r]);
      const code = (cells[iCode] || '').trim();
      const name = (cells[iName] || '').trim();
      try {
        if (!code || !name) throw new Error('code and name are both required');
        await coaRepo.create({
          code,
          name,
          account_type: iType !== -1 ? (cells[iType] || '').trim() || 'Asset' : 'Asset',
          description:  iDesc !== -1 ? (cells[iDesc] || '').trim() || null : null,
          company_id:   companyId,
        });
        results.imported++;
      } catch (err) {
        results.errors.push({
          row: r + 1,
          code: code || '—',
          error: err.code === '23505' ? 'An account with this code already exists' : err.message,
        });
      }
    }
    res.json(results);
  } catch (error) {
    respondError(res, error);
  }
});

router.put('/accounts/:id', requirePermission('finance', 'edit'), captureBefore('chart_of_accounts'), async (req, res) => {
  try {
    const { valid, errors } = await validate('finance', req.body, { partial: true });
    if (!valid) return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'finance', errors });
    const companyId = req.scope?.company_id ?? null;
    const sharedErr = await sharedTemplateGuard(req, req.params.id);
    if (sharedErr) return res.status(sharedErr.status).json(sharedErr.body);
    // Deactivating an account that still carries a balance hides money from
    // every picker while it stays in the reports.
    if (req.body.is_active === false) {
      const { rows: [b] } = await pool.query(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::numeric AS net
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
          WHERE jl.account_id = $1 AND je.status = 'posted' AND je.deleted_at IS NULL
            AND ($2::int IS NULL OR je.company_id = $2::int)`, [req.params.id, companyId]);
      if (Math.abs(parseFloat(b.net)) >= 0.01) {
        return res.status(409).json({ code: 'ACCOUNT_HAS_BALANCE',
          error: 'This account still has a balance. Move the balance to another account with a journal entry before deactivating it.' });
      }
    }
    const account = await coaRepo.update(req.params.id, req.body, companyId);
    if (!account) return res.status(404).json({ error: 'Account not found.' });
    res.json(account);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/accounts/:id', requirePermission('finance', 'delete'), captureBefore('chart_of_accounts'), async (req, res) => {
  try {
    const sharedErr = await sharedTemplateGuard(req, req.params.id);
    if (sharedErr) return res.status(sharedErr.status).json(sharedErr.body);
    const gone = await coaRepo.softDelete(req.params.id, req.scope?.company_id ?? null);
    if (!gone) return res.status(404).json({ error: 'Account not found.' });
    res.json({ message: 'Account deactivated' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Parties (Customers & Suppliers) — rebuilt 2 Dec 26 ──────────────────────
// Every route is scoped with companyOf(req) (the single-party routes took any
// id from any company), balances come from parties.service (receivable = the
// Receivables rule, payable = the Payables rule), and create / edit / import
// share one validation and one duplicate check.
const partyErr = (res, error) => {
  if (error.status && error.status < 500) {
    return res.status(error.status).json({
      error: error.message, ...(error.code ? { code: error.code } : {}),
      ...(error.errors ? { errors: error.errors } : {}), ...(error.existing ? { existing: error.existing } : {}),
    });
  }
  return respondError(res, error);
};
const partyOr404 = async (req, res) => {
  const party = await partiesService.getParty(req.params.id, companyOf(req));
  if (!party) { res.status(404).json({ error: 'Party not found' }); return null; }
  return party;
};

router.post('/parties', requirePermission('finance', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    const companyId = companyOf(req);
    const clean = partiesService.cleanParty(req.body);
    await partiesService.assertNotDuplicate(client, {
      companyId, name: clean.name, gstin: clean.gstin, confirmName: req.body?.confirm_duplicate === true,
    });
    await client.query('BEGIN');
    const partyCode = await partiesRepo.getNextCode(clean.party_type, client);
    const created = await partiesRepo.create({ ...clean, party_code: partyCode, company_id: companyId }, client);
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: created.id, recordType: 'party', action: 'create', newData: created, req });
    const ruleResults = await evaluateRules('finance', created).catch(() => []);
    const ruleAlerts = ruleResults.filter(r => r.triggered);
    const party = await partiesService.getParty(created.id, companyId);
    res.status(201).json({ ...party, ...(ruleAlerts.length ? { rule_alerts: ruleAlerts } : {}) });
    // Fire-and-forget: auto-provision Google Drive folders for new customers
    _autoProvisionDriveForCustomer(created, companyId).catch(() => {});
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505' && /gstin/i.test(error.detail || error.constraint || '')) {
      return res.status(409).json({ error: 'Another party in this company already has this GSTIN', code: 'DUPLICATE_GSTIN' });
    }
    partyErr(res, error);
  } finally { client.release(); }
});

router.get('/parties', requirePermission('finance', 'view'), async (req, res) => {
  try {
    // `type` is what most callers (Quotations/SalesOrders/Subscriptions) send;
    // `party_type` is the column name. Both are accepted.
    const { type, party_type, is_active } = req.query;
    const parties = await partiesService.listParties({
      companyId: companyOf(req), partyType: party_type || type, isActive: is_active,
    });
    res.json(parties);
  } catch (error) {
    respondError(res, error);
  }
});

// Lets the form warn while typing, before Save ("Gamma Corp already exists").
router.get('/parties/check-duplicate', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const gstin = req.query.gstin ? String(req.query.gstin).trim().toUpperCase() : null;
    const name = req.query.name ? String(req.query.name).trim() : null;
    const excludeId = /^[0-9a-f-]{36}$/i.test(String(req.query.exclude_id || '')) ? req.query.exclude_id : null;
    const dup = await partiesService.findDuplicate(pool, { companyId: companyOf(req), name, gstin, excludeId });
    res.json({ duplicate: dup });
  } catch (error) { respondError(res, error); }
});

router.get('/parties/:id', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const party = await partyOr404(req, res);
    if (party) res.json(party);
  } catch (error) {
    respondError(res, error);
  }
});

router.get('/parties/:id/outstanding', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const party = await partyOr404(req, res);
    if (!party) return;
    res.json({ outstanding_balance: party.outstanding_balance, receivable: party.receivable, payable: party.payable });
  } catch (error) {
    respondError(res, error);
  }
});

const updateParty = async (req, res) => {
  const client = await pool.connect();
  try {
    const companyId = companyOf(req);
    const before = await partiesService.getParty(req.params.id, companyId, client);
    if (!before) return res.status(404).json({ error: 'Party not found' });
    const clean = partiesService.cleanParty(req.body, { partial: true, current: before });
    // Only send what actually changed, so an untouched field is never rewritten.
    const patch = Object.fromEntries(Object.entries(clean).filter(([k, v]) => {
      const was = before[k];
      if (typeof v === 'number' || typeof was === 'number') return Number(v ?? 0) !== Number(was ?? 0);
      return (v ?? null) !== (was ?? null);
    }));
    if ('party_type' in patch) await partiesService.assertTypeChangeAllowed(client, before, patch.party_type);
    if ('name' in patch || 'gstin' in patch) {
      await partiesService.assertNotDuplicate(client, {
        companyId, excludeId: before.id,
        name: 'name' in patch ? patch.name : null,
        gstin: 'gstin' in patch ? patch.gstin : null,
        confirmName: req.body?.confirm_duplicate === true,
      });
    }
    await partiesRepo.update(before.id, patch, client);
    const party = await partiesService.getParty(before.id, companyId, client);
    if (Object.keys(patch).length) {
      logAudit({ userId: req.user?.userId, module: 'finance', recordId: before.id, recordType: 'party', action: 'update',
        oldData: Object.fromEntries(Object.keys(patch).map(k => [k, before[k]])), newData: patch, req });
    }
    res.json(party);
  } catch (error) {
    if (error.code === '23505' && /gstin/i.test(error.detail || error.constraint || '')) {
      return res.status(409).json({ error: 'Another party in this company already has this GSTIN', code: 'DUPLICATE_GSTIN' });
    }
    partyErr(res, error);
  } finally { client.release(); }
};
router.put('/parties/:id', requirePermission('finance', 'edit'), captureBefore('parties'), updateParty);
router.patch('/parties/:id', requirePermission('finance', 'edit'), captureBefore('parties'), updateParty);

// A party nothing refers to (a typo, a duplicate entered by mistake) can be
// deleted; one with any document is history and can only be deactivated.
router.delete('/parties/:id', requirePermission('finance', 'delete'), async (req, res) => {
  try {
    const party = await partyOr404(req, res);
    if (!party) return;
    await partiesService.assertDeletable(pool, party.id);
    await partiesRepo.softDelete(party.id);
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: party.id, recordType: 'party', action: 'delete', oldData: party, req });
    res.json({ success: true });
  } catch (error) { partyErr(res, error); }
});

// The party's account: every invoice, receipt, credit note, bill, payment and
// debit note with a running balance, for a date range (default: all to today).
const ledgerHandler = async (req, res) => {
  try {
    const party = await partyOr404(req, res);
    if (!party) return;
    const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
    const from = isDate(req.query.from) ? req.query.from : null;
    const to = isDate(req.query.to) ? req.query.to : null;
    if (from && to && from > to) return res.status(400).json({ error: 'From date is after To date' });
    res.json(await partiesService.partyLedger(party, companyOf(req), { from, to }));
  } catch (error) { respondError(res, error); }
};
router.get('/parties/:id/ledger', requirePermission('finance', 'view'), ledgerHandler);
// Old paths kept as aliases of the one ledger (there were two half-ledgers:
// /transactions listed invoices and bills only, /statement invoices and
// receipts only, the last 90 days, and nothing on the screen called it).
router.get('/parties/:id/transactions', requirePermission('finance', 'view'), ledgerHandler);
router.get('/parties/:id/statement', requirePermission('finance', 'view'), ledgerHandler);

router.get('/parties/:id/ageing', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const party = await partyOr404(req, res);
    if (!party) return;
    res.json(await partiesService.partyAgeing(party.id, companyOf(req)));
  } catch (error) {
    respondError(res, error);
  }
});

// ── Customer credit — limit, terms, hold (the ONE store, 2 Dec 26) ─────────
// Sales → Credit Control writes the same fields through partyCredit.service.
router.get('/parties/:id/credit', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const pos = await partyCredit.creditPosition(req.params.id, companyOf(req));
    if (!pos) return res.status(404).json({ error: 'Party not found' });
    res.json(pos);
  } catch (error) { respondError(res, error); }
});
router.patch('/parties/:id/credit', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const { before, after } = await partyCredit.setCredit(req.params.id, companyOf(req), req.body || {}, actor(req));
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: after.party_id, recordType: 'party_credit', action: 'update',
      oldData: { credit_limit: before.credit_limit, payment_terms: before.payment_terms, credit_hold: before.credit_hold, credit_hold_reason: before.credit_hold_reason },
      newData: { credit_limit: after.credit_limit, payment_terms: after.payment_terms, credit_hold: after.credit_hold, credit_hold_reason: after.credit_hold_reason }, req });
    res.json(await partiesService.getParty(after.party_id, companyOf(req)));
  } catch (error) { partyErr(res, error); }
});

// ── Party documents (GST certificate, PAN, cancelled cheque, agreement…) ──
// The Documents tab posted here for years; the route did not exist and the
// error was swallowed, so nothing was ever kept.
const PARTY_DOC_TYPES = ['GST Certificate', 'PAN Card', 'Cancelled Cheque', 'MSME Certificate', 'Agreement', 'KYC', 'Other'];
const PARTY_DOC_MIME = /^(application\/pdf|image\/(png|jpeg|webp)|application\/(msword|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet))|application\/vnd\.ms-excel|text\/csv)$/;

router.get('/parties/:id/documents', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const party = await partyOr404(req, res);
    if (!party) return;
    const { rows } = await pool.query(
      `SELECT d.id, d.doc_type, d.file_name, d.mime_type, d.file_size, d.notes, d.created_at,
              COALESCE(NULLIF(TRIM(u.name), ''), u.email) AS uploaded_by_name
         FROM party_documents d
         LEFT JOIN users u ON u.id = d.uploaded_by
        WHERE d.party_id = $1 AND d.deleted_at IS NULL
        ORDER BY d.created_at DESC`, [party.id]);
    res.json({ documents: rows, doc_types: PARTY_DOC_TYPES });
  } catch (error) { respondError(res, error); }
});

router.post('/parties/:id/documents', requirePermission('finance', 'edit'), upload.single('file'), async (req, res) => {
  try {
    const party = await partyOr404(req, res);
    if (!party) return;
    if (!req.file) return res.status(400).json({ error: 'Choose a file to upload' });
    if (!PARTY_DOC_MIME.test(req.file.mimetype)) {
      return res.status(415).json({ error: 'Only PDF, image (PNG/JPG/WebP), Word, Excel or CSV files can be attached' });
    }
    const docType = PARTY_DOC_TYPES.includes(req.body.doc_type) ? req.body.doc_type : 'Other';
    const url = await uploadFile(req.file.buffer, req.file.originalname, req.file.mimetype);
    const { rows: [doc] } = await pool.query(
      `INSERT INTO party_documents (company_id, party_id, doc_type, file_name, file_url, mime_type, file_size, notes, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id, doc_type, file_name, mime_type, file_size, notes, created_at`,
      [companyOf(req), party.id, docType, req.file.originalname.slice(0, 255), url, req.file.mimetype,
       req.file.size, (req.body.notes || '').trim() || null, actor(req)]);
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: party.id, recordType: 'party_document', action: 'create', newData: doc, req });
    res.status(201).json(doc);
  } catch (error) { respondError(res, error); }
});

router.get('/parties/:id/documents/:docId/download', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const party = await partyOr404(req, res);
    if (!party) return;
    const { rows: [doc] } = await pool.query(
      `SELECT * FROM party_documents WHERE id = $1 AND party_id = $2 AND deleted_at IS NULL`,
      [parseInt(req.params.docId, 10) || 0, party.id]);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (doc.file_url.startsWith('/uploads/')) {
      const filePath = path.join(LOCAL_UPLOAD_DIR, path.basename(doc.file_url));
      res.setHeader('Content-Disposition', `inline; filename="${doc.file_name.replace(/"/g, '')}"`);
      if (doc.mime_type) res.type(doc.mime_type);
      return res.sendFile(filePath, (err) => { if (err && !res.headersSent) res.status(404).json({ error: 'File is missing from storage' }); });
    }
    res.redirect(doc.file_url);
  } catch (error) { respondError(res, error); }
});

router.delete('/parties/:id/documents/:docId', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const party = await partyOr404(req, res);
    if (!party) return;
    const { rows: [doc] } = await pool.query(
      `UPDATE party_documents SET deleted_at = NOW() WHERE id = $1 AND party_id = $2 AND deleted_at IS NULL RETURNING id, file_name`,
      [parseInt(req.params.docId, 10) || 0, party.id]);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: party.id, recordType: 'party_document', action: 'delete', oldData: doc, req });
    res.json({ success: true });
  } catch (error) { respondError(res, error); }
});

// Bulk import from the CSV template. Each row gets the same validation and
// duplicate check as Add Party (against the database AND the rows above it in
// the same file); a bad row is reported, the others still import.
router.post('/parties/import', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const rows = req.body.rows;
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(422).json({ error: 'No rows provided' });
    }
    if (rows.length > 2000) return res.status(422).json({ error: 'At most 2000 rows per import' });
    const results = { imported: 0, errors: [] };
    const seenNames = new Set();
    const seenGstins = new Set();
    const norm = (s) => String(s || '').toLowerCase().replace(/\b(private|pvt|limited|ltd|llp|inc|incorporated|corporation|corp|company|co)\b/g, '').replace(/[^a-z0-9]/g, '');
    for (const [i, row] of rows.entries()) {
      const client = await pool.connect();
      try {
        const clean = partiesService.cleanParty({
          party_type: row.type || row.party_type || 'Customer',
          name: row.name,
          contact_person: row.contact_person,
          designation: row.designation,
          email: row.email,
          phone: row.phone,
          mobile: row.mobile,
          website: row.website,
          gstin: row.gstin,
          pan: row.pan,
          msme_number: row.msme_number,
          industry: row.industry,
          address: row.billing_address || row.address,
          city: row.city,
          state: row.state,
          pincode: row.pincode,
          country: row.country || 'India',
          payment_terms: row.payment_terms === undefined || row.payment_terms === '' ? 30 : row.payment_terms,
          credit_limit: row.credit_limit === undefined || row.credit_limit === '' ? null : row.credit_limit,
          currency: row.currency || 'INR',
          bank_name: row.bank_name,
          bank_account: row.account_number || row.bank_account,
          ifsc: row.ifsc_code || row.ifsc,
          notes: row.notes,
        });
        const key = norm(clean.name);
        if (seenNames.has(key)) throw Object.assign(new Error('appears twice in this file'), { status: 409 });
        if (clean.gstin && seenGstins.has(clean.gstin)) throw Object.assign(new Error(`GSTIN ${clean.gstin} appears twice in this file`), { status: 409 });
        await partiesService.assertNotDuplicate(client, { companyId, name: clean.name, gstin: clean.gstin });
        await client.query('BEGIN');
        const partyCode = await partiesRepo.getNextCode(clean.party_type, client);
        await partiesRepo.create({ ...clean, party_code: partyCode, company_id: companyId }, client);
        await client.query('COMMIT');
        seenNames.add(key);
        if (clean.gstin) seenGstins.add(clean.gstin);
        results.imported++;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        results.errors.push({ row: i + 1, name: row.name || '—', error: err.message });
      } finally { client.release(); }
    }
    if (results.imported) {
      logAudit({ userId: req.user?.userId, module: 'finance', recordId: null, recordType: 'party', action: 'import', newData: { imported: results.imported, failed: results.errors.length }, req });
    }
    res.json(results);
  } catch (error) {
    respondError(res, error);
  }
});

// Invoices
router.post('/invoices', requirePermission('finance', 'add'), async (req, res, next) => {
  const { valid, errors } = await validate('finance', req.body, { partial: false }).catch(() => ({ valid: true, errors: [] }));
  if (!valid) return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'finance', errors });
  next();
},
// The credit check runs inside invoiceService.createInvoice (partyCredit.service,
// 2 Dec 26). A second copy here read the limit with its own outstanding rule and
// skipped itself on any error.
invoiceController.create.bind(invoiceController));
router.get('/invoices', requirePermission('finance', 'view'), invoiceController.getAll.bind(invoiceController));

router.get('/invoices/overdue', requirePermission('finance', 'view'), invoiceController.getOverdue.bind(invoiceController));
router.get('/invoices/due-soon', requirePermission('finance', 'view'), invoiceController.getDueSoon.bind(invoiceController));
router.get('/invoices/stats', requirePermission('finance', 'view'), getInvoiceStats);
// Sales orders an invoice can name (Finance review, 2 Dec 26). The invoice form
// read /sales/orders, which needs Sales rights — the finance manager and the
// accounts executive got 403, so no invoice they raised could be tied to its
// order and the order trail lost its billing. Same company, not cancelled.
router.get('/invoices/sales-orders', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT so.id, so.order_number, so.order_date, so.total_amount, so.customer_id, so.customer_name, so.order_status
         FROM sales_orders so
        WHERE so.deleted_at IS NULL AND ($1::int IS NULL OR so.company_id = $1)
          AND LOWER(COALESCE(so.order_status, '')) NOT IN ('cancelled', 'draft')
        ORDER BY so.order_date DESC NULLS LAST, so.id DESC LIMIT 300`, [companyOf(req)]);
    res.json(rows);
  } catch (error) { respondError(res, error); }
});

router.get('/invoices/:id', requirePermission('finance', 'view'), invoiceController.getById.bind(invoiceController));

// Edit an invoice. Invoices.jsx has always had an edit drawer, but the PUT it
// posts to was never built, so saving an edit 404'd silently. Only draft and
// sent invoices are editable — once an invoice is paid or cancelled its totals
// are referenced by journal entries and receipts, and changing them there would
// desync the GL.
router.put('/invoices/:id', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const { rows: [before] } = await pool.query(
      `SELECT id, invoice_number, status, total_amount, company_id
         FROM invoices WHERE id = $1`,
      [req.params.id]
    );
    if (!before) return res.status(404).json({ error: 'Invoice not found' });
    if (companyId != null && before.company_id != null && String(before.company_id) !== String(companyId)) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    if (['paid', 'cancelled'].includes(String(before.status).toLowerCase())) {
      return res.status(409).json({
        error: `A ${String(before.status).toLowerCase()} invoice cannot be edited. Raise a credit note instead.`,
      });
    }

    // pickUpdatable validates every key against the real invoices columns, so a
    // caller cannot mass-assign status, company_id or paid_amount through here.
    // status is NOT among pickUpdatable's protected columns, so this edit was
    // the only way an invoice could be "cancelled" or "paid" — by assignment,
    // with no journal reversal, no receipt and no stock consequence. An edit
    // may move an invoice between the working states the Invoices screen
    // uses (draft / pending / sent); paying has its own route, and there is no
    // cancellation workflow (a credit note is the instrument).
    if (req.body?.status !== undefined) {
      const wanted = String(req.body.status).trim().toLowerCase();
      if (!['draft', 'pending', 'sent'].includes(wanted)) {
        return res.status(409).json({
          error: `An invoice cannot be set to '${req.body.status}' by editing it. `
               + (wanted === 'paid' ? 'Use Mark as paid.' : 'There is no invoice cancellation workflow; raise a credit note.'),
          code: 'INVOICE_STATUS_NOT_EDITABLE',
        });
      }
    }

    const safe = await pickUpdatable('invoices', req.body);
    if (Object.keys(safe).length === 0) {
      return res.status(422).json({ error: 'No updatable fields supplied' });
    }

    const keys = Object.keys(safe);
    const sets = keys.map((k, i) => `"${k}" = $${i + 1}`).join(', ');
    const vals = keys.map(k => safe[k]);
    vals.push(req.params.id);
    vals.push(companyId);

    const { rows: [updated] } = await pool.query(
      `UPDATE invoices SET ${sets}, updated_at = NOW()
        WHERE id = $${vals.length - 1} AND ($${vals.length}::int IS NULL OR company_id = $${vals.length})
        RETURNING *`,
      vals
    );
    if (!updated) return res.status(404).json({ error: 'Invoice not found' });

    // Department changed: the invoice and its posted revenue lines move with it
    // (classification only — amounts and accounts do not change). 2 Dec 26.
    if (req.body?.department !== undefined || req.body?.cost_center_id !== undefined) {
      const cc = await setDocumentCostCentre(pool, 'invoices', updated.id, updated.company_id, req.body);
      updated.cost_center_id = cc;
      await pool.query(
        `UPDATE journal_lines jl SET cost_center_id = $2
           FROM journal_entries je, chart_of_accounts c
          WHERE jl.entry_id = je.id AND je.reference_type = 'invoice' AND je.reference_id = $1::text
            AND c.id = jl.account_id AND LOWER(c.account_type) IN ('revenue', 'expense')`, [String(updated.id), cc]);
    }

    logAudit({
      userId: req.user?.userId ?? req.user?.id, module: 'finance',
      recordId: updated.id, recordType: 'invoice', action: 'update',
      oldData: before, newData: updated, req,
    });
    res.json(updated);
  } catch (err) {
    respondError(res, err);
  }
});

router.patch('/invoices/:id/send', requirePermission('finance', 'edit'), captureBefore('invoices'), async (req, res) => {
  try {
    const { rows: [inv] } = await pool.query(
      `UPDATE invoices SET status='sent', updated_at=NOW() WHERE id=$1 AND status NOT IN ('paid','cancelled') RETURNING id, status`,
      [req.params.id]
    );
    if (!inv) return res.status(404).json({ error: 'Invoice not found or already paid/cancelled' });
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'finance', recordId: req.params.id, recordType: 'invoice', action: 'send', newData: { status: 'sent' }, req });
    res.json(inv);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/invoices/:id/mark-paid', requirePermission('finance', 'edit'), captureBefore('invoices'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [before] } = await client.query(
      `SELECT id, invoice_number, total_amount, paid_amount, company_id FROM invoices
       WHERE id=$1 AND status NOT IN ('paid','cancelled') FOR UPDATE`,
      [req.params.id]
    );
    if (!before) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Invoice not found or already paid' });
    }
    const amount = parseFloat(before.total_amount) - parseFloat(before.paid_amount || 0);

    const { rows: [inv] } = await client.query(
      `UPDATE invoices SET status='paid', paid_amount=total_amount, balance=0, updated_at=NOW()
       WHERE id=$1 RETURNING id, status, total_amount`,
      [req.params.id]
    );

    // Was a bare status flip with no journal entry — Cash/Bank never got
    // debited and Accounts Receivable never got cleared, so only the formal
    // Receipts screen actually moved the GL. Now posts the same way.
    let paymentTx = null;
    if (amount > 0) {
      const { rows: [tx] } = await client.query(
        `INSERT INTO payment_transactions (invoice_id, company_id, amount, payment_mode, paid_at, status, notes)
         VALUES ($1, $2, $3, 'mark_paid', NOW(), 'captured', 'Marked paid via Finance > Invoices') RETURNING id`,
        [req.params.id, before.company_id, amount]
      );
      paymentTx = tx;
      await postInvoicePaymentJournal(client, {
        paymentTransactionId: tx.id,
        invoiceId: before.id,
        invoiceNumber: before.invoice_number,
        amount,
        paymentMode: 'mark_paid',
        companyId: before.company_id,
        userId: req.user?.userId ?? req.user?.id,
      });
    }

    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'finance', recordId: req.params.id, recordType: 'invoice', action: 'mark_paid', newData: { status: 'paid' }, req });
    res.json({ ...inv, payment_transaction_id: paymentTx?.id ?? null });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

router.patch('/invoices/:id/attachment', requirePermission('finance', 'edit'), upload.single('file'), captureBefore('invoices'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    const file_url = await uploadFile(req.file.buffer, req.file.originalname, req.file.mimetype);
    const { rows: [inv] } = await pool.query(
      `UPDATE invoices SET attachment_url=$1, updated_at=NOW() WHERE id=$2 RETURNING id, attachment_url`,
      [file_url, req.params.id]
    );
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    res.json(inv);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Bills (Finance → Payables). 2 Dec 26: every bill route is scoped to the
// caller's company (the single-bill routes took any id), errors keep their
// 4xx status, and bills have the full lifecycle the screen needs:
// draft → pending (submit) → approved (posted) | rejected (reason) → paid.
const billErr = (res, error) => {
  const status = error.status && error.status < 500 ? error.status : 500;
  res.status(status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
};
const actor = (req) => req.user?.userId ?? req.user?.id ?? null;

router.post('/bills', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { valid, errors } = await validate('finance', req.body, { partial: false });
    if (!valid) return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'finance', errors });
    const bill = await billService.createBill({ ...req.body, company_id: companyOf(req) }, actor(req));
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: bill.id, recordType: 'bill', action: 'create', newData: bill, req });
    const ruleResults = await evaluateRules('finance', bill).catch(() => []);
    const ruleAlerts = ruleResults.filter(r => r.triggered);
    res.status(201).json({ ...bill, ...(ruleAlerts.length ? { rule_alerts: ruleAlerts } : {}) });
  } catch (error) { billErr(res, error); }
});

router.get('/bills', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const bills = await billService.getBills({ ...req.query, company_id: companyOf(req) });
    res.json(bills);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Approved purchase orders of one supplier — the bill form's "Against PO" picker.
router.get('/bills/purchase-orders', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT po.id, po.po_number, po.order_date AS po_date, po.total_amount, po.status,
              COALESCE(NULLIF(cc.department, ''), NULLIF(pr.department, '')) AS department
         FROM purchase_orders po JOIN vendors v ON v.id = po.supplier_id
         LEFT JOIN cost_centers cc ON cc.id = po.cost_center_id
         LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
        WHERE po.deleted_at IS NULL AND ($1::int IS NULL OR po.company_id = $1)
          AND v.party_id = $2
          AND LOWER(COALESCE(po.status, '')) NOT IN ('draft', 'cancelled', 'rejected', 'pending', 'pending_approval')
        ORDER BY po.order_date DESC NULLS LAST, po.id DESC LIMIT 200`,
      [companyOf(req), /^[0-9a-f-]{36}$/i.test(String(req.query.supplier_id || '')) ? req.query.supplier_id : null]);
    res.json(rows);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.get('/bills/stats', requirePermission('finance', 'view'), getBillStats);

router.get('/bills/due-soon', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 7;
    const bills = await billService.getDueSoonBills(days, companyOf(req));
    res.json(bills);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/bills/:id', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const bill = await billService.getBillById(req.params.id, companyOf(req));
    if (!bill) return res.status(404).json({ error: 'Bill not found' });
    res.json(bill);
  } catch (error) { billErr(res, error); }
});

router.put('/bills/:id', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const before = await billService.getBillById(req.params.id, companyOf(req));
    const bill = await billService.updateBill(req.params.id, req.body, actor(req), companyOf(req));
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: bill.id, recordType: 'bill', action: 'update', oldData: before ?? null, newData: bill, req });
    res.json(bill);
  } catch (error) { billErr(res, error); }
});

router.delete('/bills/:id', requirePermission('finance', 'delete'), async (req, res) => {
  try {
    const bill = await billService.deleteBill(req.params.id, companyOf(req));
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: bill.id, recordType: 'bill', action: 'delete', oldData: bill, req });
    res.json({ success: true });
  } catch (error) { billErr(res, error); }
});

router.post('/bills/:id/submit', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const bill = await billService.submitBill(req.params.id, companyOf(req));
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: bill.id, recordType: 'bill', action: 'submit', newData: bill, req });
    res.json(bill);
  } catch (error) { billErr(res, error); }
});

router.post('/bills/:id/approve', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const oldBill = await billService.getBillById(req.params.id, companyOf(req));
    // Account overrides are not taken from the body: the posting accounts come
    // from the chart / payment mapping, so a request cannot steer a bill into
    // an arbitrary ledger account.
    const bill = await billService.approveBill(req.params.id, actor(req), { companyId: companyOf(req) });
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: req.params.id, recordType: 'bill', action: 'approve', oldData: oldBill ?? null, newData: { ...bill, comment: req.body?.comment || null, actor_id: req.user?.userId, approved_at: new Date().toISOString() }, req });
    res.json(bill);
  } catch (error) { billErr(res, error); }
});

router.post('/bills/:id/reject', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const bill = await billService.rejectBill(req.params.id, actor(req), req.body?.reason, companyOf(req));
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: req.params.id, recordType: 'bill', action: 'reject', newData: bill, req });
    res.json(bill);
  } catch (error) { billErr(res, error); }
});

// Kept for old callers: re-submitting a rejected bill is /submit.
router.post('/bills/:id/resubmit', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const bill = await billService.submitBill(req.params.id, companyOf(req));
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: req.params.id, recordType: 'bill', action: 'resubmit', newData: bill, req });
    res.json(bill);
  } catch (error) { billErr(res, error); }
});

// Payments to suppliers — against bills, or FIFO across a supplier's open bills.
router.post('/payments', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { valid, errors } = await validate('finance', req.body, { partial: false });
    if (!valid) return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'finance', errors });
    const payment = await paymentService.createPayment({ ...req.body, company_id: companyOf(req) }, actor(req));
    logAudit({ userId: req.user?.userId, module: 'finance', recordId: payment.id, recordType: 'payment', action: 'create', newData: payment, req });
    const ruleResults = await evaluateRules('finance', payment).catch(() => []);
    const ruleAlerts = ruleResults.filter(r => r.triggered);
    res.status(201).json({ ...payment, ...(ruleAlerts.length ? { rule_alerts: ruleAlerts } : {}) });
  } catch (error) { billErr(res, error); }
});

router.get('/payments', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const payments = await paymentService.getPayments({ ...req.query, company_id: companyOf(req) });
    res.json(payments);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Receipts
router.post('/receipts', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { valid, errors } = await validate('finance', req.body, { partial: false });
    if (!valid) return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'finance', errors });
    const receipt = await receiptService.createReceipt({ ...req.body, company_id: req.scope?.company_id ?? null }, req.user.userId ?? req.user.id);
    res.status(201).json(receipt);
  } catch (error) {
    // A refused receipt (bad allocation, foreign invoice, closed period) is the
    // caller's to fix — it was always a 500.
    res.status(error.status && error.status < 500 ? error.status : 500).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  }
});

router.get('/receipts', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const receipts = await receiptService.getReceipts({ ...req.query, company_id: req.scope?.company_id ?? null });
    res.json(receipts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Expense Claims
// Expense claim MUTATIONS are retired here (§202). `expense_claims` is owned by
// the claim workflow in travel-reimbursement.routes.js (/reimbursement/claims):
// Draft → Submitted → Manager → Accounts → Management → Paid, which the Approval
// Center and Self-Service use. These three wrote the SAME rows by a different
// rule — approve set status 'Approved' from ANY status (Draft or Paid included)
// and posted a new journal entry on EVERY call, so one claim could be approved
// outside its chain and expensed twice. Nothing in the UI called them. The two
// GETs below stay.
const CLAIMS_MOVED = { code: 'CLAIMS_MOVED', error: 'Expense claims are created, approved and paid through /reimbursement/claims.' };
router.post('/expenses', requirePermission('finance', 'add'), (req, res) => res.status(410).json(CLAIMS_MOVED));
router.post('/expenses/:id/approve', requirePermission('finance', 'approve'), (req, res) => res.status(410).json(CLAIMS_MOVED));
router.post('/expenses/:id/reject', requirePermission('finance', 'approve'), (req, res) => res.status(410).json(CLAIMS_MOVED));

router.get('/expenses', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const expenses = await expenseRepo.findAll({ ...req.query, company_id: req.scope?.company_id ?? null });
    res.json(expenses);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/expenses/:id', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const expense = await expenseRepo.findById(req.params.id);
    // Same tenant rule as the list: another company's claim reads as missing.
    const companyId = req.scope?.company_id ?? null;
    if (!expense || (companyId != null && expense.company_id !== companyId)) {
      return res.status(404).json({ error: 'Expense claim not found' });
    }
    expense.items = await expenseRepo.getItems(req.params.id);
    res.json(expense);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// Journal & Ledger
router.get('/journal/general-ledger', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { account_id, start_date, end_date } = req.query;
    // Unscoped, this returned every tenant's postings for the given account id.
    const ledger = await journalRepo.getGeneralLedger(account_id, start_date, end_date, companyOf(req));
    res.json(ledger);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/journal/trial-balance', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    const trialBalance = await journalRepo.getTrialBalance(start_date, end_date, companyOf(req));
    res.json(trialBalance);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reports
router.get('/reports/profit-loss', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    const report = await reportsService.getProfitAndLoss(start_date, end_date, companyOf(req));
    res.json(report);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/reports/balance-sheet', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { as_of_date } = req.query;
    const report = await reportsService.getBalanceSheet(as_of_date, companyOf(req));
    res.json(report);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/reports/cash-flow', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    const cid = companyOf(req);
    const report = await reportsService.getCashFlow(start_date, end_date, cid, await resolveLedgerDims(req.query, cid));
    res.json(report);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

const _customerOutstandingHandler = async (req, res) => {
  try {
    const cid        = req.scope?.company_id ?? null;
    const as_of_date = req.query.as_of_date || new Date().toISOString().split('T')[0];

    const params = [as_of_date];
    let companyClause = '';
    if (cid != null) {
      params.push(cid);
      companyClause = `AND i.company_id = $${params.length}`;
    }

    const { rows } = await pool.query(`
      SELECT
        i.id,
        i.invoice_number,
        TO_CHAR(i.invoice_date, 'YYYY-MM-DD')                   AS invoice_date,
        TO_CHAR(i.due_date,     'YYYY-MM-DD')                   AS due_date,
        COALESCE(p.name, i.party_name)                          AS customer_name,
        i.customer_id                                           AS customer_id,
        i.total_amount::NUMERIC                                 AS total_amount,
        COALESCE(i.paid_amount, 0)::NUMERIC                     AS paid_amount,
        (i.total_amount - COALESCE(i.paid_amount, 0))::NUMERIC  AS balance,
        ($1::date - i.due_date)                  AS ageing_days,
        CASE
          WHEN ($1::date - i.due_date) <= 0  THEN 'current'
          WHEN ($1::date - i.due_date) <= 30 THEN '1-30'
          WHEN ($1::date - i.due_date) <= 60 THEN '31-60'
          WHEN ($1::date - i.due_date) <= 90 THEN '61-90'
          ELSE '90+'
        END AS ageing_bucket
      FROM invoices i
      LEFT JOIN parties p ON p.id = i.customer_id
      WHERE i.deleted_at IS NULL
        AND LOWER(COALESCE(i.status, 'draft')) NOT IN ('paid', 'cancelled', 'void', 'cancel')
        AND i.invoice_date <= $1
        ${companyClause}
        AND (i.total_amount - COALESCE(i.paid_amount, 0)) > 0
      ORDER BY ageing_days DESC
    `, params);

    const summary = rows.reduce((acc, r) => {
      const b = parseFloat(r.balance) || 0;
      const d = parseInt(r.ageing_days)  || 0;
      acc.total      += b;
      if      (d <= 0)  acc.current     += b;
      else if (d <= 30) acc.days_1_30   += b;
      else if (d <= 60) acc.days_31_60  += b;
      else if (d <= 90) acc.days_61_90  += b;
      else              acc.days_90plus += b;
      return acc;
    }, { total: 0, current: 0, days_1_30: 0, days_31_60: 0, days_61_90: 0, days_90plus: 0 });

    res.json({ rows, summary });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
router.get('/reports/customer-outstanding', requirePermission('finance', 'view'), _customerOutstandingHandler);
router.get('/customer-outstanding',         requirePermission('finance', 'view'), _customerOutstandingHandler);

const _supplierOutstandingHandler = async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const asOfDate  = req.query.as_of_date || new Date().toLocaleDateString('en-CA');
    const report    = await reportsService.getSupplierOutstanding(companyId, asOfDate);
    res.json(report);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
router.get('/reports/supplier-outstanding', requirePermission('finance', 'view'), _supplierOutstandingHandler);
router.get('/supplier-outstanding',         requirePermission('finance', 'view'), _supplierOutstandingHandler);

router.get('/dashboard', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const dashboard = await reportsService.getFinanceDashboard({
      fyStart: req.query.fyStart,
      fyEnd:   req.query.fyEnd,
      // B-03 D4: the cash total is the caller's company (null = global super admin)
      companyId,
      // 1 Dec 26: ?cost_center_id / ?department / ?project_id narrow the ledger figures
      dims: await dashboardDims(req, companyId),
    });
    res.json(dashboard);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Finance Dashboard charts (30 Nov 26). Follows the window the page picked
// (?from=YYYY-MM-DD&to=YYYY-MM-DD; default = the last 6 months), so the charts
// move with the Month / Quarter / Year buttons and the financial year.
//   • revenue / expenses — the posted ledger (same as the KPIs and the P&L);
//     invoice/bill totals only when the company has no posted ledger at all.
//   • expense breakdown — ledger expense ACCOUNTS for the same window, so it
//     adds up to the Expenses KPI (it used to group free-text bill lines).
//   • cash flow — receipts by receipt_date and payments by payment_date (it used
//     to group receipts by the day they were typed in).
router.get('/dashboard/charts', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid    = companyOf(req);
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    const nowD   = new Date();
    const ymd    = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    let to   = isDate(req.query.to)   ? req.query.to   : ymd(nowD);
    let from = isDate(req.query.from) ? req.query.from : ymd(new Date(nowD.getFullYear(), nowD.getMonth() - 5, 1));
    if (from > to) [from, to] = [to, from];
    // Never chart months that have not happened yet (the running FY ends in March).
    if (to > ymd(nowD)) to = ymd(nowD);
    if (from > to) from = to;
    // A monthly chart over a one-month window is one bar; show the 6 months
    // leading up to it so the trend is still visible. Cap at 12 months.
    const toMonth = `${to.slice(0, 7)}-01`;
    const [ty, tm] = toMonth.split('-').map(Number);
    let fromMonth = `${from.slice(0, 7)}-01`;
    const monthsBetween = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
    if (monthsBetween(fromMonth, toMonth) < 5)  fromMonth = ymd(new Date(ty, tm - 1 - 5, 1));
    if (monthsBetween(fromMonth, toMonth) > 11) fromMonth = ymd(new Date(ty, tm - 1 - 11, 1));
    const chartEnd = ymd(new Date(ty, tm, 0)); // last day of the to-month

    const safeQ = async (sql, p = []) => {
      try { return (await pool.query(sql, p)).rows; } catch { return []; }
    };
    const monthWin = [fromMonth, chartEnd, cid];
    const [revRows, expRows, cashInRows, cashOutRows] = await Promise.all([
      safeQ(`SELECT TO_CHAR(DATE_TRUNC('month', invoice_date), 'YYYY-MM-01') AS m, COALESCE(SUM(total_amount), 0)::float AS v
               FROM invoices
              WHERE invoice_date BETWEEN $1::date AND $2::date
                AND LOWER(COALESCE(status,'')) <> 'cancelled' AND deleted_at IS NULL
                AND ($3::int IS NULL OR company_id = $3::int)
              GROUP BY 1`, monthWin),
      safeQ(`SELECT TO_CHAR(DATE_TRUNC('month', bill_date), 'YYYY-MM-01') AS m, COALESCE(SUM(total_amount), 0)::float AS v
               FROM bills
              WHERE bill_date BETWEEN $1::date AND $2::date
                AND LOWER(COALESCE(status,'')) <> 'cancelled' AND deleted_at IS NULL
                AND ($3::int IS NULL OR company_id = $3::int)
              GROUP BY 1`, monthWin),
      safeQ(`SELECT TO_CHAR(DATE_TRUNC('month', COALESCE(receipt_date, created_at::date)), 'YYYY-MM-01') AS m, COALESCE(SUM(amount), 0)::float AS v
               FROM receipts
              WHERE COALESCE(receipt_date, created_at::date) BETWEEN $1::date AND $2::date
                AND ($3::int IS NULL OR company_id = $3::int)
              GROUP BY 1`, monthWin),
      safeQ(`SELECT TO_CHAR(DATE_TRUNC('month', payment_date), 'YYYY-MM-01') AS m, COALESCE(SUM(amount), 0)::float AS v
               FROM payments
              WHERE payment_date BETWEEN $1::date AND $2::date
                AND ($3::int IS NULL OR company_id = $3::int)
              GROUP BY 1`, monthWin),
    ]);

    const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const label = (iso) => `${MON[Number(iso.slice(5, 7)) - 1]} '${iso.slice(2, 4)}`;
    const byM = (rows) => new Map(rows.map(r => [r.m, r.v]));

    const dims = await dashboardDims(req, cid);
    const pnl = await monthlyPnl({ companyId: cid, fromMonth, toMonth, dims });
    let revenueExpenses = pnl.map(m => ({
      month: label(m.month), revenue: m.revenue,
      expenses: Math.round((m.cost_of_goods + m.operating_expense + m.depreciation + m.finance_cost) * 100) / 100,
      source: m.source,
    }));
    let revenueBasis = 'ledger';
    if (!dims && pnl.every(m => m.source === 'none')) {
      // No posted ledger in the window: show documents, and say so.
      // (Not when filtered — documents carry no cost centre or project.)
      const rv = byM(revRows), ex = byM(expRows);
      revenueExpenses = pnl.map(m => ({ month: label(m.month), revenue: rv.get(m.month) || 0, expenses: ex.get(m.month) || 0, source: 'documents' }));
      revenueBasis = (revRows.length || expRows.length) ? 'documents' : 'none';
    }

    const ci = byM(cashInRows), co = byM(cashOutRows);
    const cashFlow = pnl.map(m => ({ month: label(m.month), inflow: ci.get(m.month) || 0, outflow: co.get(m.month) || 0 }));

    const expenseBreakdown = await expenseByAccount({ companyId: cid, from, to, dims });

    res.json({
      revenueExpenses, expenseBreakdown, cashFlow,
      revenue_basis: revenueBasis,
      chart_window: { from: fromMonth, to: chartEnd },
      breakdown_window: { from, to },
      dims_applied: !!dims,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Finance Dashboard: filters, comparison, banks, close status, open items ──
// (1 Dec 26). Cost centre / department / project narrow LEDGER figures only:
// invoices, bills, receipts and payments carry no such tag in this schema, and
// no finance document carries a branch at all.

/** ?cost_center_id / ?department / ?project_id → ledger dims (null = none). */
function dashboardDims(req, cid) {
  return resolveLedgerDims(req.query, cid);
}

router.get('/dashboard/filters', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const [cc, projects] = await Promise.all([
      pool.query(
        `SELECT id, code, name, NULLIF(TRIM(department), '') AS department
           FROM cost_centers
          WHERE COALESCE(is_active, true) AND ($1::int IS NULL OR company_id = $1::int)
          ORDER BY name`, [cid]),
      pool.query(
        `SELECT id, project_code, project_name
           FROM projects
          WHERE ($1::int IS NULL OR company_id = $1::int) AND deleted_at IS NULL
          ORDER BY project_name LIMIT 300`, [cid]).catch(() =>
        pool.query(`SELECT id, project_code, project_name FROM projects
                     WHERE ($1::int IS NULL OR company_id = $1::int) ORDER BY project_name LIMIT 300`, [cid])),
    ]);
    const departments = [...new Set(cc.rows.map(r => r.department).filter(Boolean))].sort();
    res.json({ cost_centers: cc.rows, departments, projects: projects.rows });
  } catch (err) {
    respondError(res, err);
  }
});

router.get('/dashboard/insights', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid    = companyOf(req);
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    const ymd    = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const now    = new Date();
    let to   = isDate(req.query.to)   ? req.query.to   : ymd(now);
    let from = isDate(req.query.from) ? req.query.from : `${to.slice(0, 7)}-01`;
    if (to > ymd(now)) to = ymd(now);
    if (from > to) from = to;
    const dims = await dashboardDims(req, cid);

    // Previous window: the same number of months immediately before, day for day
    // (1–15 Nov compares with 1–15 Oct). The ledger P&L is monthly, so revenue
    // and expenses compare whole months; cash in/out compares exact dates.
    const months = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
    const shift = (iso, n) => {
      const [y, m, d] = iso.split('-').map(Number);
      const last = new Date(y, m - 1 - n + 1, 0).getDate();
      return ymd(new Date(y, m - 1 - n, Math.min(d, last)));
    };
    // The page sends the comparison window it means (previous month, previous
    // quarter, same span of last FY); this default is "the months just before".
    let prevFrom = shift(from, months), prevTo = shift(to, months);
    if (isDate(req.query.prev_from) && isDate(req.query.prev_to) && req.query.prev_from <= req.query.prev_to) {
      prevFrom = req.query.prev_from; prevTo = req.query.prev_to;
    }
    const sumPnl = (rows) => rows.reduce((t, m) => ({
      revenue: t.revenue + m.revenue,
      expenses: t.expenses + m.cost_of_goods + m.operating_expense + m.depreciation + m.finance_cost,
    }), { revenue: 0, expenses: 0 });
    const r2 = (n) => Math.round(n * 100) / 100;
    const cashSum = async (table, col, a, b) => parseFloat((await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS t FROM ${table}
        WHERE ${col} BETWEEN $1::date AND $2::date AND ($3::int IS NULL OR company_id = $3::int)`,
      [a, b, cid])).rows[0].t);
    const prevPnl = sumPnl(await monthlyPnl({ companyId: cid, fromMonth: `${prevFrom.slice(0, 7)}-01`, toMonth: `${prevTo.slice(0, 7)}-01`, dims }));
    const [prevIn, prevOut] = await Promise.all([
      cashSum('receipts', 'COALESCE(receipt_date, created_at::date)', prevFrom, prevTo),
      cashSum('payments', 'payment_date', prevFrom, prevTo),
    ]);

    // Bank-by-bank cash: the ledger balance when the account is linked to a
    // chart account, else the bank record (and say which).
    const { rows: banks } = await pool.query(
      `SELECT ba.id, ba.account_name, ba.bank_name, ba.account_number, ba.currency,
              ba.current_balance::float AS bank_record_balance,
              ba.chart_account_id IS NOT NULL AS linked,
              CASE WHEN ba.chart_account_id IS NOT NULL THEN
                (SELECT COALESCE(coa.opening_balance, 0) + COALESCE(SUM(jl.debit - jl.credit), 0)
                   FROM chart_of_accounts coa
                   LEFT JOIN journal_lines jl ON jl.account_id = coa.id
                   LEFT JOIN journal_entries je ON je.id = jl.entry_id
                        AND je.status = 'posted' AND je.entry_date <= CURRENT_DATE
                        AND ($1::int IS NULL OR je.company_id = $1::int)
                  WHERE coa.id = ba.chart_account_id
                    AND (jl.id IS NULL OR je.id IS NOT NULL)
                  GROUP BY coa.opening_balance)::float
              END AS ledger_balance,
              (SELECT COUNT(*)::int FROM bank_transactions bt
                WHERE bt.bank_account_id = ba.id AND COALESCE(bt.reconciled, false) = false) AS unreconciled
         FROM bank_accounts ba
        WHERE ba.is_active = true AND ba.deleted_at IS NULL
          AND ($1::int IS NULL OR ba.company_id = $1::int)
        ORDER BY ba.account_name`, [cid]);
    const bankRows = banks.map(b => ({
      id: b.id,
      name: b.account_name || b.bank_name || `Account ${b.id}`,
      bank_name: b.bank_name,
      account_last4: b.account_number ? String(b.account_number).slice(-4) : null,
      currency: b.currency || 'INR',
      balance: b.linked ? (b.ledger_balance ?? 0) : (b.bank_record_balance ?? 0),
      source: b.linked ? 'ledger' : 'bank_record',
      unreconciled: b.unreconciled,
    }));

    // Month-end close: what still stands between today and closing the books.
    const one = async (sql, p) => (await pool.query(sql, p).catch(() => ({ rows: [{ n: null }] }))).rows[0];
    const [period, drafts, unpostedBills, unpostedInvoices] = await Promise.all([
      one(`SELECT name, status, to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(end_date, 'YYYY-MM-DD') AS end_date
             FROM accounting_periods
            WHERE CURRENT_DATE BETWEEN start_date AND end_date AND ($1::int IS NULL OR company_id = $1::int)
            ORDER BY start_date DESC LIMIT 1`, [cid]),
      one(`SELECT COUNT(*)::int AS n FROM journal_entries
            WHERE status = 'draft' AND deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1::int)`, [cid]),
      one(`SELECT COUNT(*)::int AS n FROM bills
            WHERE deleted_at IS NULL AND journal_entry_id IS NULL
              AND LOWER(COALESCE(approval_status, '')) = 'approved'
              AND LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'draft')
              AND ($1::int IS NULL OR company_id = $1::int)`, [cid]),
      // An invoice dated in a CLOSED (locked) period cannot be posted and does
      // not block closing this month — e.g. INV-001, a paid January 2026 invoice
      // from before the books began (FY 2025-26 is closed). Finance review 2 Dec 26.
      one(`SELECT COUNT(*)::int AS n FROM invoices i
            WHERE i.deleted_at IS NULL AND i.journal_entry_id IS NULL
              AND LOWER(COALESCE(i.status, '')) NOT IN ('cancelled', 'draft')
              AND ($1::int IS NULL OR i.company_id = $1::int)
              AND NOT EXISTS (SELECT 1 FROM accounting_periods ap
                               WHERE ap.status = 'closed' AND i.invoice_date BETWEEN ap.start_date AND ap.end_date
                                 AND ($1::int IS NULL OR ap.company_id = $1::int))`, [cid]),
    ]);

    res.json({
      window: { from, to, months },
      previous: {
        from: prevFrom, to: prevTo,
        revenue: r2(prevPnl.revenue), expenses: r2(prevPnl.expenses),
        net_profit: r2(prevPnl.revenue - prevPnl.expenses),
        cash_inflow: r2(prevIn), cash_outflow: r2(prevOut),
      },
      banks: bankRows,
      close: {
        period: period?.name ? period : null,
        draft_journals: drafts?.n ?? 0,
        unreconciled_bank_txns: bankRows.reduce((s, b) => s + (b.unreconciled || 0), 0),
        approved_bills_not_posted: unpostedBills?.n ?? 0,
        invoices_not_posted: unpostedInvoices?.n ?? 0,
      },
      dims_applied: !!dims,
    });
  } catch (err) {
    respondError(res, err);
  }
});

// Every unpaid invoice (side=ar) or bill (side=ap), with its age bucket — the
// Receivables/Payables tabs filter by customer/supplier and open a bucket from it.
// Cost analysis (3 Dec 26): the year's spending against last year — by cost
// group, fixed / variable, department (with headcount and cost per head),
// month, project, and travel against sales. Finance Dashboard → Cost Analysis.
router.get('/analysis/costs', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const fy = String(req.query.fy || req.query.financial_year || '');
    const now = new Date(); const y = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    res.json(await costAnalysis({ companyId: companyOf(req), financialYear: fy || `${y}-${y + 1}` }));
  } catch (err) { respondError(res, err); }
});

// Break-even (10 Dec 26): sales and units needed each month to cover fixed
// cost, against actual, targets and per department. Finance Dashboard → Break-even.
router.get('/analysis/break-even', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const fy = String(req.query.fy || req.query.financial_year || '');
    const now = new Date(); const y = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    res.json(await breakEven({ companyId: companyOf(req), financialYear: fy || `${y}-${y + 1}` }));
  } catch (err) { respondError(res, err); }
});

router.get('/dashboard/open-items', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid  = companyOf(req);
    const side = req.query.side === 'ap' ? 'ap' : 'ar';
    const bucketSql = (due) => `CASE
        WHEN ${due} IS NULL OR ${due} >= CURRENT_DATE THEN 'Current'
        WHEN CURRENT_DATE - ${due} <= 30 THEN '1-30 days'
        WHEN CURRENT_DATE - ${due} <= 60 THEN '31-60 days'
        WHEN CURRENT_DATE - ${due} <= 90 THEN '61-90 days'
        ELSE '90+ days' END`;
    const sql = side === 'ar'
      ? `SELECT inv.id, inv.invoice_number AS number,
                COALESCE(p.name, NULLIF(TRIM(inv.party_name), ''), 'Customer not set') AS party,
                inv.customer_id::text AS party_id,
                to_char(inv.invoice_date, 'YYYY-MM-DD') AS doc_date,
                to_char(inv.due_date, 'YYYY-MM-DD') AS due_date,
                inv.total_amount::float AS total,
                COALESCE(inv.balance, inv.total_amount - COALESCE(inv.paid_amount, 0))::float AS balance,
                GREATEST(CURRENT_DATE - inv.due_date, 0) AS days_overdue,
                inv.status, ${bucketSql('inv.due_date')} AS bucket
           FROM invoices inv
           LEFT JOIN parties p ON p.id = inv.customer_id
          WHERE inv.deleted_at IS NULL
            AND LOWER(COALESCE(inv.status, '')) NOT IN ('paid', 'cancelled', 'draft')
            AND COALESCE(inv.balance, inv.total_amount - COALESCE(inv.paid_amount, 0)) > 0
            AND ($1::int IS NULL OR inv.company_id = $1::int)
          ORDER BY inv.due_date NULLS LAST`
      : `SELECT b.id, b.bill_number AS number,
                COALESCE(p.name, NULLIF(TRIM(b.party_name), ''), 'Supplier not set') AS party,
                b.supplier_id::text AS party_id,
                to_char(b.bill_date, 'YYYY-MM-DD') AS doc_date,
                to_char(b.due_date, 'YYYY-MM-DD') AS due_date,
                b.total_amount::float AS total,
                b.balance::float AS balance,
                GREATEST(CURRENT_DATE - b.due_date, 0) AS days_overdue,
                b.status, b.approval_status, ${bucketSql('b.due_date')} AS bucket
           FROM bills b
           LEFT JOIN parties p ON p.id = b.supplier_id
          WHERE b.deleted_at IS NULL
            AND LOWER(COALESCE(b.status, '')) NOT IN ('paid', 'cancelled')
            AND b.balance > 0
            AND ($1::int IS NULL OR b.company_id = $1::int)
          ORDER BY b.due_date NULLS LAST`;
    const { rows } = await pool.query(sql, [cid]);
    res.json({ side, items: rows });
  } catch (err) {
    respondError(res, err);
  }
});

// ── Document-number sequences ─────────────────────────────────────────────────

router.get('/next-journal-voucher', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT nextval('seq_jv')::INT AS n`);
    const year = new Date().getFullYear();
    res.json({ reference: `JV-${year}-${String(rows[0].n).padStart(4, '0')}` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/next-payment-batch-ref', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT nextval('seq_pb')::INT AS n`);
    const year = new Date().getFullYear();
    res.json({ reference: `PB-${year}-${String(rows[0].n).padStart(4, '0')}` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
