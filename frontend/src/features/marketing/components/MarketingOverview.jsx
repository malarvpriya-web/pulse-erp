import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';
import { RefreshCw, TrendingUp, Users, Target, Wallet, IndianRupee, PiggyBank, Plus, LayoutDashboard } from 'lucide-react';
import api from '@/services/api/client';
import { ChartExpandButton } from '@/components/dashboard/DashCard';
import useDashboardFilters from '@/hooks/useDashboardFilters';
import { DashboardFilterBar, StatBand, Stat } from '@/components/pulse-ui';
import { label, MkShell, Action, MkTable, Badge, fmtL, useMarketingAccess } from '../marketingShared';

/**
 * MarketingOverview — the Overview tab of Marketing → Dashboard.
 *
 * The ONE place for campaign totals (8 Dec 26): budget, spend, enquiries,
 * revenue and ROI for the filtered period. The Campaigns list shows each
 * campaign and status counts only; the old "Recent campaigns" list here was a
 * second copy of it and is gone. Top campaigns = the 5 with the most booked
 * revenue (then enquiries); click one for its Results.
 * Spend = supplier bills tagged in Finance + other spend (server SPEND_JOIN).
 */
export default function MarketingOverview({ embedded = false }) {
  const { canAdd } = useMarketingAccess();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [options, setOptions] = useState({ types: [], statuses: [] });

  // Campaigns are period activity, so a 12-month default matches the
  // monthly enquiries series.
  const filters = useDashboardFilters({
    defaultPeriod: 'last12m',
    dimensions: { type: 'all', status: 'all' },
    storageKey: 'marketing-dashboard',
  });
  const { params } = filters;

  useEffect(() => {
    let cancelled = false;
    api.get('/marketing/dashboard/filter-options')
      .then(r => { if (!cancelled) setOptions(o => ({ ...o, ...(r.data || {}) })); })
      .catch(() => { /* dropdowns fall back to "All" only */ });
    return () => { cancelled = true; };
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { const res = await api.get('/marketing/dashboard', { params }); setData(res.data || null); }
    catch (e) { setData(null); setError(e?.response?.data?.error || 'The dashboard could not be loaded.'); }
    finally { setLoading(false); }
  }, [params]);
  useEffect(() => { load(); }, [load]);

  const filterDimensions = [
    { key: 'type', label: 'Type', allLabel: 'All Types', options: options.types.map(v => ({ value: v, label: label(v) })) },
    { key: 'status', label: 'Status', allLabel: 'All Statuses', options: options.statuses.map(v => ({ value: v, label: label(v) })) },
  ];
  const stats = data?.stats || {};
  const monthly = Array.isArray(data?.monthly_leads) ? data.monthly_leads : [];
  const top = Array.isArray(data?.top_performing) ? data.top_performing : [];
  const results = (id) => navigate(`/Campaigns?tab=results&campaign=${id}`);

  const leadsChart = (h) => (
    <ResponsiveContainer width="100%" height={h}>
      <BarChart data={monthly} margin={{ top: 4, right: 8, left: 0, bottom: 4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border, #e5e7eb)" />
        <XAxis dataKey="month" tick={{ fontSize: 10 }} />
        <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
        <Tooltip />
        <Bar dataKey="leads" fill="var(--color-primary, #6B3FDB)" radius={[4, 4, 0, 0]} name="Enquiries" />
      </BarChart>
    </ResponsiveContainer>
  );

  return (
    <MkShell embedded={embedded} icon={LayoutDashboard} title="Marketing Dashboard"
      subtitle="Campaign totals for the period — what was spent and what it produced"
      actions={<>
        <Action icon={RefreshCw} onClick={load} title="Refresh" iconOnly>Refresh</Action>
        {canAdd && <Action icon={Plus} primary onClick={() => navigate('/Campaigns?new=1')}>New Campaign</Action>}
      </>}>

      <DashboardFilterBar filters={filters} dimensions={filterDimensions} />
      {error && <div className="mk-error" role="alert">{error}</div>}

      <StatBand cols={6}>
        <Stat index={0} icon={Target} label="Active campaigns" value={stats.active_campaigns ?? '—'} loading={loading}
          sub={stats.total_campaigns != null ? `of ${stats.total_campaigns} in the period` : undefined} onClick={() => navigate('/Campaigns')} />
        <Stat index={1} icon={PiggyBank} tone="info" label="Budget" value={fmtL(stats.total_budget)} loading={loading} />
        <Stat index={2} icon={Wallet} tone="danger" label="Spent" value={fmtL(stats.total_spent)} loading={loading}
          sub={`Bills in Finance ${fmtL(stats.billed_spent)} + other`} />
        <Stat index={3} icon={Users} tone="success" label="Enquiries (CRM)" value={stats.total_leads_generated ?? '—'} loading={loading}
          sub={stats.total_opportunities != null ? `${stats.total_opportunities} deals` : undefined} />
        <Stat index={4} icon={IndianRupee} tone="teal" label="Revenue (booked)" value={fmtL(stats.total_revenue)} loading={loading}
          sub={stats.total_orders != null ? `${stats.total_orders} orders` : undefined} />
        <Stat index={5} icon={TrendingUp} tone="primary" label="ROI" value={stats.avg_roi != null ? `${stats.avg_roi}%` : '—'} loading={loading} />
      </StatBand>

      <div className="mk-grid-2">
        <div className="mk-card">
          <div className="mk-card-head">
            <span>Campaign enquiries by month</span>
            {!loading && monthly.length > 0 && <ChartExpandButton title="Campaign enquiries by month">{leadsChart(430)}</ChartExpandButton>}
          </div>
          <div className="mk-card-body">
            {loading ? <div className="mk-empty">Loading…</div>
              : monthly.length === 0 ? <div className="mk-empty">No enquiries tagged to a campaign in this period.</div>
              : leadsChart(220)}
          </div>
        </div>

        <MkTable title="Top 5 campaigns" headRight={<button type="button" className="mk-link" onClick={() => navigate('/Campaigns')}>All campaigns →</button>}
          loading={loading} rows={top} onOpen={r => results(r.id)} empty="No campaigns in this period."
          cols={[
            { label: 'Campaign', strong: true, get: r => r.name },
            { label: 'Status', get: r => <Badge value={r.status} /> },
            { label: 'Enquiries', num: true, get: r => r.actual_leads ?? 0 },
            { label: 'Orders', num: true, get: r => r.orders_booked ?? 0 },
            { label: 'Revenue', num: true, get: r => fmtL(r.revenue) },
            { label: 'ROI', num: true, get: r => (r.roi == null ? '—' : `${r.roi}%`) },
          ]} />
      </div>
    </MkShell>
  );
}
