import { useState, useEffect, useRef } from 'react';
import { Settings, CheckCircle, Link2, Hash, Bell, ShoppingBag, Tag, BarChart2, Shield, Globe, Scale, Truck, X, Plus } from 'lucide-react';
import ModuleSettingsShell, {
  SectionCard, Row, Toggle, inputStyle,
} from '@/features/_shared/ModuleSettingsShell';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import FreightSettingsPanel from '../components/FreightSettingsPanel';

const PURPLE = '#6B3FDB';

const fmtINR = n => `₹${parseFloat(n || 0).toLocaleString('en-IN')}`;

const DEFAULT_VENDOR_CATEGORIES = [
  'Raw Materials',
  'Electronic Components (Active)',
  'Electronic Components (Passive)',
  'IGBT / Power Modules',
  'PCB Manufacturers',
  'Magnetics (Transformers / Inductors)',
  'Contract Manufacturers (EMS)',
  'Consumables',
  'IT',
  'Services',
  'Logistics',
  'Import Agents / CHA',
];

const DEFAULT_SETTINGS = {
  default_payment_terms_days:   30,
  auto_approve_below:           5000,
  grn_qty_tolerance_pct:        5,
  min_vendor_rating:            3,
  l1_approval_limit:            25000,
  l2_approval_limit:            100000,
  cfo_approval_above:           500000,
  allow_self_approval:          false,
  enforce_3way_match:           false,
  block_payment_on_mismatch:    false,
  allowable_price_variance_pct: 3,
  pr_prefix:                    'PR',
  po_prefix:                    'PO',
  grn_prefix:                   'GRN',
  rfq_prefix:                   'RFQ',
  notify_po_approval:           false,
  notify_grn_receipt:           false,
  alert_vendor_rating_drop:     false,
  alert_overdue_delivery:       false,
  // Vendor categories

  // Reorder rules
  auto_draft_reorder_prs:       true,
  pr_two_level_approval:        false,
  // Quality rules
  require_quality_inspection:   true,
  auto_ncr_on_rejection:        false,
  enforce_avl:                  false,
  // Currency
  default_currency:             'INR',
  // Total cost of ownership — mirrors backend TCO_DEFAULTS in
  // modules/procurement/engines/tcoEngine.js. Keep the two in step: the
  // backend is authoritative, these only stop the inputs rendering blank
  // before the first GET resolves.
  tco_enabled:                  true,
  cost_of_capital_pct:          12,
  inventory_carrying_pct:       18,
  ordering_cost_per_po:         750,
  inspection_cost_per_receipt:  500,
  expedite_cost_per_late_order: 2500,
  rework_cost_pct:              25,
  default_freight_pct:          2,
  gst_input_credit_pct:         100,
  single_source_risk_pct:       2,
  service_level_z:              1.65,
  tco_horizon_months:           12,
  tco_day_count_basis:          365,
  tco_fx_max_age_days:          30,
  tco_assumed_freight_enabled:  true,
  main_receiving_warehouse_id:  null,
};

const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'SGD', 'AED', 'JPY', 'CNY'];

const SECTIONS = [
  { id: 'general',       label: 'General',             icon: Settings,    color: PURPLE    },
  { id: 'approvals',     label: 'Approval Thresholds', icon: CheckCircle, color: '#0369a1' },
  { id: 'three_way',     label: '3-Way Match',          icon: Link2,       color: '#10b981' },
  { id: 'numbering',     label: 'Numbering Series',     icon: Hash,        color: '#7c5cf0' },
  { id: 'notifications', label: 'Notifications',        icon: Bell,        color: '#ef4444' },
  { id: 'vendor_cats',   label: 'Vendor Categories',    icon: Tag,         color: '#8b5cf6' },
  { id: 'mrp',           label: 'Reorder Rules',        icon: BarChart2,   color: '#0284c7' },
  { id: 'quality',       label: 'Quality Rules',        icon: Shield,      color: '#16a34a' },
  { id: 'tco',           label: 'Total Cost of Ownership', icon: Scale,     color: '#0d9488' },
  { id: 'freight',       label: 'Freight',              icon: Truck,       color: '#0f766e' },
  { id: 'currency',      label: 'Currency',             icon: Globe,       color: '#6d28d9' },
];

