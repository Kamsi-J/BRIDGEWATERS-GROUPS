import { useEffect, useState } from 'react';
import { getSyncStatus, onSyncStatus, type SyncStatus } from '../sync/sync';
import { stamp } from '../printer/escpos';

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Top-bar status of the upload to the office. Calm unless something needs a supervisor. */
export function SyncPill({ onOpen }: { onOpen: () => void }) {
  const [s, setS] = useState<SyncStatus>(getSyncStatus());
  useEffect(() => onSyncStatus(setS), []);

  const waiting = s.waiting ? ` · ${plural(s.waiting, 'sale')} to upload` : '';
  const last = s.lastOk ? `Last upload ${stamp(new Date(s.lastOk))}.` : 'Nothing uploaded yet.';
  let text: string, title: string, warn = false;
  switch (s.state.kind) {
    case 'not_connected': text = `Not connected to office${waiting}`; title = 'Sales are safe on this till. A supervisor connects it (hold Till 1).'; warn = true; break;
    case 'waiting_approval': text = 'Waiting for approval'; title = 'Admin or MD approves this till on the Approved phones page of the portal.'; warn = true; break;
    case 'revoked': text = 'Till not approved'; title = 'This till was removed on the Approved phones page. Ask Admin or MD.'; warn = true; break;
    case 'offline': text = `Offline${waiting}`; title = `No internet. Sales are safe on this till and upload when it's back. ${last}`; break;
    case 'syncing': text = `Uploading${waiting}`; title = last; break;
    case 'error': text = `Upload problem${waiting}`; title = `${s.state.message}. Sales are safe on this till. ${last}`; warn = true; break;
    case 'ok': text = s.waiting ? `Uploading${waiting}` : 'All sales uploaded'; title = last; break;
  }
  return (
    <button className={'pill' + (warn ? ' warn' : '')} style={{ border: 0 }} title={title} onClick={onOpen}>
      {text}
    </button>
  );
}
