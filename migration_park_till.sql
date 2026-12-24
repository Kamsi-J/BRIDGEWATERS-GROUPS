-- ============================================================
-- OAKLAND AMUSEMENT PARK TILL: sales upload, ride prices, till approval
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
-- Needs migration_md_workflow.sql and migration_device_binding.sql first.
--
-- How it works
--   * Each till signs in with its own staff account, role "park_till"
--     (Admin creates it on the Staff page). The till enters it once.
--   * The till then appears on the Approved phones page. It can upload
--     nothing until Admin or MD approves it, whether or not the phone lock is on.
--   * The till sells offline and uploads its sales whenever it has internet,
--     through park_upload(). Uploading the same sale twice is harmless.
--   * Ride prices live here. The till downloads them (park_catalog()).
--     Admin and MD change them on the Amusement park page in the portal.
--     A new price is a new row, so every past sale keeps the price it was sold at.
--   * Sales and revenue are visible to the MD only.
-- ============================================================

-- ── 1. ROLE ───────────────────────────────────────────────────────────────
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check
  CHECK (role IN ('banqueting_manager','bdm','admin','md','storekeeper','cashier','park_till','gm'));
-- ('gm' is added by migration_gm_role.sql; listed here too so the two can run in either order.)

-- ── 2. RIDES AND PRICES ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.park_rides (
  id         TEXT PRIMARY KEY,                    -- slug, e.g. 'roller-coaster'
  name       TEXT NOT NULL,                       -- printed on the ticket
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.park_prices (
  id             TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  ride_id        TEXT NOT NULL REFERENCES public.park_rides(id),
  price          INTEGER NOT NULL CHECK (price > 0),   -- whole naira
  effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by     UUID DEFAULT auth.uid(),
  created_at     TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS park_prices_ride_idx ON public.park_prices (ride_id, effective_from DESC);

-- Starting rides. Only the Roller Coaster price is real (from a ticket, 24 Dec 2026);
-- the rest are placeholders until the MD confirms. Ids match the till's own seed data.
INSERT INTO public.park_rides (id, name, sort) VALUES
  ('bumper-car','Bumper Car',1), ('roller-coaster','Roller Coaster',2), ('coffee-cup','Coffee Cup',3),
  ('carousel','Carousel',4), ('pirate-ship','Pirate Ship',5)
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.park_prices (id, ride_id, price, effective_from) VALUES
  ('bumper-car:v1','bumper-car',2000,'2026-01-01'), ('roller-coaster:v1','roller-coaster',3000,'2026-01-01'),
  ('coffee-cup:v1','coffee-cup',1500,'2026-01-01'), ('carousel:v1','carousel',1500,'2026-01-01'),
  ('pirate-ship:v1','pirate-ship',2000,'2026-01-01')
ON CONFLICT (id) DO NOTHING;

-- While false, tills print "SAMPLE - NOT VALID FOR RIDES" on every ticket.
INSERT INTO public.app_settings (key, value) VALUES ('park_prices_final', 'false'::jsonb)
  ON CONFLICT (key) DO NOTHING;

-- ── 3. SALES (copied up from the tills) ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.park_sales (
  id                UUID PRIMARY KEY,               -- made on the till
  till_id           TEXT NOT NULL,                  -- 'T1', 'T2'
  user_id           UUID NOT NULL,                  -- the till's account
  total             INTEGER NOT NULL CHECK (total >= 0),
  tender            TEXT NOT NULL CHECK (tender IN ('cash','pos','transfer')),
  cash_tendered     INTEGER,
  print_status      TEXT NOT NULL,
  created_at_device TIMESTAMPTZ NOT NULL,           -- when it was sold (till clock)
  received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS park_sales_time_idx ON public.park_sales (created_at_device DESC);

CREATE TABLE IF NOT EXISTS public.park_sale_lines (
  id         UUID PRIMARY KEY,
  sale_id    UUID NOT NULL REFERENCES public.park_sales(id) ON DELETE CASCADE,
  ride_id    TEXT NOT NULL,
  qty        INTEGER NOT NULL CHECK (qty > 0),
  price_id   TEXT NOT NULL,
  unit_price INTEGER NOT NULL CHECK (unit_price >= 0)
);
CREATE INDEX IF NOT EXISTS park_sale_lines_sale_idx ON public.park_sale_lines (sale_id);

CREATE TABLE IF NOT EXISTS public.park_tickets (
  id           UUID PRIMARY KEY,
  sale_id      UUID NOT NULL REFERENCES public.park_sales(id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL,
  ride_id      TEXT NOT NULL,
  ride_name    TEXT NOT NULL,
  price        INTEGER NOT NULL,
  ticket_no    TEXT NOT NULL UNIQUE,                -- printed "Ticket No"; two tills can't share one
  print_status TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS park_tickets_sale_idx ON public.park_tickets (sale_id);

-- Reprints, "didn't come out", purged print jobs: the till's own log, kept for checks.
CREATE TABLE IF NOT EXISTS public.park_audit (
  id                UUID PRIMARY KEY,
  till_id           TEXT NOT NULL,
  user_id           UUID NOT NULL,
  action            TEXT NOT NULL,
  entity            TEXT NOT NULL,
  entity_id         TEXT NOT NULL,
  payload           JSONB,
  created_at_device TIMESTAMPTZ NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── 4. WHO SEES WHAT ──────────────────────────────────────────────────────
ALTER TABLE public.park_rides      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.park_prices     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.park_sales      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.park_sale_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.park_tickets    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.park_audit      ENABLE ROW LEVEL SECURITY;

-- Rides and prices: Admin and MD read and change them (tills use park_catalog()).
DROP POLICY IF EXISTS "park_rides_read"   ON public.park_rides;
DROP POLICY IF EXISTS "park_rides_write"  ON public.park_rides;
DROP POLICY IF EXISTS "park_prices_read"  ON public.park_prices;
DROP POLICY IF EXISTS "park_prices_write" ON public.park_prices;
CREATE POLICY "park_rides_read"   ON public.park_rides  FOR SELECT TO authenticated USING (public.my_role() IN ('admin','md'));
CREATE POLICY "park_rides_write"  ON public.park_rides  FOR ALL    TO authenticated
  USING (public.my_role() IN ('admin','md')) WITH CHECK (public.my_role() IN ('admin','md'));
CREATE POLICY "park_prices_read"  ON public.park_prices FOR SELECT TO authenticated USING (public.my_role() IN ('admin','md'));
-- Prices are only ever added, never edited or deleted, so the history stays true.
CREATE POLICY "park_prices_write" ON public.park_prices FOR INSERT TO authenticated
  WITH CHECK (public.my_role() IN ('admin','md'));

-- Sales: MD only. Nobody writes them directly; tills go through park_upload().
DROP POLICY IF EXISTS "park_sales_md"   ON public.park_sales;
DROP POLICY IF EXISTS "park_lines_md"   ON public.park_sale_lines;
DROP POLICY IF EXISTS "park_tickets_md" ON public.park_tickets;
DROP POLICY IF EXISTS "park_audit_md"   ON public.park_audit;
CREATE POLICY "park_sales_md"   ON public.park_sales      FOR SELECT TO authenticated USING (public.my_role() = 'md');
CREATE POLICY "park_lines_md"   ON public.park_sale_lines FOR SELECT TO authenticated USING (public.my_role() = 'md');
CREATE POLICY "park_tickets_md" ON public.park_tickets    FOR SELECT TO authenticated USING (public.my_role() = 'md');
CREATE POLICY "park_audit_md"   ON public.park_audit      FOR SELECT TO authenticated USING (public.my_role() = 'md');

-- The phone lock applies here as it does to events and requisitions.
DROP POLICY IF EXISTS "device_gate" ON public.park_rides;
CREATE POLICY "device_gate" ON public.park_rides  AS RESTRICTIVE FOR ALL TO authenticated USING (public.device_ok()) WITH CHECK (public.device_ok());
DROP POLICY IF EXISTS "device_gate" ON public.park_prices;
CREATE POLICY "device_gate" ON public.park_prices AS RESTRICTIVE FOR ALL TO authenticated USING (public.device_ok()) WITH CHECK (public.device_ok());
DROP POLICY IF EXISTS "device_gate" ON public.park_sales;
CREATE POLICY "device_gate" ON public.park_sales  AS RESTRICTIVE FOR ALL TO authenticated USING (public.device_ok()) WITH CHECK (public.device_ok());

-- ── 5. TILL FUNCTIONS ─────────────────────────────────────────────────────
-- A till may only talk to the database from an APPROVED device, lock or no lock.
CREATE OR REPLACE FUNCTION public.park_till_ok()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.my_role() = 'park_till' AND EXISTS (
    SELECT 1 FROM public.devices d
     WHERE d.user_id = auth.uid() AND d.status = 'approved'
       AND d.token_hash = public.request_device_hash()
       AND length(public.request_device_token()) >= 32)
$$;

-- Rides, the price in force for each, and whether prices are final.
CREATE OR REPLACE FUNCTION public.park_catalog()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.park_till_ok() THEN RAISE EXCEPTION 'This till is not approved yet'; END IF;
  RETURN jsonb_build_object(
    'rides', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'name',name,'active',active,'sort',sort) ORDER BY sort)
                         FROM public.park_rides), '[]'::jsonb),
    'prices', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'rideId',p.ride_id,'price',p.price,'effectiveFrom',p.effective_from))
                          FROM public.park_prices p), '[]'::jsonb),
    'pricesFinal', COALESCE((SELECT (value)::text = 'true' FROM public.app_settings WHERE key = 'park_prices_final'), false));
