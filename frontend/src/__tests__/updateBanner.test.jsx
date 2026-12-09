import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import UpdateBanner from '@/components/UpdateBanner';

// "A new version of Pulse is ready — Update now" (9 Dec 26).
const serverSays = (build) => vi.fn(async () => ({ ok: true, json: async () => ({ build }) }));
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

describe('UpdateBanner', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('stays hidden while the server has the same build', async () => {
    vi.stubGlobal('fetch', serverSays('abc-1'));
    render(<UpdateBanner currentBuild="abc-1" />);
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toMatch(/^\/version\.json\?t=\d+$/);
    expect(screen.queryByText(/new version of Pulse/)).toBeNull();
  });

  it('shows Update now when the server has a newer build; Update now reloads', async () => {
    vi.stubGlobal('fetch', serverSays('abc-2'));
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    render(<UpdateBanner currentBuild="abc-1" />);
    await flush();
    expect(screen.getByText('A new version of Pulse is ready.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Update now' }));
    await flush();
    expect(reload).toHaveBeenCalled();
  });

  it('checks again on its timer and when the window regains focus', async () => {
    vi.useFakeTimers();
    const f = serverSays('abc-1');
    vi.stubGlobal('fetch', f);
    render(<UpdateBanner currentBuild="abc-1" checkEveryMs={1000} />);
    await flush();
    await act(async () => { vi.advanceTimersByTime(1000); });
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(f.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('Later hides it, and a dev build never checks', async () => {
    vi.stubGlobal('fetch', serverSays('abc-2'));
    const { unmount } = render(<UpdateBanner currentBuild="abc-1" />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(screen.queryByText(/new version of Pulse/)).toBeNull();
    unmount();
    const f = serverSays('abc-2');
    vi.stubGlobal('fetch', f);
    render(<UpdateBanner currentBuild="dev" />);
    await flush();
    expect(f).not.toHaveBeenCalled();
  });
});
