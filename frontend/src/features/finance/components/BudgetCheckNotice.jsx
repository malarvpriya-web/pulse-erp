/**
 * BudgetCheckNotice — "is this within the department's budget?" on purchase
 * request and purchase order forms (1 Dec 26). WARN ONLY: it never blocks
 * saving (owner decision). Figures come from GET /budgets/check, the same
 * budget-vs-actual rules as Budget Management (approved budget − posted
 * spend − open POs).
 *
 *   <BudgetCheckNotice department="Production" amount={42500} date="2026-12-01" />
 *   <BudgetCheckNotice costCenterId={24} prId={9} amount={…} excludePoId={editingId} />
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import api from '@/services/api/client';

export default function BudgetCheckNotice({ department, costCenterId, prId, amount, date, excludePoId, style }) {
  const [res, setRes] = useState(null);
  const amt = Number(amount) || 0;

  useEffect(() => {
    if (!(amt > 0) || (!department && !costCenterId && !prId)) { setRes(null); return undefined; }
    let alive = true;
    const t = setTimeout(() => {
      api.get('/budgets/check', {
        params: {
          department: department || undefined, cost_center_id: costCenterId || undefined, pr_id: prId || undefined,
          amount: amt, date: date || undefined, exclude_po_id: excludePoId || undefined,
        },
      }).then(r => { if (alive) setRes(r.data); }).catch(() => { if (alive) setRes(null); });
    }, 400);
    return () => { alive = false; clearTimeout(t); };
  }, [department, costCenterId, prId, amt, date, excludePoId]);

  if (!res || res.status === 'no_department') return null;
  const over = res.status === 'over' || res.status === 'quarter_over';   // quarter limit warns the same way (3 Dec 26)
  const none = res.status === 'no_budget';
  const tone = over
    ? { bg: '#fef2f2', bd: '#fecaca', fg: '#b91c1c', Icon: AlertTriangle }
    : none ? { bg: '#f5f3ff', bd: '#e9e4ff', fg: '#5b21b6', Icon: Info }
      : { bg: '#f0fdf4', bd: '#bbf7d0', fg: '#15803d', Icon: CheckCircle2 };
  return (
    <div role="status" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '8px 12px', borderRadius: 8, border: `1px solid ${tone.bd}`, background: tone.bg, color: tone.fg, fontSize: 12.5, lineHeight: 1.45, ...style }}>
      <tone.Icon size={15} style={{ flexShrink: 0, marginTop: 1 }} />
      <span>{res.message}</span>
    </div>
  );
}
