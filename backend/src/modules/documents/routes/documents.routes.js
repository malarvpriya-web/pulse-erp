import express from 'express';
import pool from '../../shared/db.js';
import documentsRepository from '../repositories/documents.repository.js';
import { hasRole } from '../../../middlewares/auth.middleware.js';
import { companyOf, employeeOf } from '../../../shared/scope.js';

const router = express.Router();


// ── Document Signing ──────────────────────────────────────────────────────────
// RETIRED 26 Nov 26. /documents/signing* was a second signing API on the same
// document_signings table (Zoho-era): no page called it, PATCH /signing/:id/sign
// marked a request signed with no signature, and PATCH /signing/:id set any
// status, with no company check. Signing lives only in /signatures (native) and
// /sign/:token (public). Zoho Sign was removed everywhere the same day.
router.all(/^\/signing(\/.*)?$/, (req, res) => res.status(410).json({
  error: 'This endpoint was retired. Use /api/signatures (Sign & Send).', code: 'GONE',
}));

/**
 * Who may see documents about OTHER people.
 *
 * `documents`.`view` is granted to 24 of 26 roles — an employee is meant to
 * reach their own paperwork — so the permission gate cannot scope these lists.
 */
const DOC_ADMIN_ROLES = ['super_admin', 'admin', 'hr', 'hr_manager', 'hr_exec', 'department_head', 'manager'];
const seesAllDocuments = (req) => hasRole(req, ...DOC_ADMIN_ROLES);

// ── Templates ─────────────────────────────────────────────────────────────────

router.get('/templates', async (req, res) => {
  try {
    const templates = await documentsRepository.findTemplates(req.query);
    res.json(templates);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/templates/:id', async (req, res) => {
  try {
    const template = await documentsRepository.findTemplateById(req.params.id);
    if (!template) return res.status(404).json({ error: 'Template not found' });
    res.json(template);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/templates', async (req, res) => {
  try {
    const template = await documentsRepository.createTemplate({ ...req.body, created_by: req.user?.userId ?? req.user?.id });
    res.status(201).json(template);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/templates/:id', async (req, res) => {
  try {
    const template = await documentsRepository.updateTemplate(req.params.id, req.body);
    res.json(template);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/templates/:id', async (req, res) => {
  try {
    await documentsRepository.deleteTemplate(req.params.id);
    res.json({ message: 'Template deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Generated Documents ───────────────────────────────────────────────────────

router.get('/generated', async (req, res) => {
  try {
    // generated_documents carries both employee_id (who it is ABOUT) and
    // generated_by (who made it). A non-approver sees only their own on either
    // count; the repository query was unfiltered on both, and on company_id.
    const scope = { ...req.query, company_id: companyOf(req) };
    if (!seesAllDocuments(req)) {
      scope.employee_id = await employeeOf(req, pool);
      scope.generated_by = req.user?.userId ?? null;
      scope.self_only = true;
      if (scope.employee_id == null && scope.generated_by == null) return res.json([]);
    }
    const documents = await documentsRepository.findGeneratedDocuments(scope);
    res.json(documents);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/generate', async (req, res) => {
  try {
    const document = await documentsRepository.saveGeneratedDocument({ ...req.body, generated_by: req.user?.userId ?? req.user?.id });
    res.status(201).json(document);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
