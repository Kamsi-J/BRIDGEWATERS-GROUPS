-- ============================================================
-- OAKLAND PARK TILL: Sales person, Auditor and Accountant roles
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
-- Needs migration_park_till.sql first. If you ever run migration_park_till.sql
-- again, run this file again straight after it.
--
-- What this file does
--   1. The role "park_till" becomes "sales_person" (shown as "Sales person").
--      Existing till accounts are converted. Each sales person will sign in on
--      the till with their own portal email and password.
--   2. New roles "auditor" and "accountant". They can read the park takings
--      (park_summary), nothing else yet.
--   3. Every park sale records who sold it (sold_by, sold_by_name).
--   4. A till laptop is approved once: after Admin approves it for one sales
--      person, any other sales person who signs in on that laptop is approved
--      automatically (park_check_till).
--   5. park_summary: MD, Admin, Auditor and Accountant; adds takings by seller.
-- ============================================================

-- ── 1. ROLES ──────────────────────────────────────────────────────────────
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;
UPDATE public.profiles SET role = 'sales_person' WHERE role = 'park_till';
ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check
  CHECK (role IN ('banqueting_manager','bdm','admin','md','storekeeper','cashier','gm','hr','staff',
                  'sales_person','auditor','accountant'));

-- handle_new_user and admin_create_staff each carry their own list of allowed roles, and which
-- version of them is installed depends on which other migrations have run. So instead of
-- replacing them, swap 'park_till' for the new roles inside whatever version is there.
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
    IF position('''park_till''' IN def) > 0 AND position('''sales_person''' IN def) = 0 THEN
      EXECUTE replace(def, '''park_till''', '''sales_person'',''auditor'',''accountant''');
    END IF;
  END LOOP;
END $$;

-- ── 2. WHO SOLD IT ────────────────────────────────────────────────────────
ALTER TABLE public.park_sales ADD COLUMN IF NOT EXISTS sold_by      UUID;
ALTER TABLE public.park_sales ADD COLUMN IF NOT EXISTS sold_by_name TEXT;
-- Sales uploaded before this file: the till's own account sold them.
UPDATE public.park_sales s
   SET sold_by = s.user_id,
       sold_by_name = COALESCE(NULLIF((SELECT full_name FROM public.profiles WHERE id = s.user_id), ''), 'Till ' || s.till_id)
 WHERE s.sold_by IS NULL;

-- ── 3. TILL FUNCTIONS ─────────────────────────────────────────────────────
-- A sales person may only talk to the database from an APPROVED till, lock or no lock.
CREATE OR REPLACE FUNCTION public.park_till_ok()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.my_role() = 'sales_person' AND EXISTS (
    SELECT 1 FROM public.devices d
     WHERE d.user_id = auth.uid() AND d.status = 'approved'
       AND d.token_hash = public.request_device_hash()
       AND length(public.request_device_token()) >= 32)
$$;

