-- ════════════════════════════════════════════════════════════════════════════
-- OAKLAND PARK: Park manager
-- Run once in the Supabase SQL Editor, after migration_park_ticket_lookup.sql.
-- Safe to run again.
--
-- What this file does
--   1. New role "park_manager" (shown as "Park manager"). Admin creates these accounts.
--   2. Only the Park manager changes the park: ride prices, new rides, "prices are final",
--      discounted items, bundles, and what sales people see. Admin and MD only view.
--   3. Discounted items: a ride sold under another name at its own price
--      (e.g. "Bumper Car (Kids)"), next to the normal ride.
--   4. Bundles: several rides for one price. The till prints one ticket per ride.
--   5. Every ride, item and bundle can be hidden from sales people, or shown only
--      between two dates and times.
--   6. park_sales_list: every sale in a period, with what was sold, for the sales
--      records tab. The Park manager can also trace tickets and write notes.
--
-- The till shows discounted items and bundles once it is updated to a version that
-- knows about them. Until then it keeps selling rides; a hidden ride, or one outside
-- its dates, is hidden on a till the next time that till has internet.
-- ════════════════════════════════════════════════════════════════════════════

-- ── 1. ROLE ───────────────────────────────────────────────────────────────
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check
  CHECK (role IN ('banqueting_manager','bdm','admin','md','storekeeper','cashier','gm','hr','staff',
                  'sales_person','auditor','accountant','park_manager'));

-- Add park_manager to the role lists inside handle_new_user and admin_create_staff,
-- whichever version of them is installed (same approach as migration_till_roles.sql).
DO $$
DECLARE
  f   RECORD;
  def TEXT;
BEGIN
  FOR f IN
    SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname IN ('handle_new_user', 'admin_create_staff')
  LOOP
    def := pg_get_functiondef(f.oid);
    IF position('''accountant''' IN def) > 0 AND position('''park_manager''' IN def) = 0 THEN
      EXECUTE replace(def, '''accountant''', '''accountant'',''park_manager''');
    END IF;
  END LOOP;
END $$;

-- Who may view the park (takings, prices, items, bundles, sales records, ticket tracing).
CREATE OR REPLACE FUNCTION public.park_viewer_role()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT COALESCE(public.my_role() IN ('md','admin','auditor','accountant','park_manager'), false) $$;

-- Who may change the park: the Park manager, on an approved device.
CREATE OR REPLACE FUNCTION public.park_manager_ok()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT COALESCE(public.my_role() = 'park_manager', false) AND public.device_ok() $$;

-- Ticket tracing, notes and queries: the Park manager too.
CREATE OR REPLACE FUNCTION public.park_reader_ok()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT public.park_viewer_role() AND public.device_ok() $$;

-- ── 2. RIDES AND PRICES: Park manager only ───────────────────────────────
ALTER TABLE public.park_rides ADD COLUMN IF NOT EXISTS show_from  TIMESTAMPTZ;
ALTER TABLE public.park_rides ADD COLUMN IF NOT EXISTS show_until TIMESTAMPTZ;

DROP POLICY IF EXISTS "park_rides_read"   ON public.park_rides;
DROP POLICY IF EXISTS "park_rides_write"  ON public.park_rides;
DROP POLICY IF EXISTS "park_prices_read"  ON public.park_prices;
DROP POLICY IF EXISTS "park_prices_write" ON public.park_prices;
CREATE POLICY "park_rides_read"   ON public.park_rides  FOR SELECT TO authenticated USING (public.park_viewer_role());
CREATE POLICY "park_rides_write"  ON public.park_rides  FOR ALL    TO authenticated
  USING (public.my_role() = 'park_manager') WITH CHECK (public.my_role() = 'park_manager');
CREATE POLICY "park_prices_read"  ON public.park_prices FOR SELECT TO authenticated USING (public.park_viewer_role());
CREATE POLICY "park_prices_write" ON public.park_prices FOR INSERT TO authenticated
  WITH CHECK (public.my_role() = 'park_manager');

