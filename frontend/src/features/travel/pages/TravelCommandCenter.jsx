import { useState, useEffect } from 'react';
import api from '@/services/api/client';
import {
  TrendingUp, Users, Building2, Briefcase, User, BarChart2,
  LayoutDashboard, Truck, Compass,
} from 'lucide-react';
import { fmt } from './travelUtils';
import useDashboardFilters from '@/hooks/useDashboardFilters';
import { DashboardFilterBar, PageHero, PageShell, RecordDialog, rowOpen } from '@/components/pulse-ui';
import { TRIP_FOR } from '../components/travelUi';

const COLORS = ['#6366f1','#6B3FDB','#8b5cf6','#a78bfa','#c4b5fd','#10b981','#7c5cf0','#ef4444','#06b6d4','#7c5cf0'];

function MiniBar({ value, max, color = '#6B3FDB' }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div style={{ flex: 1, height: 6, background: '#f3f4f6', borderRadius: 3, overflow: 'hidden' }}>
      <div style={{ width: `${pct}%`, height: '100%', background: color, borderRadius: 3, transition: 'width .4s' }} />
    </div>
  );
}

function Section({ title, icon: Icon, color = '#6B3FDB', children }) {
  return (
    <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', overflow: 'hidden' }}>
      <div style={{ padding: '14px 20px', borderBottom: '1px solid #f0f0f4', display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ background: color + '18', padding: 7, borderRadius: 8 }}>
          <Icon size={15} color={color} />
        </div>
        <h3 style={{ fontSize: 14, fontWeight: 700, color: '#1f2937', margin: 0 }}>{title}</h3>
      </div>
      <div style={{ padding: 20 }}>{children}</div>
    </div>
  );
}

