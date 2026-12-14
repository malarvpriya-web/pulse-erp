import { useEffect, useState } from 'react';
import api from '@/services/api/client';

/**
 * DepartmentSelect — "which department is this for?" on bills, invoices and
 * journal entries (Finance review, 2 Dec 26).
 *
 * People pick a department they know; the server turns it into that
 * department's cost centre (creating it on first use) and tags the income /
 * expense lines with it, so Budget vs Actual and department reports count it.
 * The value sent is the department NAME (`department` in the request body).
 *
 * The list is the company's departments (Settings → Master Data). Loaded once
 * per page view and shared by every picker on the page.
 */
let cache = null;
const loadDepartments = () => {
  if (!cache) {
    cache = api.get('/admin/config/departments')
      .then(r => (Array.isArray(r.data) ? r.data : r.data?.data || [])
        .filter(d => d && d.is_active !== false)
        .map(d => String(d.name || d.department || d).trim())
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b)))
      .catch(() => { cache = null; return []; });
  }
  return cache;
};

export default function DepartmentSelect({ value, onChange, required = true, id = 'department', style, disabled = false, label = 'Department' }) {
  const [list, setList] = useState([]);
  useEffect(() => { let live = true; loadDepartments().then(l => { if (live) setList(l); }); return () => { live = false; }; }, []);
  const options = value && !list.includes(value) ? [value, ...list] : list;
  return (
    <select id={id} value={value || ''} onChange={e => onChange(e.target.value)} required={required} disabled={disabled}
      aria-label={label} style={style}>
      <option value="">{required ? 'Choose department…' : 'No department'}</option>
      {options.map(d => <option key={d} value={d}>{d}</option>)}
    </select>
  );
}