CREATE OR REPLACE FUNCTION public.park_set_price(p_ride TEXT, p_price INTEGER)
RETURNS VOID LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.park_manager_ok() THEN RAISE EXCEPTION 'Only the Park manager can change prices'; END IF;
  IF p_price IS NULL OR p_price <= 0 THEN RAISE EXCEPTION 'Price must be more than zero'; END IF;
  INSERT INTO public.park_prices (ride_id, price) VALUES (p_ride, p_price);
END;
$$;

CREATE OR REPLACE FUNCTION public.park_set_prices_final(p_final BOOLEAN)
RETURNS VOID LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.park_manager_ok() THEN RAISE EXCEPTION 'Only the Park manager can change prices'; END IF;
  INSERT INTO public.app_settings (key, value) VALUES ('park_prices_final', to_jsonb(p_final))
    ON CONFLICT (key) DO UPDATE SET value = to_jsonb(p_final);
END;
$$;

-- ── 3. DISCOUNTED ITEMS AND BUNDLES ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.park_items (
  id          TEXT PRIMARY KEY,
  ride_id     TEXT NOT NULL REFERENCES public.park_rides(id),
  name        TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  price       INTEGER NOT NULL CHECK (price > 0),
  active      BOOLEAN NOT NULL DEFAULT true,
  show_from   TIMESTAMPTZ,
  show_until  TIMESTAMPTZ,
  sort        INTEGER NOT NULL DEFAULT 0,
  created_by  UUID DEFAULT auth.uid(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (show_until IS NULL OR show_from IS NULL OR show_until > show_from)
);
CREATE TABLE IF NOT EXISTS public.park_bundles (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  price       INTEGER NOT NULL CHECK (price > 0),
  active      BOOLEAN NOT NULL DEFAULT true,
  show_from   TIMESTAMPTZ,
  show_until  TIMESTAMPTZ,
  sort        INTEGER NOT NULL DEFAULT 0,
  created_by  UUID DEFAULT auth.uid(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (show_until IS NULL OR show_from IS NULL OR show_until > show_from)
);
CREATE TABLE IF NOT EXISTS public.park_bundle_rides (
  bundle_id   TEXT NOT NULL REFERENCES public.park_bundles(id) ON DELETE CASCADE,
  ride_id     TEXT NOT NULL REFERENCES public.park_rides(id),
  qty         INTEGER NOT NULL DEFAULT 1 CHECK (qty BETWEEN 1 AND 20),
  PRIMARY KEY (bundle_id, ride_id)
);

ALTER TABLE public.park_items        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.park_bundles      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.park_bundle_rides ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "park_items_read"    ON public.park_items;
DROP POLICY IF EXISTS "park_items_write"   ON public.park_items;
DROP POLICY IF EXISTS "park_bundles_read"  ON public.park_bundles;
DROP POLICY IF EXISTS "park_bundles_write" ON public.park_bundles;
DROP POLICY IF EXISTS "park_brides_read"   ON public.park_bundle_rides;
CREATE POLICY "park_items_read"    ON public.park_items        FOR SELECT TO authenticated USING (public.park_viewer_role());
CREATE POLICY "park_items_write"   ON public.park_items        FOR ALL    TO authenticated
  USING (public.my_role() = 'park_manager') WITH CHECK (public.my_role() = 'park_manager');
CREATE POLICY "park_bundles_read"  ON public.park_bundles      FOR SELECT TO authenticated USING (public.park_viewer_role());
-- Bundles change only through park_save_bundle (the bundle and its rides together), except show/hide.
CREATE POLICY "park_bundles_write" ON public.park_bundles      FOR UPDATE TO authenticated
  USING (public.my_role() = 'park_manager') WITH CHECK (public.my_role() = 'park_manager');
CREATE POLICY "park_brides_read"   ON public.park_bundle_rides FOR SELECT TO authenticated USING (public.park_viewer_role());

DROP POLICY IF EXISTS "device_gate" ON public.park_items;
CREATE POLICY "device_gate" ON public.park_items   AS RESTRICTIVE FOR ALL TO authenticated USING (public.device_ok()) WITH CHECK (public.device_ok());
DROP POLICY IF EXISTS "device_gate" ON public.park_bundles;
CREATE POLICY "device_gate" ON public.park_bundles AS RESTRICTIVE FOR ALL TO authenticated USING (public.device_ok()) WITH CHECK (public.device_ok());

-- Create or change a bundle with its rides. p: {id?, name, price, rides:[{rideId, qty}], active?, showFrom?, showUntil?}
CREATE OR REPLACE FUNCTION public.park_save_bundle(p JSONB)
RETURNS TEXT LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_id   TEXT := NULLIF(btrim(COALESCE(p->>'id', '')), '');
  v_name TEXT := btrim(COALESCE(p->>'name', ''));
  v_price INTEGER := (p->>'price')::int;
  v_from TIMESTAMPTZ := NULLIF(p->>'showFrom', '')::timestamptz;
  v_until TIMESTAMPTZ := NULLIF(p->>'showUntil', '')::timestamptz;
  r JSONB;
BEGIN
  IF NOT public.park_manager_ok() THEN RAISE EXCEPTION 'Only the Park manager can change bundles'; END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Give the bundle a name'; END IF;
  IF v_price IS NULL OR v_price <= 0 THEN RAISE EXCEPTION 'Price must be more than zero'; END IF;
  IF jsonb_array_length(COALESCE(p->'rides', '[]'::jsonb)) < 2 THEN RAISE EXCEPTION 'A bundle needs at least two rides'; END IF;
  IF v_until IS NOT NULL AND v_from IS NOT NULL AND v_until <= v_from THEN RAISE EXCEPTION 'The end must be after the start'; END IF;
  IF v_id IS NULL THEN
    v_id := trim(both '-' from regexp_replace(lower(v_name), '[^a-z0-9]+', '-', 'g'));
    IF v_id = '' OR EXISTS (SELECT 1 FROM public.park_bundles WHERE id = v_id) THEN
      v_id := v_id || '-' || substr(md5(random()::text), 1, 5);
    END IF;
    INSERT INTO public.park_bundles (id, name, price, active, show_from, show_until, sort)
    VALUES (v_id, v_name, v_price, COALESCE((p->>'active')::boolean, true), v_from, v_until,
            COALESCE((SELECT max(sort) FROM public.park_bundles), 0) + 1);
  ELSE
    UPDATE public.park_bundles SET name = v_name, price = v_price, show_from = v_from, show_until = v_until,
           active = COALESCE((p->>'active')::boolean, active)
     WHERE id = v_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'That bundle does not exist'; END IF;
    DELETE FROM public.park_bundle_rides WHERE bundle_id = v_id;
  END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(p->'rides') LOOP
    IF NOT EXISTS (SELECT 1 FROM public.park_rides WHERE id = r->>'rideId') THEN
      RAISE EXCEPTION 'Unknown ride %', r->>'rideId';
    END IF;
    INSERT INTO public.park_bundle_rides (bundle_id, ride_id, qty)
    VALUES (v_id, r->>'rideId', COALESCE((r->>'qty')::int, 1))
    ON CONFLICT (bundle_id, ride_id) DO UPDATE SET qty = park_bundle_rides.qty + EXCLUDED.qty;
  END LOOP;
  RETURN v_id;
END;
$$;

-- ── 4. WHAT THE TILLS GET ─────────────────────────────────────────────────
-- A ride counts as shown only if it is switched on and inside its dates right now.
-- Items and bundles are sent with their dates, for tills that know about them.
CREATE OR REPLACE FUNCTION public.park_shown_now(p_active BOOLEAN, p_from TIMESTAMPTZ, p_until TIMESTAMPTZ)
RETURNS BOOLEAN LANGUAGE sql STABLE
AS $$ SELECT p_active AND (p_from IS NULL OR p_from <= NOW()) AND (p_until IS NULL OR p_until > NOW()) $$;

CREATE OR REPLACE FUNCTION public.park_catalog()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.park_till_ok() THEN RAISE EXCEPTION 'This till is not approved yet'; END IF;
  RETURN jsonb_build_object(
    'rides', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'name',name,
                 'active', public.park_shown_now(active, show_from, show_until),
                 'showFrom', show_from, 'showUntil', show_until, 'sort',sort) ORDER BY sort)
                 FROM public.park_rides), '[]'::jsonb),
    'prices', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'rideId',p.ride_id,'price',p.price,'effectiveFrom',p.effective_from))
                 FROM public.park_prices p), '[]'::jsonb),
    'items', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'rideId',ride_id,'name',name,'price',price,
                 'active',active,'showFrom',show_from,'showUntil',show_until,'sort',sort) ORDER BY sort)
                 FROM public.park_items), '[]'::jsonb),
    'bundles', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',b.id,'name',b.name,'price',b.price,
                 'active',b.active,'showFrom',b.show_from,'showUntil',b.show_until,'sort',b.sort,
                 'rides',(SELECT COALESCE(jsonb_agg(jsonb_build_object('rideId',br.ride_id,'qty',br.qty) ORDER BY r.sort), '[]'::jsonb)
                            FROM public.park_bundle_rides br JOIN public.park_rides r ON r.id = br.ride_id
                           WHERE br.bundle_id = b.id)) ORDER BY b.sort)
                 FROM public.park_bundles b), '[]'::jsonb),
    'pricesFinal', COALESCE((SELECT (value)::text = 'true' FROM public.app_settings WHERE key = 'park_prices_final'), false));
