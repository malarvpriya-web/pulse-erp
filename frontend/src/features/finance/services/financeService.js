import api from '@/services/api/client';

// ── Dashboard ──────────────────────────────────────────────────────────────

export const getFinanceDashboard = async (params = {}) => {
  try {
    const res = await api.get('/finance/dashboard', { params });
    return res.data || {};
  } catch (err) {
    console.error('getFinanceDashboard failed:', err.message);
    return {};
  }
};

// ── Invoices ───────────────────────────────────────────────────────────────

export const getInvoices = async (params = {}) => {
  try {
    const res = await api.get('/finance/invoices', { params });
    return res.data?.rows || res.data?.invoices || res.data || [];
  } catch (err) {
    console.error('getInvoices failed:', err.message);
    return [];
  }
};

export const createInvoice = async (data) => {
  try {
    const res = await api.post('/finance/invoices', data);
    return res.data;
  } catch (err) {
    console.error('createInvoice failed:', err.message);
    throw err;
  }
};

export const updateInvoice = async (id, data) => {
  try {
    const res = await api.put(`/finance/invoices/${id}`, data);
    return res.data;
  } catch (err) {
    console.error('updateInvoice failed:', err.message);
    throw err;
  }
};


// ── Parties ────────────────────────────────────────────────────────────────

export const getParties = async (params = {}) => {
  try {
    const res = await api.get('/finance/parties', { params });
    return res.data?.rows || res.data?.parties || res.data || [];
  } catch (err) {
    console.error('getParties failed:', err.message);
    return [];
  }
};

export const createParty = async (data) => {
  try {
    const res = await api.post('/finance/parties', data);
    return res.data;
  } catch (err) {
    console.error('createParty failed:', err.message);
    throw err;
  }
};

// A PATCH: send only the fields that change (02 Dec 26 — the old PUT rewrote
// every column, so callers had to resend the whole row).
export const updateParty = async (id, data) => {
  try {
    const res = await api.patch(`/finance/parties/${id}`, data);
    return res.data;
  } catch (err) {
    console.error('updateParty failed:', err.message);
    throw err;
  }
};

// Customers & Suppliers page: unlike getParties(), these throw, so the page
// can tell "failed to load" from "nothing here".
export const listPartiesStrict = async (params = {}) => (await api.get('/finance/parties', { params })).data || [];
export const getParty = async (id) => (await api.get(`/finance/parties/${id}`)).data;
export const deleteParty = async (id) => (await api.delete(`/finance/parties/${id}`)).data;
export const checkPartyDuplicate = async (params) => (await api.get('/finance/parties/check-duplicate', { params })).data?.duplicate || null;
// Credit limit / terms / hold — the one store, shared with Sales → Credit Control.
export const setPartyCredit = async (id, body) => (await api.patch(`/finance/parties/${id}/credit`, body)).data;
export const getPartyLedger =async (id, params = {}) => (await api.get(`/finance/parties/${id}/ledger`, { params })).data;
export const getPartyAgeing = async (id) => (await api.get(`/finance/parties/${id}/ageing`)).data;
export const getPartyDocuments = async (id) => (await api.get(`/finance/parties/${id}/documents`)).data;
export const uploadPartyDocument = async (id, file, docType, notes) => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('doc_type', docType || 'Other');
  if (notes) fd.append('notes', notes);
  return (await api.post(`/finance/parties/${id}/documents`, fd, { headers: { 'Content-Type': 'multipart/form-data' } })).data;
};
export const downloadPartyDocument = async (id, docId) =>
  (await api.get(`/finance/parties/${id}/documents/${docId}/download`, { responseType: 'blob' })).data;
export const deletePartyDocument = async (id, docId) => (await api.delete(`/finance/parties/${id}/documents/${docId}`)).data;

export const importParties = async (rows) => {
  try {
    const res = await api.post('/finance/parties/import', { rows });
    return res.data;
  } catch (err) {
    console.error('importParties failed:', err.message);
    throw err;
  }
};

// ── Accounts ───────────────────────────────────────────────────────────────

export const getAccounts = async (params = {}) => {
  try {
    const res = await api.get('/finance/accounts', { params });
    return res.data || [];
  } catch (err) {
    console.error('getAccounts failed:', err.message);
    return [];
  }
};

// ── Bills ──────────────────────────────────────────────────────────────────

export const getBills = async (params = {}) => {
  try {
    const res = await api.get('/finance/bills', { params });
    return res.data?.rows || res.data?.bills || res.data || [];
  } catch (err) {
    console.error('getBills failed:', err.message);
    return [];
  }
};

export const createBill = async (data) => {
  try {
    const res = await api.post('/finance/bills', data);
    return res.data;
  } catch (err) {
    console.error('createBill failed:', err.message);
    throw err;
  }
};

// ── Payments ──────────────────────────────────────────────────────────────

export const getPayments = async (params = {}) => {
  try {
    const res = await api.get('/finance/payments', { params });
    return res.data?.rows || res.data?.payments || res.data || [];
  } catch (err) {
    console.error('getPayments failed:', err.message);
    return [];
  }
};

export const createPayment = async (data) => {
  try {
    const res = await api.post('/finance/payments', data);
    return res.data;
  } catch (err) {
    console.error('createPayment failed:', err.message);
    throw err;
  }
};
