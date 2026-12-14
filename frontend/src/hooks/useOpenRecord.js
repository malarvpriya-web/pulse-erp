import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';

/**
 * Open one record named in the address — `/SalesOrders?open=187` — once the
 * page's list has loaded, using the page's own open handler (its detail
 * dialog or edit form). Lets any screen link to a specific quotation, order,
 * enquiry, deal or campaign instead of to a list the reader must search
 * (Marketing → the records a campaign produced, 7 Dec 26).
 *
 *   useOpenRecord(rows, openDetail);
 *   useOpenRecord(rows, openEdit, { fetchOne: id => api.get(...).then(r => r.data) });
 *
 * - Reads the address through the router, so it works inside hub tabs too.
 * - The id is compared as a string, so integer and UUID ids both work.
 * - `fetchOne` (optional) loads a record the list does not hold (filtered out,
 *   another tab, beyond the page); without it a missing id is ignored.
 * - Fires once per id: closing the dialog does not reopen it.
 */
export default function useOpenRecord(rows, open, { param = 'open', fetchOne } = {}) {
  const [sp] = useSearchParams();
  const wanted = sp.get(param);
  const done = useRef(null);

  useEffect(() => {
    if (!wanted || done.current === wanted || typeof open !== 'function') return;
    const list = Array.isArray(rows) ? rows : [];
    const hit = list.find(r => r && String(r.id) === wanted);
    if (hit) { done.current = wanted; open(hit); return; }
    if (!list.length || !fetchOne) return;   // wait for the list, or nothing to fetch with
    done.current = wanted;
    Promise.resolve(fetchOne(wanted))
      .then(rec => { if (rec) open(rec); })
      .catch(() => {});
  }, [wanted, rows, open, fetchOne]);
}