END;
$$;

-- ── 5. TAKINGS AND SALES RECORDS ──────────────────────────────────────────
-- park_summary (from migration_till_roles.sql) now also allows the Park manager.
DO $$
DECLARE def TEXT := pg_get_functiondef('public.park_summary(date,date)'::regprocedure);
BEGIN
  IF position('''park_manager''' IN def) = 0 THEN
    EXECUTE replace(def, '''md'',''admin'',''auditor'',''accountant''', '''md'',''admin'',''auditor'',''accountant'',''park_manager''');
  END IF;
END $$;

-- Every sale in a period (Lagos dates), newest first, with what was sold. p_search matches a
-- ticket number, the seller's name or the till (e.g. "T1"). At most 500 sales.
CREATE OR REPLACE FUNCTION public.park_sales_list(p_from DATE, p_to DATE, p_search TEXT DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  q TEXT := NULLIF(btrim(COALESCE(p_search, '')), '');
  r JSONB;
BEGIN
  IF NOT public.park_reader_ok() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  WITH s AS (
    SELECT s.* FROM public.park_sales s
     WHERE (s.created_at_device AT TIME ZONE 'Africa/Lagos')::date BETWEEN p_from AND p_to
       AND (q IS NULL
            OR s.sold_by_name ILIKE '%' || q || '%'
            OR s.till_id ILIKE q
            OR EXISTS (SELECT 1 FROM public.park_tickets t WHERE t.sale_id = s.id AND t.ticket_no = q))
     ORDER BY s.created_at_device DESC
     LIMIT 501)
  SELECT jsonb_build_object(
    'more', (SELECT count(*) FROM s) > 500,
    'sales', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', s.id, 'soldAt', s.created_at_device, 'till', s.till_id, 'soldBy', COALESCE(s.sold_by_name, 'Unknown'),
        'tender', s.tender, 'total', s.total, 'cashTendered', s.cash_tendered, 'printStatus', s.print_status,
        'tickets', (SELECT COALESCE(jsonb_agg(jsonb_build_object('ticketNo', t.ticket_no, 'ride', t.ride_name,
                      'price', t.price, 'printStatus', t.print_status) ORDER BY t.seq), '[]'::jsonb)
                      FROM public.park_tickets t WHERE t.sale_id = s.id))
        ORDER BY s.created_at_device DESC)
      FROM (SELECT * FROM s ORDER BY created_at_device DESC LIMIT 500) s), '[]'::jsonb)
  ) INTO r;
  RETURN r;
END;
$$;

REVOKE ALL ON FUNCTION public.park_viewer_role(), public.park_manager_ok(), public.park_save_bundle(JSONB),
  public.park_sales_list(DATE,DATE,TEXT), public.park_shown_now(BOOLEAN,TIMESTAMPTZ,TIMESTAMPTZ) FROM PUBLIC, anon;
-- park_viewer_role is used inside table policies, so signed-in users must be able to run it.
GRANT EXECUTE ON FUNCTION public.park_viewer_role(), public.park_save_bundle(JSONB),
  public.park_sales_list(DATE,DATE,TEXT) TO authenticated;

SELECT 'Park manager installed ✓' AS status;