function VendorCategoryEditor() {
  const toast = useToast();
  const [cats, setCats] = useState([]);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api.get('/master/v/vendor-categories')
    .then(r => setCats((Array.isArray(r.data) ? r.data : (r.data?.data || [])).filter(c => c.is_active !== false)))
    .catch(() => setCats([]));
  useEffect(() => { load(); }, []);
  const add = async () => {
    const v = name.trim();
    if (!v) return;
    setBusy(true);
    try { await api.post('/master/v/vendor-categories', { name: v }); setName(''); toast.success(`Added "${v}"`); load(); }
    catch (e) { toast.error(e?.response?.data?.error || 'Could not add the category'); }
    finally { setBusy(false); }
  };
  const remove = async (c) => {
    if (!window.confirm(`Remove "${c.name}"?`)) return;
    try {
      const r = await api.delete(`/master/v/vendor-categories/${c.id}`);
      toast.success(r.data?.deleted === 'deactivated' ? `"${c.name}" is used by vendors, so it was deactivated` : `Removed "${c.name}"`);
      load();
    } catch (e) { toast.error(e?.response?.data?.error || e?.response?.data?.message || 'Could not remove the category'); }
  };
  return (
    <div style={{ padding: '0 0 16px 0' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
        {cats.map(c => (
          <span key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 4, background: '#ede9fe', color: '#6d28d9', borderRadius: 20, padding: '4px 12px', fontSize: 13, fontWeight: 500 }}>
            {c.name}
            <X size={12} style={{ cursor: 'pointer', opacity: 0.7 }} onClick={() => remove(c)} />
          </span>
        ))}
        {!cats.length && <span style={{ fontSize: 13, color: '#9ca3af' }}>No categories yet.</span>}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <input type="text" value={name} onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && add()}
          placeholder="Add new category…" style={{ ...inputStyle, flex: 1 }} />
        <button onClick={add} disabled={busy}
          style={{ padding: '7px 14px', borderRadius: 8, background: '#8b5cf6', border: 'none', color: '#fff', fontWeight: 600, fontSize: 13, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}>
          <Plus size={14} /> Add
        </button>
      </div>
    </div>
  );
}