-- The till calls this after a sales person signs in. Same as check_device (registers the
-- laptop for this person as pending if new), but if Admin already approved this laptop for
-- any sales person, this person is approved on it straight away.
CREATE OR REPLACE FUNCTION public.park_check_till(p_label TEXT DEFAULT NULL, p_ua TEXT DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  r JSONB := public.check_device(p_label, p_ua);
  h TEXT  := public.request_device_hash();
BEGIN
  IF public.my_role() = 'sales_person' AND r->>'status' = 'pending' AND EXISTS (
       SELECT 1 FROM public.devices d JOIN public.profiles p ON p.id = d.user_id
        WHERE d.token_hash = h AND d.status = 'approved' AND p.role = 'sales_person') THEN
    UPDATE public.devices SET status = 'approved', approved_at = NOW(), last_seen_at = NOW()
     WHERE user_id = auth.uid() AND token_hash = h;
    r := jsonb_set(r, '{status}', '"approved"');
  END IF;
  RETURN r;
END;
$$;

-- Sales and log entries from a till, as before, plus who sold each sale. The till sends
-- soldBy (the sales person signed in when the sale was made; a sale made offline may be
-- uploaded later by someone else). It is trusted only if it is a sales person's account;
-- otherwise the uploader is recorded. The name always comes from the profile.
CREATE OR REPLACE FUNCTION public.park_upload(p_till TEXT, p_sales JSONB, p_audit JSONB DEFAULT '[]'::jsonb)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  uid UUID := auth.uid();
  s JSONB; l JSONB; t JSONB; a JSONB;
  seller UUID; seller_name TEXT;
  n_sales INT := 0; n_audit INT := 0;
BEGIN
  IF NOT public.park_till_ok() THEN RAISE EXCEPTION 'This till is not approved yet'; END IF;
  IF p_till !~ '^T[0-9]{1,2}$' THEN RAISE EXCEPTION 'Bad till id %', p_till; END IF;

  FOR s IN SELECT * FROM jsonb_array_elements(COALESCE(p_sales, '[]'::jsonb)) LOOP
    seller := NULL;
    IF COALESCE(s->>'soldBy', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT id INTO seller FROM public.profiles WHERE id = (s->>'soldBy')::uuid AND role = 'sales_person';
    END IF;
    seller := COALESCE(seller, uid);
    SELECT COALESCE(NULLIF(full_name, ''), email, 'Till ' || p_till) INTO seller_name
      FROM public.profiles WHERE id = seller;

    INSERT INTO public.park_sales (id, till_id, user_id, total, tender, cash_tendered, print_status, created_at_device,
                                   sold_by, sold_by_name)
    VALUES ((s->>'id')::uuid, p_till, uid, (s->>'total')::int, s->>'tender', (s->>'cashTendered')::int,
            s->>'printStatus', (s->>'createdAtDevice')::timestamptz, seller, seller_name)
    -- Print state can be updated from the same till by whoever is signed in now (a reprint
    -- after a change of shift), not only by the person who first uploaded it.
    ON CONFLICT (id) DO UPDATE SET print_status = EXCLUDED.print_status, updated_at = NOW()
      WHERE park_sales.till_id = p_till;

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

-- ── 4. TAKINGS ────────────────────────────────────────────────────────────
-- MD, Admin, Auditor, Accountant: takings between two dates (Lagos time), by day, ride,
-- payment type, till and seller.
CREATE OR REPLACE FUNCTION public.park_summary(p_from DATE, p_to DATE)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE r JSONB;
BEGIN
  IF COALESCE(public.my_role() NOT IN ('md','admin','auditor','accountant'), true) OR NOT public.device_ok() THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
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
    'bySeller',COALESCE((SELECT jsonb_agg(x ORDER BY (x->>'total')::int DESC) FROM (
                 SELECT jsonb_build_object('seller', COALESCE(sold_by_name, 'Unknown'), 'sales', count(*),
                        'total', sum(total)) x
                   FROM s GROUP BY COALESCE(sold_by_name, 'Unknown')) d), '[]'::jsonb),
    'reprints',(SELECT count(*) FROM public.park_audit a
                 WHERE a.action = 'reprint' AND (a.created_at_device AT TIME ZONE 'Africa/Lagos')::date BETWEEN p_from AND p_to),
    'lastUpload', (SELECT max(received_at) FROM public.park_sales)
  ) INTO r;
  RETURN r;
END;
$$;

REVOKE ALL ON FUNCTION public.park_till_ok(), public.park_check_till(TEXT,TEXT), public.park_upload(TEXT,JSONB,JSONB),
                       public.park_summary(DATE,DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.park_till_ok(), public.park_check_till(TEXT,TEXT), public.park_upload(TEXT,JSONB,JSONB),
                          public.park_summary(DATE,DATE) TO authenticated;

SELECT 'Sales person, Auditor and Accountant roles installed ✓' AS status;