function RankTable({ rows, keyCol, labelCol = 'Name', amountCol, countCol, maxAmount }) {
  return (
    <div>
      {rows.slice(0, 8).map((row, i) => (
        <div key={i} style={{ display: 'flex', gap: 12, alignItems: 'center', padding: '8px 0', borderBottom: i < rows.length - 1 ? '1px solid #f9fafb' : 'none' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#9ca3af', width: 20, textAlign: 'center' }}>{i + 1}</span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 500, color: '#1f2937', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {row[keyCol] || '—'}
            </div>
            {countCol && <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 1 }}>{row[countCol]} trips</div>}
          </div>
          <MiniBar value={Number(row[amountCol] || 0)} max={maxAmount} color={COLORS[i % COLORS.length]} />
          <div style={{ fontSize: 13, fontWeight: 600, color: '#6B3FDB', minWidth: 80, textAlign: 'right' }}>
            {fmt(row[amountCol] || 0)}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function TravelCommandCenter() {
  const [openRow, setOpenRow] = useState(null);
  const [data,    setData]    = useState(null);
  const [loading, setLoading] = useState(true);
  const [options, setOptions] = useState({ departments: [], projects: [], customers: [], vendors: [] });

  // Same filters as Travel Analytics, plus the linked project / customer / supplier.
  const filters = useDashboardFilters({
    defaultPeriod: 'fytd',
    dimensions: { department: 'all', trip_for: 'all', project_id: 'all', customer_id: 'all', vendor_id: 'all' },
    storageKey: 'travel-command-center',
  });
  const { params } = filters;

  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([
      api.get('/travel/analytics/filter-options'),
      api.get('/travel/lookups/projects'),
      api.get('/travel/lookups/customers'),
      api.get('/travel/lookups/vendors'),
    ]).then(([d, p, c, v]) => {
      if (cancelled) return;
      const list = (r) => (r.status === 'fulfilled' && Array.isArray(r.value?.data) ? r.value.data : []);
      setOptions({
        departments: d.status === 'fulfilled' ? (d.value?.data?.departments || []) : [],
        projects: list(p), customers: list(c), vendors: list(v),
      });
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.get('/travel/analytics/ceo-summary', { params })
      .then(r => { if (!cancelled) setData(r.data); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [params]);

  const filterBar = (
    <DashboardFilterBar
      filters={filters}
      dimensions={[
        { key: 'department', label: 'Department', allLabel: 'All Departments',
          options: options.departments.map(d => ({ value: d, label: d })) },
        { key: 'trip_for', label: 'Travelling for', allLabel: 'All purposes',
          options: TRIP_FOR.map(t => ({ value: t.key, label: t.label })) },
        { key: 'project_id', label: 'Project', allLabel: 'All projects',
          options: options.projects.map(p => ({ value: String(p.id), label: p.name })) },
        { key: 'customer_id', label: 'Customer', allLabel: 'All customers',
          options: options.customers.map(c => ({ value: String(c.id), label: c.name })) },
        { key: 'vendor_id', label: 'Supplier', allLabel: 'All suppliers',
          options: options.vendors.map(v => ({ value: String(v.id), label: v.name })) },
      ]}
    />
  );

  const hero = (
    <PageHero
      icon={LayoutDashboard}
      eyebrow="Travel"
      title="Travel Command Center"
      subtitle="CEO-level travel cost analytics across all dimensions"
    />
  );

  if (loading && !data) return (
    <PageShell dock={hero}>{filterBar}
      <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading CEO Command Center...</div>
    </PageShell>
  );

  if (!data) return (
    <PageShell dock={hero}>{filterBar}
      <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>No data available</div>
    </PageShell>
  );

  const maxByEmp  = Math.max(...(data.by_employee?.map(r => Number(r.total_spend)) || [0]));
  const maxByDept = Math.max(...(data.by_department?.map(r => Number(r.total_spend)) || [0]));
  const maxByProj = Math.max(...(data.by_project?.map(r => Number(r.total_spend)) || [0]));
  const maxByCust = Math.max(...(data.by_customer?.map(r => Number(r.total_spend)) || [0]));
  const maxBySupp = Math.max(...(data.by_supplier?.map(r => Number(r.total_spend)) || [0]));
  const maxByPurp = Math.max(...(data.by_purpose?.map(r => Number(r.total_spend)) || [0]));
  const periodLabel = data.period_label || 'Selected period';

  // ACTUAL = paid company-borne claims + confirmed bookings; ESTIMATED = budget of approved trips.
  const totalSpend = (data.trend || []).reduce((s, r) => s + Number(r.actual || 0), 0);
  const totalEst   = (data.trend || []).reduce((s, r) => s + Number(r.estimated || 0), 0);
  const totalTrips = (data.trend || []).reduce((s, r) => s + Number(r.trips || 0), 0);
  const maxSpend   = Math.max(...(data.trend?.map(r => Number(r.spend)) || [0]));

  return (
    <PageShell dock={hero}>
      {filterBar}

      {/* KPI banner */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 14, marginBottom: 24 }}>
        {[
          { label: `Actual spend · ${periodLabel}`, value: fmt(totalSpend), icon: TrendingUp, color: '#6B3FDB' },
          { label: 'Estimated (approved trips)', value: fmt(totalEst), icon: TrendingUp, color: '#9ca3af' },
          { label: 'Total Trips',         value: totalTrips,      icon: Briefcase,  color: '#6366f1' },
          { label: 'Projects with Travel', value: data.by_project?.filter(r => r.project_number !== 'Not linked').length || 0, icon: BarChart2, color: '#7c5cf0' },
        ].map(k => (
          <div key={k.label} style={{ background: '#fff', borderRadius: 12, padding: 20, border: '1px solid #f0f0f4', boxShadow: '0 1px 3px rgba(0,0,0,.06)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <p style={{ fontSize: 12, color: '#9ca3af', margin: '0 0 8px', fontWeight: 500, textTransform: 'uppercase', letterSpacing: '0.5px' }}>{k.label}</p>
                <p style={{ fontSize: typeof k.value === 'string' ? 20 : 28, fontWeight: 700, color: '#1f2937', margin: 0 }}>{k.value}</p>
              </div>
              <div style={{ background: k.color + '18', borderRadius: 10, padding: 10 }}>
                <k.icon size={18} color={k.color} />
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Trend chart (bar) */}
      <Section title={`Travel Spend Trend — ${periodLabel}`} icon={TrendingUp} color="#6B3FDB">
        {data.trend?.length === 0 ? (
          <p style={{ color: '#9ca3af', fontSize: 13 }}>No trend data</p>
        ) : (
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height: 140 }}>
            {data.trend?.map((r, i) => {
              const h = maxSpend > 0 ? Math.max(8, (Number(r.spend) / maxSpend) * 120) : 8;
              return (
                <div key={i} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
                  <div title={`${r.month}: ${fmt(r.spend)} (${r.trips} trips)`}
                    style={{ width: '100%', height: h, background: COLORS[i % COLORS.length], borderRadius: '4px 4px 0 0', cursor: 'pointer', transition: 'opacity .15s' }}
                    onMouseEnter={e => e.currentTarget.style.opacity = '0.75'}
                    onMouseLeave={e => e.currentTarget.style.opacity = '1'} />
                  <span style={{ fontSize: 10, color: '#9ca3af', whiteSpace: 'nowrap' }}>{r.month?.slice(0,3)}</span>
                </div>
              );
            })}
          </div>
        )}
        <div style={{ display: 'flex', gap: 20, marginTop: 12, fontSize: 12 }}>
          {data.trend?.slice(-3).map((r, i) => (
            <div key={i}>
              <span style={{ color: '#9ca3af' }}>{r.month}: </span>
              <span style={{ fontWeight: 600, color: '#6B3FDB' }}>{fmt(r.spend)}</span>
              <span style={{ color: '#9ca3af' }}> ({r.trips} trips)</span>
            </div>
          ))}
        </div>
      </Section>

      {/* Four quadrant layout */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 16 }}>
        <Section title="Top Travellers by Spend" icon={User} color="#6366f1">
          <RankTable
            rows={data.by_employee || []}
            keyCol="employee_name"
            amountCol="total_spend"
            countCol="trip_count"
            maxAmount={maxByEmp}
          />
        </Section>

        <Section title="Department Travel Spend" icon={Building2} color="#10b981">
          <RankTable
            rows={data.by_department || []}
            keyCol="department"
            amountCol="total_spend"
            countCol="trips"
            maxAmount={maxByDept}
          />
        </Section>

        <Section title="Travel Cost by Project" icon={Briefcase} color="#6B3FDB">
          <RankTable
            rows={data.by_project?.filter(r => r.project_number !== 'Not linked') || []}
            keyCol="project_number"
            amountCol="total_spend"
            countCol="trips"
            maxAmount={maxByProj}
          />
        </Section>

        <Section title="Travel Cost by Customer" icon={Users} color="#7c5cf0">
          <RankTable
            rows={data.by_customer?.filter(r => r.customer_name !== 'Not linked') || []}
            keyCol="customer_name"
            amountCol="total_spend"
            countCol="trips"
            maxAmount={maxByCust}
          />
        </Section>

        <Section title="Supplier Visits — Spend by Supplier" icon={Truck} color="#0ea5e9">
          {(data.by_supplier || []).length === 0
            ? <p style={{ color: '#9ca3af', fontSize: 13, margin: 0 }}>No supplier trips in this period</p>
            : <RankTable rows={data.by_supplier} keyCol="vendor_name" amountCol="total_spend" countCol="trips" maxAmount={maxBySupp} />}
        </Section>

        <Section title="Spend by Purpose (Travelling for)" icon={Compass} color="#f59e0b">
          {(data.by_purpose || []).length === 0
            ? <p style={{ color: '#9ca3af', fontSize: 13, margin: 0 }}>No travel in this period</p>
            : <RankTable rows={data.by_purpose} keyCol="purpose" amountCol="total_spend" countCol="trips" maxAmount={maxByPurp} />}
        </Section>
      </div>

      {/* Travel type breakdown */}
      {data.by_employee?.length > 0 && (
        <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #f0f0f4', marginTop: 16, overflow: 'hidden' }}>
          <div style={{ padding: '14px 20px', borderBottom: '1px solid #f0f0f4' }}>
            <h3 style={{ fontSize: 14, fontWeight: 700, color: '#1f2937', margin: 0 }}>Top Travel Spenders — Full Detail</h3>
          </div>
          <div style={{ padding: 0, overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ background: '#f9fafb' }}>
                  {['#', 'Employee', 'Designation', 'Department', 'Trips', 'Actual spend', 'Estimated', 'Avg / Trip'].map(h => (
                    <th key={h} style={{ padding: '10px 16px', textAlign: h === '#' ? 'center' : 'left', fontWeight: 600, color: '#374151', borderBottom: '1px solid #f0f0f4', whiteSpace: 'nowrap', fontSize: 11 }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.by_employee?.map((r, i) => (
                  <tr key={i} {...rowOpen(() => setOpenRow(r), { borderBottom: '1px solid #f9fafb' })}>
                    <td style={{ padding: '10px 16px', textAlign: 'center', fontWeight: 700, color: '#9ca3af', fontSize: 12 }}>{i + 1}</td>
                    <td style={{ padding: '10px 16px', fontWeight: 600, color: '#1f2937' }}>{r.employee_name}</td>
                    <td style={{ padding: '10px 16px', color: '#6b7280' }}>{r.designation}</td>
                    <td style={{ padding: '10px 16px', color: '#6b7280' }}>{r.department}</td>
                    <td style={{ padding: '10px 16px', color: '#374151', fontWeight: 500 }}>{r.trip_count}</td>
                    <td style={{ padding: '10px 16px', fontWeight: 700, color: '#6B3FDB' }}>{fmt(r.total_spend)}</td>
                    <td style={{ padding: '10px 16px', color: '#6b7280' }}>{fmt(r.estimated || 0)}</td>
                    <td style={{ padding: '10px 16px', color: '#6b7280' }}>{fmt(r.avg_spend || 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {openRow && <RecordDialog title={openRow.employee_name} record={openRow} onClose={() => setOpenRow(null)} />}
    </PageShell>
  );
}