export default function ProcurementSettings() {
  const [active,   setActive]   = useState('general');
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [isDirty,  setIsDirty]  = useState(false);
  const [saving,   setSaving]   = useState(false);
  const original                = useRef(DEFAULT_SETTINGS);
  const toast                   = useToast();
  const [warehouses, setWarehouses] = useState([]);
  useEffect(() => {
    api.get('/inventory/warehouses')
      .then(r => setWarehouses(Array.isArray(r.data) ? r.data : (r.data?.warehouses || r.data?.data || [])))
      .catch(() => setWarehouses([]));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    api.get('/procurement/settings', { signal: controller.signal })
      .then(res => {
        const data = res.data?.data ?? DEFAULT_SETTINGS;
        const merged = { ...DEFAULT_SETTINGS, ...data };
        setSettings(merged);
        original.current = merged;
      })
      .catch(e => { if (e.name !== 'CanceledError') console.error('Procurement settings load failed', e); });
    return () => controller.abort();
  }, []);

  const update = (key, val) => {
    setSettings(s => ({ ...s, [key]: val }));
    setIsDirty(true);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      // vendor_categories is edited live in its own section (master vocabulary).
      const { vendor_categories: _vc, ...payload } = settings;
      const res = await api.put('/procurement/settings', payload);
      // Show what the server STORED, not what was typed — a field it did not
      // keep must not look saved.
      const stored = { ...settings, ...(res.data?.data || {}) };
      setSettings(stored);
      original.current = stored;
      setIsDirty(false);
      toast.success('Procurement settings saved');
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    setSettings({ ...original.current });
    setIsDirty(false);
  };

  const S = settings;

  const NumInput = ({ field, min = 0, step = 1 }) => (
    <input
      type="number"
      value={S[field] ?? ''}
      min={min}
      step={step}
      onChange={e => update(field, +e.target.value)}
      style={{ ...inputStyle, width: 130, textAlign: 'right' }}
    />
  );

  const TxtInput = ({ field, placeholder }) => (
    <input
      type="text"
      value={S[field] ?? ''}
      placeholder={placeholder}
      maxLength={10}
      onChange={e => update(field, e.target.value)}
      style={{ ...inputStyle, width: 90, textAlign: 'center', fontFamily: 'monospace', letterSpacing: 1 }}
    />
  );

  const SaveBar = ({ color }) => (
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 24, paddingTop: 16, borderTop: '1px solid #f0f0f4' }}>
      <button
        onClick={handleCancel}
        disabled={!isDirty}
        style={{
          padding: '8px 18px', borderRadius: 8, border: '1px solid #e5e7eb',
          background: '#fff', color: '#374151', fontWeight: 600, fontSize: 13,
          cursor: isDirty ? 'pointer' : 'not-allowed', opacity: isDirty ? 1 : 0.4,
        }}
      >Cancel</button>
      <button
        onClick={handleSave}
        disabled={!isDirty || saving}
        style={{
          padding: '8px 22px', borderRadius: 8, border: 'none',
          background: isDirty && !saving ? color : '#d1d5db',
          color: '#fff', fontWeight: 600, fontSize: 13,
          cursor: isDirty && !saving ? 'pointer' : 'not-allowed',
        }}
      >{saving ? 'Saving…' : 'Save Settings'}</button>
    </div>
  );

  function renderSection() {
    switch (active) {
      case 'general':
        return (
          <SectionCard icon={Settings} color={PURPLE} label="General Settings">
            <Row label="Default Payment Terms (days)" desc="Days allowed for vendor payment after PO is raised">
              <NumInput field="default_payment_terms_days" />
            </Row>
            <Row label="Auto-approve PO below (₹)" desc={`POs under ${fmtINR(S.auto_approve_below)} skip approval`}>
              <NumInput field="auto_approve_below" step={500} />
            </Row>
            <Row label="GRN Quantity Tolerance (%)" desc="Acceptable % deviation on goods received vs ordered">
              <NumInput field="grn_qty_tolerance_pct" step={0.5} />
            </Row>
            <Row label="Min Vendor Rating to Issue PO" desc="Vendors below this score cannot receive new POs">
              <NumInput field="min_vendor_rating" min={1} step={0.5} />
            </Row>
            <SaveBar color={PURPLE} />
          </SectionCard>
        );

      case 'approvals':
        return (
          <SectionCard icon={CheckCircle} color="#0369a1" label="Approval Thresholds">
            <Row label="L1 Approval Limit (₹)" desc={`Manager can approve up to ${fmtINR(S.l1_approval_limit)}`}>
              <NumInput field="l1_approval_limit" step={1000} />
            </Row>
            <Row label="L2 Approval Limit (₹)" desc={`Senior manager can approve up to ${fmtINR(S.l2_approval_limit)}`}>
              <NumInput field="l2_approval_limit" step={5000} />
            </Row>
            <Row label="CFO Approval Above (₹)" desc={`CFO sign-off required above ${fmtINR(S.cfo_approval_above)}`}>
              <NumInput field="cfo_approval_above" step={10000} />
            </Row>
            {/* Segregation of duties. The toggle is phrased as the PERMISSION,
                not the control, so that "on" always reads as the looser state —
                the same direction as every other switch on this page. */}
            <Row
              label="Allow self-approval"
              desc={`Off (recommended): whoever raises a requisition or purchase order cannot also approve it — it must go to another approver. Requests at or below ${fmtINR(S.auto_approve_below)} need no approval and are unaffected.`}
            >
              <Toggle checked={!!S.allow_self_approval} onChange={v => update('allow_self_approval', v)} color="#dc2626" />
            </Row>
            <Row
              label="Purchase requests: manager, then super admin"
              desc="On: a manager's approval is the first step and the request is approved only when the super admin approves it too. The super admin can approve at any time, with or without a manager's step (useful while there are no managers). Off: one approval is enough."
            >
              <Toggle checked={!!S.pr_two_level_approval} onChange={v => update('pr_two_level_approval', v)} color="#0284c7" />
            </Row>
            <Row
              label="Enforce Approved Vendor List"
              desc="On: a purchase order can only buy an item from a vendor approved for it in Vendor Center → Approved Vendors (checked when the order is raised, edited, converted and approved). Items with no approved-vendor entries yet are not blocked."
            >
              <Toggle checked={!!S.enforce_avl} onChange={v => update('enforce_avl', v)} color="#0369a1" />
            </Row>
            <SaveBar color="#0369a1" />
          </SectionCard>
        );

      case 'three_way':
        return (
          <SectionCard icon={Link2} color="#10b981" label="3-Way Match">
            <Row label="Enforce 3-way match on all POs" desc="PO, GRN, and vendor invoice must match before payment is released">
              <Toggle checked={!!S.enforce_3way_match} onChange={v => update('enforce_3way_match', v)} color="#10b981" />
            </Row>
            <Row label="Block payment on mismatch" desc="Prevent payment processing when PO, GRN, or invoice values differ">
              <Toggle checked={!!S.block_payment_on_mismatch} onChange={v => update('block_payment_on_mismatch', v)} color="#10b981" />
            </Row>
            <Row label="Allowable Price Variance (%)" desc="Max % difference permitted between PO price and invoice price">
              <NumInput field="allowable_price_variance_pct" step={0.5} />
            </Row>
            <SaveBar color="#10b981" />
          </SectionCard>
        );

      case 'numbering':
        return (
          <SectionCard icon={Hash} color="#7c5cf0" label="Numbering Series">
            <Row label="Purchase Request Prefix" desc="Prefix used when generating PR numbers (e.g. PR-2024-001)">
              <TxtInput field="pr_prefix" placeholder="PR" />
            </Row>
            <Row label="Purchase Order Prefix" desc="Prefix used when generating PO numbers (e.g. PO-2024-001)">
              <TxtInput field="po_prefix" placeholder="PO" />
            </Row>
            <Row label="GRN Prefix" desc="Prefix used when generating GRN numbers (e.g. GRN-2024-001)">
              <TxtInput field="grn_prefix" placeholder="GRN" />
            </Row>
            <Row label="RFQ Prefix" desc="Prefix used when generating RFQ numbers (e.g. RFQ-2024-001)">
              <TxtInput field="rfq_prefix" placeholder="RFQ" />
            </Row>
            <SaveBar color="#7c5cf0" />
          </SectionCard>
        );

      case 'notifications':
        return (
          <SectionCard icon={Bell} color="#ef4444" label="Notifications & Alerts">
            <Row label="Notify on PO approval" desc="Send notification to requester when a purchase order is approved">
              <Toggle checked={!!S.notify_po_approval} onChange={v => update('notify_po_approval', v)} color="#ef4444" />
            </Row>
            <Row label="Notify on GRN receipt" desc="Send notification when goods are marked as received">
              <Toggle checked={!!S.notify_grn_receipt} onChange={v => update('notify_grn_receipt', v)} color="#ef4444" />
            </Row>
            <Row label="Alert when vendor rating drops" desc="Trigger alert if a vendor's overall rating falls below the minimum">
              <Toggle checked={!!S.alert_vendor_rating_drop} onChange={v => update('alert_vendor_rating_drop', v)} color="#ef4444" />
            </Row>
            <Row label="Alert on overdue delivery" desc="Notify procurement team when a PO's expected delivery date is exceeded">
              <Toggle checked={!!S.alert_overdue_delivery} onChange={v => update('alert_overdue_delivery', v)} color="#ef4444" />
            </Row>
            <SaveBar color="#ef4444" />
          </SectionCard>
        );

      case 'vendor_cats':
        // 30 Nov 26: this list used to edit procurement_settings.vendor_categories,
        // which nothing read — the vendor form's Category picker reads the master
        // vocabulary. It now edits that master directly (each change is live).
        return (
          <SectionCard icon={Tag} color="#8b5cf6" label="Vendor Categories">
            <Row label="Manage Categories" desc="The categories offered on the vendor form and in vendor filters. Changes apply immediately. A category already used by vendors is deactivated rather than deleted.">
              <div />
            </Row>
            <VendorCategoryEditor />
          </SectionCard>
        );

      case 'mrp':
        return (
          <SectionCard icon={BarChart2} color="#0284c7" label="Reorder Rules">
            {/* 30 Nov 26: "Default safety stock" and "Default lead time" sat here
                with no database column behind them — they never saved. Safety
                stock and reorder points are set per item in Inventory →
                Planning; lead time per vendor on the vendor record. */}
            <Row label="Auto-draft purchase requests at reorder point" desc="On: when an item falls to its reorder point, the nightly job drafts a purchase request for review (skipped if the item is already on an open request or order). Off: the suggestion waits in Inventory → Stock Control for someone to convert it.">
              <Toggle checked={S.auto_draft_reorder_prs !== false} onChange={v => update('auto_draft_reorder_prs', v)} color="#0284c7" />
            </Row>
            <Row label="Safety stock & reorder points" desc="Set per item in Inventory → Planning → Parameters, from demand history and the service level.">
              <span style={{ fontSize: 12, color: '#6b7280' }}>Inventory → Planning</span>
            </Row>
            <Row label="Lead time" desc="Set per vendor on the vendor record (Vendor Center → Master). Requisitions converted to orders use it as the expected delivery date.">
              <span style={{ fontSize: 12, color: '#6b7280' }}>Vendor record</span>
            </Row>
            <SaveBar color="#0284c7" />
          </SectionCard>
        );

      case 'quality':
        return (
          <SectionCard icon={Shield} color="#16a34a" label="Quality Rules">
            <Row label="Require Quality Inspection on GRN" desc="On: received stock is held until incoming inspection passes. This is the same switch as Quality → Settings → “Require IQC before stock” — changing it here changes it there.">
              <Toggle checked={!!S.require_quality_inspection} onChange={v => update('require_quality_inspection', v)} color="#16a34a" />
            </Row>
            <Row label="Auto-raise NCR on rejection" desc="On: a goods receipt that rejects any quantity raises a supplier NCR automatically, in the same register Quality → NCR Management uses.">
              <Toggle checked={!!S.auto_ncr_on_rejection} onChange={v => update('auto_ncr_on_rejection', v)} color="#16a34a" />
            </Row>
            <Row label="Inspection sampling" desc="The sampling plan is set in Quality → Settings (IQC sampling plan).">
              <span style={{ fontSize: 12, color: '#6b7280' }}>Quality → Settings</span>
            </Row>
            <SaveBar color="#16a34a" />
          </SectionCard>
        );

      // The rates behind every vendor comparison in the app — Component 360's
      // TCO column and the RFQ award modal both read them. A wrong rate here
      // silently changes which vendor a buyer is told to award, so each row
      // says what the number actually drives.
      case 'tco':
        return (
          <SectionCard icon={Scale} color="#0d9488" label="Total Cost of Ownership">
            {/* Owner, 14 Dec 26: TCO is worked out per COMPONENT. The figures
                below are company defaults for what a component has no record of. */}
            <div style={{ margin: '0 0 12px', padding: '10px 14px', borderRadius: 8, background: '#f0fdfa', border: '1px solid #99f6e4', fontSize: 12.5, lineHeight: 1.55, color: '#115e59' }}>
              Cost of ownership is calculated <strong>for each component separately</strong>. Freight and ordering charges are entered on each line of the
              purchase order when the component is bought, and inspection cost on each line of the goods receipt when it arrives.
              A component's standing ordering and inspection costs can be set on its Item Master.
              The rates on this page are <strong>company defaults</strong>, used only for a component that has no figure of its own, and the comparison labels them “assumed”.
            </div>
            <Row
              label="Rank vendors by total cost of ownership"
              desc="When off, comparisons fall back to unit price alone — the cheapest quote is not usually the cheapest buy"
            >
              <Toggle checked={!!S.tco_enabled} onChange={v => update('tco_enabled', v)} color="#0d9488" />
            </Row>
            <Row label="Evaluation Horizon (months)" desc="Period one-time costs (tooling) and per-order costs are spread over">
              <NumInput field="tco_horizon_months" min={1} step={1} />
            </Row>
            <Row label="Cost of Capital (% / yr)" desc="Prices the money tied up in stock, and the value of a vendor's credit terms">
              <NumInput field="cost_of_capital_pct" min={0} step={0.5} />
            </Row>
            <Row label="Inventory Carrying Cost (% / yr)" desc="Capital, storage, insurance and obsolescence. A component's own holding_cost_pct overrides this">
              <NumInput field="inventory_carrying_pct" min={0} step={0.5} />
            </Row>
            <Row label="Default Ordering Cost per Order (₹)" desc={`Used only for a component with no ordering charges on its purchase orders and none set on its Item Master — then ${fmtINR(S.ordering_cost_per_po)} per order is assumed. Set 0 to assume none`}>
              <NumInput field="ordering_cost_per_po" min={0} step={50} />
            </Row>
            <Row label="Default Inspection Cost per Receipt (₹)" desc="Used only for a component with no inspection cost on its goods receipts and none set on its Item Master. Set 0 to assume none">
              <NumInput field="inspection_cost_per_receipt" min={0} step={50} />
            </Row>
            <Row label="Expediting per Late Order (₹)" desc="Chasing, part loads and line stoppage when a delivery misses its date. Charged in proportion to the vendor's measured late share">
              <NumInput field="expedite_cost_per_late_order" min={0} step={100} />
            </Row>
            <Row label="Rework on a Reject (%)" desc="Handling and replacement cost on top of losing the part, as a % of its landed cost">
              <NumInput field="rework_cost_pct" min={0} step={5} />
            </Row>
            <Row
              label="GST Recoverable as Input Credit (%)"
              desc="At 100% GST is excluded from TCO because it is fully reclaimed. Lower it only where input credit is blocked — the non-creditable share then becomes a real cost"
            >
              <NumInput field="gst_input_credit_pct" min={0} step={5} />
            </Row>
            <Row label="Single-Source Premium (% of spend)" desc="Priced against vendors flagged as the only approved source — no alternative means no leverage and no recovery">
              <NumInput field="single_source_risk_pct" min={0} step={0.5} />
            </Row>
            <Row label="Service Level Factor (z)" desc="Safety-stock cover for lead-time risk. 1.65 ≈ 95% service level, 2.33 ≈ 99%">
              <NumInput field="service_level_z" min={0} step={0.05} />
            </Row>
            <Row label="Day-Count Basis (days / yr)" desc="One year for every time-based rate: carrying cost, credit terms and early-payment discounts. 365 unless your treasury policy uses 360">
              <select
                value={Number(S.tco_day_count_basis) || 365}
                onChange={e => update('tco_day_count_basis', Number(e.target.value))}
                style={{ ...inputStyle, width: 100, textAlign: 'center' }}
              >
                <option value={365}>365</option>
                <option value={360}>360</option>
              </select>
            </Row>
            <Row label="Exchange Rate Max Age (days)" desc="An approved Finance rate older than this, on the day of the comparison, is treated as stale: the quote shows “needs exchange rate” and is not ranked">
              <NumInput field="tco_fx_max_age_days" min={1} step={1} />
            </Row>
            <SaveBar color="#0d9488" />
          </SectionCard>
        );

      case 'freight':
        return (
          <SectionCard icon={Truck} color="#0f766e" label="Freight">
            <Row label="Main Receiving Point" desc="Where freight lanes end. RFQs and purchase orders record no receiving location, so every comparison uses the lane from the vendor to this warehouse">
              <select
                aria-label="Main receiving point"
                value={S.main_receiving_warehouse_id ?? ''}
                onChange={e => update('main_receiving_warehouse_id', e.target.value ? Number(e.target.value) : null)}
                style={{ ...inputStyle, width: 240 }}
              >
                <option value="">— not designated —</option>
                {warehouses.map(w => <option key={w.id} value={w.id}>{w.warehouse_name || w.name}</option>)}
              </select>
            </Row>
            <Row
              label="Use Assumed Freight as a Last Resort"
              desc="When freight is not quoted, cannot be modelled from weight × distance × an approved rate, and has no history, cost it at the % below and mark the comparison PROVISIONAL (not a verified landed cost). Off: such a vendor is shown as needing freight input and is never ranked"
            >
              <Toggle checked={S.tco_assumed_freight_enabled !== false} onChange={v => update('tco_assumed_freight_enabled', v)} color="#0f766e" />
            </Row>
            <Row label="Assumed Freight (% of value)" desc="Applied only as the last resort above, and always labelled “Assumed freight”. Freight entered on a purchase order line for a component, or quoted by the vendor, always comes first">
              <NumInput field="default_freight_pct" min={0} step={0.5} />
            </Row>
            <SaveBar color="#0f766e" />
            <FreightSettingsPanel warehouses={warehouses} mainWarehouseId={original.current?.main_receiving_warehouse_id ?? null} />
          </SectionCard>
        );

      case 'currency':
        return (
          <SectionCard icon={Globe} color="#6d28d9" label="Currency Settings">
            <Row label="Default Currency" desc="The currency every vendor comparison (total cost of ownership, RFQ cost scores, awards) is expressed in. Quotes in other currencies are converted with an approved Finance exchange rate">
              <select
                value={S.default_currency || 'INR'}
                onChange={e => update('default_currency', e.target.value)}
                style={{ ...inputStyle, width: 100, textAlign: 'center' }}
              >
                {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </Row>
            <Row label="Exchange Rates" desc="Maintained and approved by Finance under Finance → Forex Management. A comparison uses only an approved rate that is no older than the limit set under Total Cost of Ownership; otherwise the quote shows “needs exchange rate” and is not ranked">
              <span style={{ fontSize: 12, color: '#6b7280' }}>Finance-approved</span>
            </Row>
            <SaveBar color="#6d28d9" />
          </SectionCard>
        );

      default:
        return null;
    }
  }

  return (
    <ModuleSettingsShell
      title="Procurement Settings"
      subtitle="Configure approvals, 3-way match, numbering series, cost-of-ownership rates and notifications"
      icon={ShoppingBag}
      color={PURPLE}
      sections={SECTIONS}
      activeSection={active}
      onSectionChange={id => { setActive(id); }}
    >
      {renderSection()}
    </ModuleSettingsShell>
  );
}
