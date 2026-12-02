/**
 * Performance Reviews — what a failed manager-review submit tells the user (§209).
 *
 * The catch used to show "Failed to submit manager review" for everything, so a
 * manager whose login has no employee record (400 NO_LINKED_EMPLOYEE) or who
 * sent an unsupported rating (400 INVALID_RATING) could not tell why. A 4xx now
 * shows the server's message; a 5xx or network failure keeps the fallback, since
 * its text can be raw internals.
 *
 * 2026-11-11: the manager review is submitted from the My Team tab (a report's
 * review), never from one's own review page, which used to offer it.
 *
 * 2026-11-26: the manager rates each behaviour parameter 1–5 (50 marks); the
 * system marks are the other 50.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/services/api/client', () => ({ default: api }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { name: 'Mgr' } }) }));
const drawerToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/context/ToastContext', () => ({ useToast: () => drawerToast }));

import PerformanceReviews from '@/features/performance/pages/PerformanceReviews';
import { submitErrorMessage } from '@/features/performance/submitErrorMessage';

const FALLBACK = 'Failed to submit the review';
const axiosError = (status, data) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
// The api client wraps 403 and 5xx into an Error carrying `status`.
const wrapped = (status, message, data) => Object.assign(new Error(message), { status, response: { status, data } });

const CARD = {
  from: '2026-04-01', to: '2026-11-26', marks: {}, system_marks: 40, system_total: 50,
  parts: { goals: { label: 'Goals', max: 25, earned: 20 }, attendance: { label: 'Attendance & punctuality', max: 25, earned: 20 } },
  goals: { goals: 2, achieved: 1, pct: 80 }, tasks: { tasks: 0 }, training: { enrolled: 0 }, attendance: { punctuality_pct: 90, present_days: 100, late_upto_15: 1, late_15_30: 0, late_over_30: 0 },
  behaviour_params: [{ key: 'communication', label: 'Communication', max: 25 }, { key: 'team_coordination', label: 'Team coordination', max: 25 }],
  behaviour_total: 50,
};

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  api.get.mockImplementation(async (url) => {
    if (url === '/performance/review/current') return { data: { id: 5, status: 'self_submitted', employee_name: 'Mgr', cycle_name: 'FY26' } };
    if (url === '/performance/team-reviews') return { data: [{ id: 77, status: 'self_submitted', employee_name: 'Divya', cycle_name: 'FY26', self_rating: 4, achievements: 'Shipped it' }] };
    if (url === '/performance/reviews/77/scorecard') return { data: CARD };
    return { data: [] };
  });
});

async function submitWith(error) {
  api.post.mockRejectedValueOnce(error);
  const { container } = render(<MemoryRouter><PerformanceReviews /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /My Team \(1\)/ }));
  fireEvent.click(await screen.findByRole('button', { name: /^Review$/ }));
  // The manager sees what the employee wrote before rating them.
  expect(container.querySelector('.prf-self-summary').textContent).toContain('Shipped it');
  // One 1–5 rating per behaviour parameter (2 here) — 10 stars.
  await screen.findByRole('radiogroup', { name: 'Communication' });
  expect(container.querySelectorAll('.prf-mgr-modal .prf-star')).toHaveLength(10);
  fireEvent.click(screen.getByRole('radio', { name: 'Communication 4' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Team coordination 5' }));
  // 20 + 25 = 45 / 50 manager + 40 / 50 system = 85 / 100 → 4.3
  expect(container.querySelector('[data-testid="appraisal-total"]').textContent).toMatch(/Total 85 \/ 100.*4\.3 \/ 5/);
  fireEvent.click(screen.getByRole('button', { name: 'Submit review' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/performance/reviews/77/manager-review',
    expect.objectContaining({ behaviour_stars: { communication: 4, team_coordination: 5 }, final_rating: null })));
  return container;
}

const toastText = async (container) => {
  await waitFor(() => expect(container.querySelector('.prf-toast-error')).not.toBeNull());
  return container.querySelector('.prf-toast-error').textContent.trim();
};

describe('manager-review submit error shown to the user', () => {
  it('is not offered on your own review', async () => {
    render(<MemoryRouter><PerformanceReviews /></MemoryRouter>);
    await screen.findByRole('button', { name: /Edit Self Assessment/ });
    expect(screen.queryByRole('button', { name: /Submit Manager Review/ })).toBeNull();
  });

  it.each([
    ['400 NO_LINKED_EMPLOYEE', axiosError(400, {
      error: 'Your login is not linked to an employee record, so it cannot submit a manager review.', code: 'NO_LINKED_EMPLOYEE' }),
     'Your login is not linked to an employee record, so it cannot submit a manager review.'],
    ['400 INVALID_RATING', axiosError(400, { error: 'Final rating can have at most 1 decimal place', code: 'INVALID_RATING', field: 'final_rating' }),
     'Final rating can have at most 1 decimal place'],
    ['409 ASSESSMENT_OTHER_COMPANY', axiosError(409, {
      error: 'This employee\'s talent assessment is held under another company, so the review was not saved.', code: 'ASSESSMENT_OTHER_COMPANY' }),
     'This employee\'s talent assessment is held under another company, so the review was not saved.'],
    ['404 with no message', axiosError(404, {}), FALLBACK],
    ['500 with raw internals', wrapped(500, 'invalid input syntax for type integer: "4.0"', { error: 'invalid input syntax for type integer: "4.0"' }), FALLBACK],
    ['network failure', new Error('Network Error'), FALLBACK],
  ])('%s', async (_name, error, expected) => {
    const container = await submitWith(error);
    expect(await toastText(container)).toBe(expected);
    // The form stays open so the manager can correct and resubmit.
    expect(container.querySelector('.prf-mgr-modal')).not.toBeNull();
  });
});

// The self-assessment drawer used to swallow every error and report success.
describe('self-assessment submit', () => {
  async function openDrawerAndSubmit() {
    api.get.mockImplementation(async (url) => (url === '/performance/review/current'
      ? { data: { id: 88, status: 'self_review_pending', employee_name: 'Uma', cycle_name: 'FY26' } }
      : { data: [] }));
    const { container } = render(<MemoryRouter><PerformanceReviews /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Start Self Assessment/ }));
    const stars = container.querySelectorAll('[aria-label="Self assessment"] .prf-star');
    expect(stars).toHaveLength(5);
    fireEvent.click(stars[3]);
    fireEvent.click(screen.getByRole('button', { name: 'Submit Self Assessment' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/performance/reviews/88/self-review',
      expect.objectContaining({ self_rating: 4 })));
    // Highlights travel as `achievements`, the column the server saves.
    expect(api.post.mock.calls[0][1]).toHaveProperty('achievements');
    expect(api.post.mock.calls[0][1]).not.toHaveProperty('highlights');
    return container;
  }
  beforeEach(() => { drawerToast.error.mockReset(); });

  it.each([
    ['403 NOT_REVIEW_OWNER', wrapped(403, 'You can only submit your own self-review',
      { error: 'You can only submit your own self-review', message: 'You can only submit your own self-review', code: 'NOT_REVIEW_OWNER' }),
     'You can only submit your own self-review'],
    ['403 NO_LINKED_EMPLOYEE', wrapped(403, 'Your login is not linked to an employee record, so it cannot submit a self-review.', {
      code: 'NO_LINKED_EMPLOYEE' }),
     'Your login is not linked to an employee record, so it cannot submit a self-review.'],
    ['400 INVALID_RATING', axiosError(400, { error: 'Self rating can have at most 1 decimal place', code: 'INVALID_RATING' }),
     'Self rating can have at most 1 decimal place'],
    ['500', wrapped(500, 'relation "x" does not exist', {}), 'Failed to submit self assessment'],
  ])('%s: the error is shown and nothing is reported as submitted', async (_n, error, expected) => {
    api.post.mockRejectedValueOnce(error);
    const container = await openDrawerAndSubmit();
    await waitFor(() => expect(drawerToast.error).toHaveBeenCalledWith(expected));
    expect(container.querySelector('[aria-label="Self assessment"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Self assessment submitted successfully');
  });

  it('a successful submit still closes the drawer and confirms', async () => {
    api.post.mockResolvedValueOnce({ data: {} });
    const container = await openDrawerAndSubmit();
    await waitFor(() => expect(container.textContent).toContain('Self assessment submitted'));
    expect(container.querySelector('[aria-label="Self assessment"]')).toBeNull();
    expect(drawerToast.error).not.toHaveBeenCalled();
  });
});

describe('submitErrorMessage', () => {
  it('uses the api client\'s friendly 403 text, and the succession-style `message` key', () => {
    expect(submitErrorMessage(wrapped(403, 'You do not have permission to perform this action.', { error: 'Forbidden' }), FALLBACK))
      .toBe('You do not have permission to perform this action.');
    expect(submitErrorMessage(axiosError(400, { message: 'performance_score can have at most 2 decimal places' }), FALLBACK))
      .toBe('performance_score can have at most 2 decimal places');
    expect(submitErrorMessage(undefined, FALLBACK)).toBe(FALLBACK);
  });
});