END;
$$;

-- Sales and log entries from a till. Sales, lines and tickets are matched on their own ids,
-- so a sale sent twice is stored once; a later upload only updates print state (reprints).
CREATE OR REPLACE FUNCTION public.park_upload(p_till TEXT, p_sales JSONB, p_audit JSONB DEFAULT '[]'::jsonb)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  uid UUID := auth.uid();
  s JSONB; l JSONB; t JSONB; a JSONB;
  n_sales INT := 0; n_audit INT := 0;
BEGIN
  IF NOT public.park_till_ok() THEN RAISE EXCEPTION 'This till is not approved yet'; END IF;
  IF p_till !~ '^T[0-9]{1,2}$' THEN RAISE EXCEPTION 'Bad till id %', p_till; END IF;

  FOR s IN SELECT * FROM jsonb_array_elements(COALESCE(p_sales, '[]'::jsonb)) LOOP
    INSERT INTO public.park_sales (id, till_id, user_id, total, tender, cash_tendered, print_status, created_at_device)
    VALUES ((s->>'id')::uuid, p_till, uid, (s->>'total')::int, s->>'tender', (s->>'cashTendered')::int,
            s->>'printStatus', (s->>'createdAtDevice')::timestamptz)
    ON CONFLICT (id) DO UPDATE SET print_status = EXCLUDED.print_status, updated_at = NOW()
      WHERE park_sales.user_id = uid;

    FOR l IN SELECT * FROM jsonb_array_elements(COALESCE(s->'lines', '[]'::jsonb)) LOOP
      INSERT INTO public.park_sale_lines (id, sale_id, ride_id, qty, price_id, unit_price)
      VALUES ((l->>'id')::uuid, (s->>'id')::uuid, l->>'rideId', (l->>'qty')::int, l->>'priceId', (l->>'unitPriceCharged')::int)
      ON CONFLICT (id) DO NOTHING;
    END LOOP;

    FOR t IN SELECT * FROM jsonb_array_elements(COALESCE(s->'tickets', '[]'::jsonb)) LOOP
      INSERT INTO public.park_tickets (id, sale_id, seq, ride_id, ride_name, price, ticket_no, print_status, attempts, last_error)
      VALUES ((t->>'id')::uuid, (s->>'id')::uuid, (t->>'seq')::int, t->>'rideId', t->>'rideName', (t->>'price')::int,
              t->>'serialNo', t->>'printStatus', (t->>'attempts')::int, t->>'lastError')
      ON CONFLICT (id) DO UPDATE SET print_status = EXCLUDED.print_status, attempts = EXCLUDED.attempts,
                                     last_error = EXCLUDED.last_error, updated_at = NOW();
    END LOOP;
    n_sales := n_sales + 1;
  END LOOP;

  FOR a IN SELECT * FROM jsonb_array_elements(COALESCE(p_audit, '[]'::jsonb)) LOOP
    INSERT INTO public.park_audit (id, till_id, user_id, action, entity, entity_id, payload, created_at_device)
    VALUES ((a->>'id')::uuid, p_till, uid, a->>'action', a->>'entity', a->>'entityId', a->'payload', (a->>'createdAt')::timestamptz)
    ON CONFLICT (id) DO NOTHING;
    n_audit := n_audit + 1;
  END LOOP;

  UPDATE public.devices SET last_seen_at = NOW()
   WHERE user_id = uid AND token_hash = public.request_device_hash();
  RETURN jsonb_build_object('sales', n_sales, 'audit', n_audit);
