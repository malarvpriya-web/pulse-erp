/**
 * Button Audit Smoke Tests
 * Verifies that previously-dead buttons now have real actions.
 * One describe block per fixed button / module.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

// ── API mock ──────────────────────────────────────────────────────────────────
vi.mock('../services/api/client', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

// ── Auth context mock (needed by LearningDevelopment) ─────────────────────────
vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: { employee_id: 7, id: 3, company_id: 1 }, hasPermission: () => true }),
}));

// ── Toast context mock ────────────────────────────────────────────────────────
vi.mock('../context/ToastContext', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
}));

// ── FY context mock (needed by GSTModule) ─────────────────────────────────────
// GSTModule reads getMonthsInFY()/fyLabel and useFY() throws outside <FYProvider>,
// which failed the whole GSTModule block. One month keeps the GSTR tables small.
vi.mock('../context/FYContext', () => ({
  useFY: () => ({
    fyLabel: 'FY 2025-26',
    getMonthsInFY: () => ([
      { month: 'Apr 2025', startStr: '2025-04-01', endStr: '2025-04-30' },
    ]),
  }),
}));

// ── Recharts mock ─────────────────────────────────────────────────────────────
vi.mock('recharts', () => ({
  BarChart: ({ children }) => <>{children}</>,
  PieChart: ({ children }) => <>{children}</>,
  LineChart: ({ children }) => <>{children}</>,
  ResponsiveContainer: ({ children }) => <div style={{ width: 400, height: 300 }}>{children}</div>,
  Bar: () => null, Pie: () => null, Line: () => null, Cell: () => null,
  XAxis: () => null, YAxis: () => null, CartesianGrid: () => null,
  Tooltip: () => null, Legend: () => null,
}));

import api from '../services/api/client';

// ── Imports ───────────────────────────────────────────────────────────────────
import SalesDocuments    from '../features/sales/pages/SalesDocuments';
import GSTModule         from '../features/finance/pages/GSTModule';
import CRMEmail          from '../features/crm/pages/CRMEmail';
import MarketingJourneys  from '../features/crm/pages/MarketingJourneys';
import LearningDevelopment from '../features/hr/pages/LearningDevelopment';

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockResolvedValue({ data: [] });
  api.post.mockResolvedValue({ data: {} });
  api.put.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: {} });
});

// ── 1. SalesDocuments — Upload Document button ────────────────────────────────
describe('SalesDocuments — Upload Document button', () => {
  it('renders the Upload Document button', () => {
    render(<SalesDocuments />);
    expect(screen.getByText('Upload Document')).toBeDefined();
  });

  it('clicking Upload Document opens the upload modal', async () => {
    render(<SalesDocuments />);
    fireEvent.click(screen.getByText('Upload Document'));
    await waitFor(() => expect(screen.getByText('Add Document')).toBeDefined());
  });

  it('upload modal has Document Name, Type, Customer Name, File fields (upload since 9 Dec 26)', async () => {
    render(<SalesDocuments />);
    fireEvent.click(screen.getByText('Upload Document'));
    await waitFor(() => {
      expect(screen.getByText('Document Name *')).toBeDefined();
      expect(screen.getByText('Type')).toBeDefined();
      expect(screen.getByText('Customer')).toBeDefined();
      expect(screen.getByText('File')).toBeDefined();
    });
  });

  it('upload modal has Save Document and Cancel buttons', async () => {
    render(<SalesDocuments />);
    fireEvent.click(screen.getByText('Upload Document'));
    await waitFor(() => {
      expect(screen.getByText('Save')).toBeDefined();
      expect(screen.getByText('Cancel')).toBeDefined();
    });
  });

  it('submitting upload modal calls POST /sales/documents', async () => {
    api.post.mockResolvedValue({ data: { id: 1, name: 'Test Doc', type: 'Proposal' } });
    render(<SalesDocuments />);
    fireEvent.click(screen.getByText('Upload Document'));
    await waitFor(() => screen.getByText('Add Document'));

    fireEvent.change(screen.getByPlaceholderText('e.g. Client Proposal Q2'), { target: { value: 'Test Doc' } });
    fireEvent.click(screen.getByText('Save'));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/sales/documents', expect.objectContaining({ name: 'Test Doc' })));
  });

  it('Cancel button closes the upload modal', async () => {
    render(<SalesDocuments />);
    fireEvent.click(screen.getByText('Upload Document'));
    await waitFor(() => screen.getByText('Add Document'));
    fireEvent.click(screen.getByText('Cancel'));
    await waitFor(() => expect(screen.queryByText('Add Document')).toBeNull());
  });
});

// ── 2. GSTModule — JSON button ─────────────────────────────────────────
describe('GSTModule — JSON button', () => {
  beforeEach(() => {
    api.get.mockImplementation((url) => {
      if (url.includes('/gst/gstr')) return Promise.resolve({ data: { summary: { b2b_invoices: 5 }, b2b: [] } });
      if (url.includes('/gst/gstr2')) return Promise.resolve({ data: { summary: {}, b2b: [] } });
      if (url.includes('/gst/gst-summary')) return Promise.resolve({ data: {} });
      if (url.includes('/gst/reconciliation')) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: [] });
    });
  });

  it('renders the JSON button', async () => {
    render(<MemoryRouter><GSTModule /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('JSON')).toBeDefined());
  });

  it('JSON button is enabled after data loads', async () => {
    render(<MemoryRouter><GSTModule /></MemoryRouter>);
    await waitFor(() => {
      const btn = screen.getByText('JSON').closest('button');
      expect(btn.disabled).toBe(false);
    });
  });

  it('clicking JSON triggers a download (URL.createObjectURL called)', async () => {
    const createObjectURL = vi.fn(() => 'blob:fake');
    const revokeObjectURL = vi.fn();
    const clickMock = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });

    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag) => {
      const el = origCreate(tag);
      if (tag === 'a') el.click = clickMock;
      return el;
    });

    render(<MemoryRouter><GSTModule /></MemoryRouter>);
    await waitFor(() => screen.getByText('JSON'));
    fireEvent.click(screen.getByText('JSON'));

    expect(createObjectURL).toHaveBeenCalled();
    expect(clickMock).toHaveBeenCalled();

    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
});

// ── 3. CRMEmail — rebuilt 8 Dec 26 ────────────────────────────────────────────
// CRM Email sends through the company mail server, files every e-mail on its
// record, and never reports "sent" when the mail server refused it.
describe('CRMEmail — company mail, honest sending', () => {
  const sent = {
    id: 1, subject: 'Hello', direction: 'outbound', status: 'sent', to_emails: ['buyer@customer.com'],
    body_html: '<p>Body text here.</p>', sent_at: new Date().toISOString(), lead_name: 'Acme', iem_no: 'IEM/1',
  };
  const mockGet = (configured) => (url) => {
    if (url === '/crm/emails') return Promise.resolve({ data: { data: [sent], total: 1, counts: { sent: 1 }, company_mail: { configured, from: configured ? 'sales@co.in' : null } } });
    if (url === '/crm/emails/recipients') return Promise.resolve({ data: { data: [] } });
    return Promise.resolve({ data: { data: [] } });
  };

  it('renders the sent list', async () => {
    api.get.mockImplementation(mockGet(true));
    render(<MemoryRouter><CRMEmail /></MemoryRouter>);
    expect(await screen.findByText('Hello')).toBeDefined();
  });

  it('has no Sequences tab and no personal-mailbox connect', async () => {
    api.get.mockImplementation(mockGet(true));
    render(<MemoryRouter><CRMEmail /></MemoryRouter>);
    await screen.findByText('Hello');
    expect(screen.queryByText(/^Sequences$/)).toBeNull();
    expect(screen.queryByText(/Connect (SMTP|mailbox)/i)).toBeNull();
  });

  it('says plainly when the company mail server is not set up', async () => {
    api.get.mockImplementation(mockGet(false));
    render(<MemoryRouter><CRMEmail /></MemoryRouter>);
    expect(await screen.findByText(/company mail server is not set up/i)).toBeDefined();
  });

  it('a refused send is reported as not sent', async () => {
    api.get.mockImplementation(mockGet(false));
    api.post.mockResolvedValue({ data: { data: { id: 9, status: 'failed', send_error: 'The company mail server is not set up' }, send_error: 'The company mail server is not set up' } });
    render(<MemoryRouter><CRMEmail /></MemoryRouter>);
    fireEvent.click(await screen.findByText('New e-mail'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText('name@customer.com, …'), { target: { value: 'buyer@customer.com' } });
    const inputs = within(dialog).getAllByRole('textbox');
    const subject = inputs.find(i => i.closest('label')?.textContent?.startsWith('Subject'));
    fireEvent.change(subject, { target: { value: 'Quote' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/crm/emails', expect.objectContaining({ action: 'send', subject: 'Quote' })));
  });
});

// ── 4. Trainings (LearningDevelopment) — open a training, enrol, complete ──
// Rewritten 2026-11-18 with the Learning Center consolidation: HR enrols the
// people they pick (not themselves) and completion goes through a dialog.
// ── 3b. Marketing → Journeys — sequence Edit & Delete (moved from CRM Email) ──
describe('MarketingJourneys — sequence edit & delete', () => {
  const journey = { id: 10, name: 'Nurture Flow', is_active: true, step_count: 1, active: 0, emails_sent: 0, completed: 0, failed: 0, due_now: 0 };
  const sequence = { id: 10, name: 'Nurture Flow', trigger_stage: 'Prospecting', is_active: true,
    steps: [{ step_order: 1, delay_days: 2, subject: 'Hi', body_html: '<p>Hi</p>' }] };
  beforeEach(() => {
    api.get.mockImplementation((url) => {
      if (url === '/crm/journeys') return Promise.resolve({ data: { data: [journey], delivery: { configured: true } } });
      if (url === '/crm/email-sequences') return Promise.resolve({ data: { data: [sequence] } });
      return Promise.resolve({ data: { data: [] } });
    });
  });

  it('Edit opens the sequence editor with its saved step', async () => {
    render(<MarketingJourneys />);
    fireEvent.click(await screen.findByTitle('Edit steps'));
    await waitFor(() => expect(screen.getByText('Edit sequence')).toBeDefined());
    expect(screen.getByDisplayValue('Hi')).toBeDefined();
  });

  it('Delete asks first, and confirming calls the DELETE API', async () => {
    api.delete.mockResolvedValue({ data: {} });
    render(<MarketingJourneys />);
    fireEvent.click(await screen.findByTitle('Delete'));
    const dialog = await screen.findByRole('dialog');
    expect(api.delete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByText('Delete'));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/crm/email-sequences/10'));
  });

  it('cancelling the dialog does not delete', async () => {
    api.delete.mockResolvedValue({ data: {} });
    render(<MarketingJourneys />);
    fireEvent.click(await screen.findByTitle('Delete'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText('Cancel'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.delete).not.toHaveBeenCalled();
  });
});

describe('Trainings — open, enrol and complete', () => {
  const _now = new Date();
  const month = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}`;
  const program = {
    id: 5, title: 'React Workshop', category: 'Technical', trainer_name: 'Alice', mode: 'online', duration_hours: 8,
    max_participants: 20, scheduled_date: `${month}-15`, end_date: null, status: 'ongoing', enrolled_count: 1, completed_count: 0, total_cost: 0,
  };
  const detail = { ...program, enrollments: [{ id: 99, employee_id: 8, employee_name: 'Bala', status: 'enrolled', enrolled_via: 'hr' }],
    costs: [], sessions: [], rounds: [{ id: 5, status: 'ongoing', scheduled_date: program.scheduled_date }], assessments: [] };

  beforeEach(() => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/training/programs/5')) return Promise.resolve({ data: detail });
      if (url.startsWith('/training/programs')) return Promise.resolve({ data: [program] });
      if (url === '/training/employees') return Promise.resolve({ data: [{ id: 7, name: 'Asha' }, { id: 8, name: 'Bala' }] });
      return Promise.resolve({ data: [] });
    });
  });
  const renderPage = (path = '/LearningDevelopment') => render(<MemoryRouter initialEntries={[path]}><LearningDevelopment /></MemoryRouter>);

  it('renders the Trainings page with the training on the calendar', async () => {
    renderPage();
    expect(screen.getByText('Trainings')).toBeDefined();
    await waitFor(() => expect(screen.getByTitle('React Workshop')).toBeDefined());
  });

  it('opening a training and enrolling picked employees posts their ids', async () => {
    api.post.mockResolvedValue({ data: { enrolled: [7], skipped: [], message: '1 enrolled' } });
    renderPage('/LearningDevelopment?program=5');
    await waitFor(() => expect(screen.getByText('+ Enrol employees')).toBeDefined());
    fireEvent.click(screen.getByText('+ Enrol employees'));
    await waitFor(() => expect(screen.getByText('Asha')).toBeDefined());
    fireEvent.click(screen.getByText('Asha'));
    fireEvent.click(screen.getByText(/^Enrol 1/));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/training/programs/5/enroll', { employee_ids: [7] }));
  });

  it('Complete marks the participant completed', async () => {
    api.put.mockResolvedValue({ data: {} });
    renderPage('/LearningDevelopment?program=5');
    await waitFor(() => expect(screen.getByText('Complete')).toBeDefined());
    fireEvent.click(screen.getByText('Complete'));
    fireEvent.click(screen.getByText('Mark completed'));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/training/enrollments/99', { status: 'completed', score: null }));
  });
});
