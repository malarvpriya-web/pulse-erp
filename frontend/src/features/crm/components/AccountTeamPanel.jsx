/**
 * Customer 360 → Account team (8 Dec 26).
 *
 * The two parts of the retired Account Detail page that Customer 360 did not
 * already have: who in our company works this customer (account team, role,
 * access) and the parent / child group it belongs to (with pipeline rolled up
 * across the group). Same endpoints as before: /crm/team, /crm/accounts/:id/hierarchy,
 * PATCH /crm/accounts/:id/parent.
 */
import { useCallback, useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { Badge, MkTable, fmtL, useCrmAccess, errText } from '../crmShared';

const TEAM_ROLES = [
  ['owner', 'Owner'], ['sales_lead', 'Sales lead'], ['technical', 'Technical'], ['commercial', 'Commercial'],
  ['executive_sponsor', 'Executive sponsor'], ['support', 'Support'], ['contributor', 'Contributor'],
];
const ROLE = Object.fromEntries(TEAM_ROLES);
const arr = d => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.employees) ? d.employees : Array.isArray(d?.accounts) ? d.accounts : []);

export default function AccountTeamPanel({ accountId }) {
  const toast = useToast();
  const { canEdit } = useCrmAccess();
  const [team, setTeam] = useState([]);
  const [tree, setTree] = useState(null);
  const [people, setPeople] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [pick, setPick] = useState(null);       // { employee_id, team_role, access_level }
  const [parent, setParent] = useState(null);   // '' | id while editing
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!accountId) return;
    setLoading(true); setError('');
    const [t, h] = await Promise.allSettled([
      api.get('/crm/team', { params: { account_id: accountId } }),
      api.get(`/crm/accounts/${accountId}/hierarchy`),
    ]);
    if (t.status === 'fulfilled') setTeam(arr(t.value.data)); else setError(errText(t.reason, 'Could not load the account team'));
    if (h.status === 'fulfilled') setTree(h.value.data); else setTree(null);
    setLoading(false);
  }, [accountId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    Promise.allSettled([api.get('/employees', { params: { status: 'active', limit: 500 } }), api.get('/crm/accounts')])
      .then(([e, a]) => { if (e.status === 'fulfilled') setPeople(arr(e.value.data)); if (a.status === 'fulfilled') setAccounts(arr(a.value.data)); });
  }, []);

  if (!accountId) return <div className="mk-empty">This customer has no CRM profile yet.</div>;

  const addMember = async () => {
    if (!pick?.employee_id) { toast.error('Choose a person'); return; }
    setBusy(true);
    try {
      await api.post('/crm/team', { account_id: accountId, employee_id: Number(pick.employee_id), team_role: pick.team_role, access_level: pick.access_level });
      toast.success('Added to the account team'); setPick(null); load();
    } catch (e) { toast.error(errText(e, 'Could not add them')); }
    finally { setBusy(false); }
  };
  const removeMember = async (m) => {
    try { await api.delete(`/crm/team/${m.id}`); toast.success(`${m.employee_name || 'Member'} removed`); load(); }
    catch (e) { toast.error(errText(e, 'Could not remove them')); }
  };
  const saveParent = async () => {
    setBusy(true);
    try {
      await api.patch(`/crm/accounts/${accountId}/parent`, { parent_account_id: parent === '' ? null : Number(parent) });
      toast.success(parent === '' ? 'Now a top-level customer' : 'Parent customer set'); setParent(null); load();
    } catch (e) { toast.error(errText(e, 'Could not change the parent')); }
    finally { setBusy(false); }
  };

  const nodes = tree?.nodes || [];
  const totals = tree?.totals || {};
  const me = nodes.find(x => x.id === Number(accountId));
  const personName = p => p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || `#${p.id}`;

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {error && <div className="mk-error">{error}</div>}
      <MkTable title={`Account team (${team.length})`} loading={loading} rows={team}
        headRight={canEdit && !pick && <button type="button" className="mk-btn mk-btn--primary mk-btn--sm" onClick={() => setPick({ employee_id: '', team_role: 'contributor', access_level: 'read' })}><Plus size={13} /> Add person</button>}
        empty="No one is on this customer's team yet."
        cols={[
          { label: 'Person', strong: true, get: m => m.employee_name || `#${m.employee_id}` },
          { label: 'Designation', get: m => m.designation || '—' },
          { label: 'Role', get: m => <Badge value={m.team_role} text={ROLE[m.team_role] || m.team_role} tone={['owner', 'sales_lead'].includes(m.team_role) ? 'purple' : 'muted'} /> },
          { label: 'Access', get: m => (m.access_level === 'edit' ? 'Can edit' : 'Read only') },
          { label: 'E-mail', get: m => m.company_email || '—' },
          ...(canEdit ? [{ label: '', get: m => <button type="button" className="mk-link" onClick={() => removeMember(m)}>Remove</button> }] : []),
        ]} />
      {pick && (
        <div className="mk-filters">
          <label>Person<select value={pick.employee_id} onChange={e => setPick(p => ({ ...p, employee_id: e.target.value }))}>
            <option value="">Choose…</option>{people.map(p => <option key={p.id} value={p.id}>{personName(p)}{team.some(t => t.employee_id === p.id) ? ' — already on team' : ''}</option>)}
          </select></label>
          <label>Role<select value={pick.team_role} onChange={e => setPick(p => ({ ...p, team_role: e.target.value }))}>{TEAM_ROLES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
          <label>Access<select value={pick.access_level} onChange={e => setPick(p => ({ ...p, access_level: e.target.value }))}><option value="read">Read only</option><option value="edit">Can edit</option></select></label>
          <button type="button" className="mk-btn mk-btn--primary" disabled={busy} onClick={addMember}>Add</button>
          <button type="button" className="mk-btn mk-btn--ghost" onClick={() => setPick(null)}>Cancel</button>
        </div>
      )}

      <MkTable title={`Group: ${totals.accounts ?? nodes.length} customer${(totals.accounts ?? nodes.length) === 1 ? '' : 's'} · ${totals.opportunity_count ?? 0} deals · ${fmtL(totals.open_pipeline || 0)} open · ${fmtL(totals.won_value || 0)} won`}
        loading={loading} rows={nodes}
        headRight={canEdit && parent === null && <button type="button" className="mk-btn mk-btn--ghost mk-btn--sm" onClick={() => setParent(me?.parent_account_id == null ? '' : String(me.parent_account_id))}>Set parent customer</button>}
        empty="Not part of a group."
        cols={[
          { label: 'Customer', strong: true, get: x => <span style={{ paddingLeft: (x.depth || 0) * 18 }}>{x.depth > 0 ? '└ ' : ''}{x.name}{x.id === Number(accountId) ? '  (this customer)' : ''}</span> },
          { label: 'Type', get: x => x.account_type || '—' },
          { label: 'Deals', num: true, get: x => x.opportunity_count || 0 },
          { label: 'Open pipeline', num: true, get: x => fmtL(x.open_pipeline || 0) },
        ]} />
      {parent !== null && (
        <div className="mk-filters">
          <label style={{ flex: 1 }}>Parent customer<select value={parent} onChange={e => setParent(e.target.value)}>
            <option value="">— None (top-level) —</option>{accounts.filter(a => a.id !== Number(accountId)).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select></label>
          <button type="button" className="mk-btn mk-btn--primary" disabled={busy} onClick={saveParent}>Save</button>
          <button type="button" className="mk-btn mk-btn--ghost" onClick={() => setParent(null)}>Cancel</button>
        </div>
      )}
    </div>
  );
}