END;
$$;

-- ── 6. PORTAL FUNCTIONS ───────────────────────────────────────────────────
-- MD: takings between two dates (Lagos time), by day, ride, payment type and till.
CREATE OR REPLACE FUNCTION public.park_summary(p_from DATE, p_to DATE)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE r JSONB;
BEGIN
  IF public.my_role() <> 'md' OR NOT public.device_ok() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  WITH s AS (
    SELECT * FROM public.park_sales
     WHERE (created_at_device AT TIME ZONE 'Africa/Lagos')::date BETWEEN p_from AND p_to),
  l AS (SELECT l.*, s.created_at_device FROM public.park_sale_lines l JOIN s ON s.id = l.sale_id)
  SELECT jsonb_build_object(
    'total',   COALESCE((SELECT sum(total) FROM s), 0),
    'sales',   (SELECT count(*) FROM s),
    'tickets', COALESCE((SELECT sum(qty) FROM l), 0),
    'byDay',   COALESCE((SELECT jsonb_agg(x ORDER BY x->>'day') FROM (
                 SELECT jsonb_build_object('day', (created_at_device AT TIME ZONE 'Africa/Lagos')::date,
                        'total', sum(total), 'sales', count(*)) x
                   FROM s GROUP BY (created_at_device AT TIME ZONE 'Africa/Lagos')::date) d), '[]'::jsonb),
    'byRide',  COALESCE((SELECT jsonb_agg(x ORDER BY (x->>'total')::int DESC) FROM (
                 SELECT jsonb_build_object('ride', COALESCE(r.name, l.ride_id), 'tickets', sum(l.qty),
                        'total', sum(l.qty * l.unit_price)) x
                   FROM l LEFT JOIN public.park_rides r ON r.id = l.ride_id GROUP BY COALESCE(r.name, l.ride_id)) d), '[]'::jsonb),
    'byTender',COALESCE((SELECT jsonb_object_agg(tender, t) FROM (SELECT tender, sum(total) t FROM s GROUP BY tender) d), '{}'::jsonb),
    'byTill',  COALESCE((SELECT jsonb_object_agg(till_id, t) FROM (SELECT till_id, sum(total) t FROM s GROUP BY till_id) d), '{}'::jsonb),
    'reprints',(SELECT count(*) FROM public.park_audit a
                 WHERE a.action = 'reprint' AND (a.created_at_device AT TIME ZONE 'Africa/Lagos')::date BETWEEN p_from AND p_to),
    'lastUpload', (SELECT max(received_at) FROM public.park_sales)
  ) INTO r;
  RETURN r;
