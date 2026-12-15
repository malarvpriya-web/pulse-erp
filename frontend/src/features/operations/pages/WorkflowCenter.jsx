/**
 * Workflow Center — the business workflow board, Lead → Service
 * (15 Dec 26, operations fix-all).
 *
 * It used to be a hub with two tabs whose children each drew their own hero,
 * so the page showed two headers. Configuration moved to Settings → Approval
 * Workflows (admins only — it edits who approves what); old ?tab=config links
 * land there. The board is the whole page now.
 */
import { Navigate, useSearchParams } from 'react-router-dom';
import WorkflowVisualizer from './WorkflowVisualizer';

export default function WorkflowCenter({ setPage }) {
  const [sp] = useSearchParams();
  if (sp.get('tab') === 'config') return <Navigate to="/ApprovalWorkflows" replace />;
  return <WorkflowVisualizer setPage={setPage} />;
}
