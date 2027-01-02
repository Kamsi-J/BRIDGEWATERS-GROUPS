import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { db, getTillId, pricesAreFinal, requestPersistentStorage, seedIfEmpty } from '../db/db';
import { activeBundles, activeItems, activeRides, bundleTickets, createSale, currentPrices, ticketsFor } from '../db/sales';
import { naira } from '../domain/catalog';
import { onCatalogChange, syncOnce } from '../sync/sync';
import { supabaseAuth, supabaseRemote } from '../sync/supabase';
import { confirmOnline, getCashier, onCashier, restoreCashier, signOut, type Cashier } from '../auth/auth';
import { SignIn } from './SignIn';
import { SyncPill } from './SyncPill';
import { bundleKey, itemKey, type Bundle, type Item, type OrderQuantities, type Price, type Ride, type Tender } from '../domain/types';
import { recoverOnStartup } from '../print/runner';
import { printer, usingSimulator } from '../printer';
import { PayModal } from './PayModal';
import { PrintModal } from './PrintModal';
import { ProblemModal } from './ProblemModal';
import { SimulatorPanel } from './SimulatorPanel';
import { Brand } from './Brand';
import { SupervisorExit } from './SupervisorExit';
import { lockDown } from '../kiosk';
import { UpdateModal } from './UpdateModal';
import { APP_VERSION, CHECK_EVERY_MS, checkForUpdate } from '../updates';
import { WEB } from '../web';

// Ride stripes: the park's maroon and gold first, then warm tones that sit with them, so operators can still find rides at a glance.
const RIDE_COLOURS = ['#7d1416', '#b99a5b', '#a8504a', '#6f5a43', '#c98a5e', '#8e6a72', '#5f6f5c', '#9a7f4e'];

interface LastSale { id: string; count: number; first: string; last: string }
/** One row of the order: a ride, discounted item or bundle, and how many tickets each one prints. */
interface OrderLine { key: string; name: string; qty: number; unit: number; perUnit: number; sub?: string }

type Modal =
  | { kind: 'none' }
  | { kind: 'pay' }
  | { kind: 'print'; saleId: string; autoStart: boolean }
  | { kind: 'problem'; saleId: string }
  | { kind: 'exit' }
  | { kind: 'update'; version: string };