END;
$$;

-- Admin/MD: set a ride's price from now on.
CREATE OR REPLACE FUNCTION public.park_set_price(p_ride TEXT, p_price INTEGER)
RETURNS VOID LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF public.my_role() NOT IN ('admin','md') OR NOT public.device_ok() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF p_price IS NULL OR p_price <= 0 THEN RAISE EXCEPTION 'Price must be more than zero'; END IF;
  INSERT INTO public.park_prices (ride_id, price) VALUES (p_ride, p_price);
END;
$$;

-- Admin/MD: prices are real now (tills stop printing SAMPLE), or not.
CREATE OR REPLACE FUNCTION public.park_set_prices_final(p_final BOOLEAN)
RETURNS VOID LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF public.my_role() NOT IN ('admin','md') OR NOT public.device_ok() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  INSERT INTO public.app_settings (key, value) VALUES ('park_prices_final', to_jsonb(p_final))
    ON CONFLICT (key) DO UPDATE SET value = to_jsonb(p_final);
END;
$$;

REVOKE ALL ON FUNCTION public.park_till_ok(), public.park_catalog(), public.park_upload(TEXT,JSONB,JSONB),
                       public.park_summary(DATE,DATE), public.park_set_price(TEXT,INTEGER),
                       public.park_set_prices_final(BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.park_till_ok(), public.park_catalog(), public.park_upload(TEXT,JSONB,JSONB),
                          public.park_summary(DATE,DATE), public.park_set_price(TEXT,INTEGER),
                          public.park_set_prices_final(BOOLEAN) TO authenticated;

SELECT 'Amusement park till tables installed ✓' AS status;