export function App() {
  const [ready, setReady] = useState(false);
  const [tillId, setTillId] = useState('T1');
  const [rides, setRides] = useState<Ride[]>([]);
  const [allRides, setAllRides] = useState<Map<string, Ride>>(new Map());
  const [items, setItems] = useState<Item[]>([]);
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const [prices, setPrices] = useState<Map<string, Price>>(new Map());
  const [qty, setQty] = useState<OrderQuantities>({});
  const [modal, setModal] = useState<Modal>({ kind: 'none' });
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [lastSale, setLastSale] = useState<LastSale | null>(null);
  const [attention, setAttention] = useState<string[]>([]);
  const [pricesFinal, setPricesFinal] = useState(false);
  const [updateReady, setUpdateReady] = useState<string | null>(null);
  const [cashier, setCashier] = useState<Cashier | null>(getCashier());
  useEffect(() => onCashier(setCashier), []);

  const refreshCounts = useCallback(async () => {
    const open = await db.sales.where('printStatus').equals('needs_attention').sortBy('createdAtDevice');
    setAttention(open.map((s) => s.id));
  }, []);

  // What sellers can sell right now. Reloaded when the portal sends changes, and every minute so
  // items and bundles with dates appear and go on time, on the till's own clock, even offline.
  const loadCatalog = useCallback(async () => {
    const [r, p, f, i, b, all] = await Promise.all([activeRides(), currentPrices(), pricesAreFinal(), activeItems(), activeBundles(), db.rides.toArray()]);
    setRides(r); setPrices(p); setPricesFinal(f); setItems(i); setBundles(b); setAllRides(new Map(all.map((x) => [x.id, x])));
  }, []);

  useEffect(() => {
    (async () => {
      await seedIfEmpty();
      void requestPersistentStorage();
      lockDown();
      await printer.open();
      await loadCatalog();
      setTillId(await getTillId());
      await restoreCashier(supabaseAuth);
      const unfinished = await recoverOnStartup(printer);
      await refreshCounts();
      setReady(true);
      if (unfinished.length) setModal({ kind: 'print', saleId: unfinished[0], autoStart: false });
    })();
  }, [refreshCounts, loadCatalog]);
  useEffect(() => {
    if (!ready) return;
    const t = window.setInterval(() => void loadCatalog(), 60_000);
    return () => window.clearInterval(t);
  }, [ready, loadCatalog]);

  const rideNames = (b: Bundle) => b.rides.map((r) => `${allRides.get(r.rideId)?.name ?? r.rideId}${r.qty > 1 ? ' ×' + r.qty : ''}`).join(' + ');
  const normalTotal = (b: Bundle) => b.rides.reduce((s, r) => s + (prices.get(r.rideId)?.price ?? 0) * r.qty, 0);

  const lines = useMemo(() => {
    const out: OrderLine[] = [];
    for (const ride of rides) {
      const n = qty[ride.id] ?? 0;
      const p = prices.get(ride.id);
      if (n > 0 && p) out.push({ key: ride.id, name: ride.name, qty: n, unit: p.price, perUnit: 1 });
    }
    for (const it of items) {
      const n = qty[itemKey(it.id)] ?? 0;
      if (n > 0) out.push({ key: itemKey(it.id), name: it.name, qty: n, unit: it.price, perUnit: 1 });
    }
    for (const b of bundles) {
      const n = qty[bundleKey(b.id)] ?? 0;
      if (n > 0) out.push({ key: bundleKey(b.id), name: b.name, qty: n, unit: b.price, perUnit: bundleTickets(b), sub: rideNames(b) });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rides, items, bundles, prices, qty, allRides]);
  // Something in the order that is no longer on sale (its dates ended) drops out of it.
  useEffect(() => {
    const live = new Set([...rides.map((r) => r.id), ...items.map((i) => itemKey(i.id)), ...bundles.map((b) => bundleKey(b.id))]);
    setQty((q) => (Object.keys(q).some((k) => q[k] > 0 && !live.has(k)) ? Object.fromEntries(Object.entries(q).filter(([k]) => live.has(k))) : q));
  }, [rides, items, bundles]);
  const total = lines.reduce((s, l) => s + l.qty * l.unit, 0);
  const ticketCount = lines.reduce((s, l) => s + l.qty * l.perUnit, 0);

  const bump = (key: string, d: number) =>
    setQty((q) => ({ ...q, [key]: Math.max(0, Math.min(99, (q[key] ?? 0) + d)) }));

  const stepperRow = (key: string, name: string, price: string, note?: string) => {
    const n = qty[key] ?? 0;
    return (
      <div className="row">
        <div className="price">{price}{note && <span className="note">{note}</span>}</div>
        <div className="stepper">
          <button className="minus" aria-label={`One less ${name}`} disabled={n === 0} onClick={() => bump(key, -1)}>−</button>
          <div className={'qty' + (n ? ' has' : '')} aria-live="polite">{n}</div>
          <button className="plus" aria-label={`One more ${name}`} onClick={() => bump(key, 1)}>+</button>
        </div>
      </div>
    );
  };

  const pay = async (tender: Tender, cashTendered: number | null) => {
    setPaying(true); setPayError(null);
    try {
      // Saved to disk first. Only then does anything print.
      const { sale, tickets } = await createSale({
        quantities: qty, tender, cashTendered, cashier: cashier ? { userId: cashier.userId, name: cashier.name } : null,
      });
      setQty({});
      setLastSale({ id: sale.id, count: tickets.length, first: tickets[0].serialNo, last: tickets[tickets.length - 1].serialNo });
      setModal({ kind: 'print', saleId: sale.id, autoStart: true });
    } catch (e) {
      setPayError(e instanceof Error ? e.message : String(e));
    } finally {
      setPaying(false);
    }
  };

  const closePrint = async () => {
    setModal({ kind: 'none' });
    await refreshCounts();
    void sync();
  };

  const openProblem = async (saleId: string) => setModal({ kind: 'problem', saleId });

  // Upload to the office: at start, every 30 s, and when the internet comes back. Never blocks selling.
  const sync = useCallback(async () => {
    const t = await getTillId();
    setTillId(t);
    // Signed in offline earlier: now there may be internet to confirm the password with Supabase.
    if (navigator.onLine) await confirmOnline(supabaseAuth);
    await syncOnce(supabaseRemote, { tillId: t, label: WEB ? 'Oakland web till' : `Oakland till ${t.replace(/^T/, '')}`, online: navigator.onLine });
  }, []);
  useEffect(() => {
    if (!ready) return;
    void sync();
    const timer = window.setInterval(sync, 30_000);
    window.addEventListener('online', sync);
    return () => { window.clearInterval(timer); window.removeEventListener('online', sync); };
  }, [ready, sync]);
  // New prices from the portal show straight away; an order already being built keeps its quantities.
  useEffect(() => onCatalogChange(() => void loadCatalog()), [loadCatalog]);

  // Supervisor exit: hold "Till 1" for 3 seconds, or Ctrl+Shift+Q.
  const holdTimer = useRef<number | undefined>(undefined);
  // The web till has no supervisor screen: there is no app to exit and its till number is fixed.
  const startHold = () => { if (!WEB) holdTimer.current = window.setTimeout(() => setModal({ kind: 'exit' }), 3000); };
  const endHold = () => window.clearTimeout(holdTimer.current);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!WEB && e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'q') setModal({ kind: 'exit' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Updates: look at startup and every 2 hours. Offer one only when the till is idle: no order being
  // built, no dialog open, no order left unfinished. Otherwise wait until it is.
  useEffect(() => {
    if (!ready) return;
    const look = async () => setUpdateReady(await checkForUpdate());
    void look();
    const t = window.setInterval(look, CHECK_EVERY_MS);
    return () => window.clearInterval(t);
  }, [ready]);
  const idle = modal.kind === 'none' && ticketCount === 0 && attention.length === 0;
  useEffect(() => {
    if (updateReady && idle) setModal({ kind: 'update', version: updateReady });
  }, [updateReady, idle]);

  const showLast = async (saleId: string) => {
    const ts = await ticketsFor(saleId);
    if (ts.length) setLastSale({ id: saleId, count: ts.length, first: ts[0].serialNo, last: ts[ts.length - 1].serialNo });
  };

  if (!ready) return <div className="app"><div className="topbar"><Brand /></div></div>;

  const exitModal = modal.kind === 'exit' && <SupervisorExit onCancel={() => setModal({ kind: 'none' })} onChanged={() => void sync()} />;
  const updateModal = modal.kind === 'update' && (
    <UpdateModal version={modal.version} onLater={() => { setUpdateReady(null); setModal({ kind: 'none' }); }} />
  );

  if (!cashier) {
    return (
      <>
        <SignIn tillId={tillId} onHoldStart={startHold} onHoldEnd={endHold} />
        {exitModal}
        {updateModal}
      </>
    );
  }

  return (
    <div className="app">
      <div className="topbar">
        <Brand />
        <span className="till" onPointerDown={startHold} onPointerUp={endHold} onPointerLeave={endHold}>{WEB ? 'Web till' : `Till ${tillId.replace(/^T/, '')}`}<span className="ver">v{APP_VERSION}</span></span>
        <span className="spacer" />
        {!pricesFinal && <span className="pill warn" title="Tickets print SAMPLE until Admin or MD marks the prices final in the portal">Sample prices</span>}
        {attention.length > 0 && (
          <button className="pill warn" style={{ border: 0 }}
            onClick={() => setModal({ kind: 'print', saleId: attention[0], autoStart: false })}>
            {attention.length} order{attention.length === 1 ? '' : 's'} not finished printing
          </button>
        )}
        <SyncPill onOpen={() => void sync()} />
        <span className="pill">{usingSimulator ? 'Printer: simulator' : `Printer: ${printer.name}`}</span>
        {WEB && <a className="pill back" href="../events.html" title="Back to the Bridge Waters portal. The till stays signed in.">← Back to portal</a>}
        <span className="who">
          <span>Selling: <strong>{cashier.name}</strong></span>
          <button disabled={ticketCount > 0 || modal.kind !== 'none'} title={ticketCount > 0 ? 'Finish or clear the order first' : undefined}
            onClick={() => { setLastSale(null); void signOut(supabaseAuth); }}>Sign out</button>
        </span>
      </div>

      <div className="main">
        <div className="rides">
          {rides.map((ride, i) => (
            <div key={ride.id} className="ride" style={{ ['--c' as string]: RIDE_COLOURS[i % RIDE_COLOURS.length] }}>
              <h2>{ride.name}</h2>
              {(() => {
                const p = prices.get(ride.id);
                if (!p) return <div className="row"><div className="label">No price set</div></div>;
                return stepperRow(ride.id, ride.name, naira(p.price));
              })()}
            </div>
          ))}
          {items.map((it) => {
            const ride = allRides.get(it.rideId);
            const normal = prices.get(it.rideId)?.price;
            const colour = RIDE_COLOURS[Math.max(0, rides.findIndex((r) => r.id === it.rideId)) % RIDE_COLOURS.length];
            return (
              <div key={it.id} className="ride special" style={{ ['--c' as string]: colour }}>
                <div className="tag">Discounted{ride ? ` · ${ride.name}` : ''}</div>
                <h2>{it.name}</h2>
                {stepperRow(itemKey(it.id), it.name, naira(it.price), normal && normal > it.price ? `was ${naira(normal)}` : undefined)}
              </div>
            );
          })}
          {bundles.map((b) => {
            const normal = normalTotal(b);
            return (
              <div key={b.id} className="ride special bundle">
                <div className="tag">Bundle · {bundleTickets(b)} tickets</div>
                <h2>{b.name}</h2>
                <div className="incl">{rideNames(b)}</div>
                {stepperRow(bundleKey(b.id), b.name, naira(b.price), normal > b.price ? `save ${naira(normal - b.price)}` : undefined)}
              </div>
            );
          })}
        </div>

        <div className="order">
          <header><span className="title">Order</span><span className="count">{ticketCount} ticket{ticketCount === 1 ? '' : 's'}</span></header>
          <div className="lines">
            {lines.length === 0 && <div className="empty">Tap + on a ride to start an order</div>}
            {lines.map((l) => (
              <div key={l.key} className="line">
                <div>
                  <div className="what">{l.qty} × {l.name}</div>
                  <div className="sub">{naira(l.unit)} each{l.perUnit > 1 ? ` · ${l.qty * l.perUnit} tickets` : ''}</div>
                  {l.sub && <div className="sub">{l.sub}</div>}
                </div>
                <div className="amt">{naira(l.qty * l.unit)}</div>
                <button className="x" aria-label={`Remove ${l.name}`} onClick={() => setQty((q) => ({ ...q, [l.key]: 0 }))}>×</button>
              </div>
            ))}
          </div>
          <div className="total"><span>Total</span><span className="big">{naira(total)}</span></div>
          <div className="actions">
            <button disabled={!ticketCount} onClick={() => setQty({})}>Clear</button>
            <button className="primary" disabled={!ticketCount} onClick={() => { setPayError(null); setModal({ kind: 'pay' }); }}>
              Pay {ticketCount ? naira(total) : ''}
            </button>
          </div>
          {lastSale && modal.kind === 'none' && (
            <div className="last" role="status">
              <span className="tick" aria-hidden="true">✓</span>
              <span>
                <strong>{lastSale.count} ticket{lastSale.count === 1 ? '' : 's'} printed</strong>
                <span className="nos">No. {lastSale.first}{lastSale.count > 1 ? `–${lastSale.last}` : ''}</span>
              </span>
              <button onClick={() => openProblem(lastSale.id)}>Tickets didn't come out?</button>
            </div>
          )}
        </div>
      </div>

      {modal.kind === 'pay' && (
        <PayModal total={total} ticketCount={ticketCount} busy={paying} error={payError}
          onCancel={() => setModal({ kind: 'none' })} onConfirm={pay} />
      )}
      {modal.kind === 'print' && (
        <PrintModal key={modal.saleId + String(modal.autoStart)} saleId={modal.saleId} autoStart={modal.autoStart}
          onClose={async () => { const id = modal.saleId; await closePrint(); await showLast(id); }}
          onProblem={() => setModal({ kind: 'problem', saleId: modal.saleId })} />
      )}
      {modal.kind === 'problem' && (
        <ProblemModal saleId={modal.saleId} onCancel={() => setModal({ kind: 'none' })}
          onReprint={() => setModal({ kind: 'print', saleId: modal.saleId, autoStart: true })} />
      )}
      {updateModal}
      {exitModal}
      {usingSimulator && <SimulatorPanel />}
    </div>
  );
}
