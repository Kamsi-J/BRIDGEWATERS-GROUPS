-- ════════════════════════════════════════════════════════════════════════════
-- OAKLAND PARK: selling discounted items and bundles on the till
-- Run once in the Supabase SQL Editor, after migration_park_manager.sql.
-- Safe to run again. Older tills keep working: they send nothing new.
--
--   1. Sales lines and tickets remember which discounted item or bundle they came from.
--      A bundle sale is stored as one line per ride, with the bundle price split across
--      its rides by their normal prices, so takings by ride still add up.
--   2. park_upload stores those details.
--   3. park_catalog also sends each ride's on/off switch ("on") next to "active", so the
--      till can apply the show dates on its own clock while it has no internet.
--   4. Sales records and ticket tracing show the bundle a ticket was part of.
-- ════════════════════════════════════════════════════════════════════════════

-- ── 1. COLUMNS ────────────────────────────────────────────────────────────
ALTER TABLE public.park_sale_lines ADD COLUMN IF NOT EXISTS item_id   TEXT;
ALTER TABLE public.park_sale_lines ADD COLUMN IF NOT EXISTS bundle_id TEXT;
ALTER TABLE public.park_tickets    ADD COLUMN IF NOT EXISTS item_id     TEXT;
ALTER TABLE public.park_tickets    ADD COLUMN IF NOT EXISTS bundle_id   TEXT;
ALTER TABLE public.park_tickets    ADD COLUMN IF NOT EXISTS bundle_name TEXT;

-- ── 2. UPLOAD ─────────────────────────────────────────────────────────────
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
    ON CONFLICT (id) DO UPDATE SET print_status = EXCLUDED.print_status, updated_at = NOW()
      WHERE park_sales.till_id = p_till;

    FOR l IN SELECT * FROM jsonb_array_elements(COALESCE(s->'lines', '[]'::jsonb)) LOOP
      INSERT INTO public.park_sale_lines (id, sale_id, ride_id, qty, price_id, unit_price, item_id, bundle_id)
      VALUES ((l->>'id')::uuid, (s->>'id')::uuid, l->>'rideId', (l->>'qty')::int, l->>'priceId', (l->>'unitPriceCharged')::int,
              NULLIF(l->>'itemId', ''), NULLIF(l->>'bundleId', ''))
      ON CONFLICT (id) DO NOTHING;
    END LOOP;

    FOR t IN SELECT * FROM jsonb_array_elements(COALESCE(s->'tickets', '[]'::jsonb)) LOOP
      INSERT INTO public.park_tickets (id, sale_id, seq, ride_id, ride_name, price, ticket_no, print_status, attempts, last_error,
                                       item_id, bundle_id, bundle_name)
      VALUES ((t->>'id')::uuid, (s->>'id')::uuid, (t->>'seq')::int, t->>'rideId', t->>'rideName', (t->>'price')::int,
              t->>'serialNo', t->>'printStatus', (t->>'attempts')::int, t->>'lastError',
              NULLIF(t->>'itemId', ''), NULLIF(t->>'bundleId', ''), NULLIF(t->>'bundleName', ''))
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

-- ── 3. CATALOG: send each ride's switch as well ───────────────────────────
DO $$
DECLARE def TEXT := pg_get_functiondef('public.park_catalog()'::regprocedure);
BEGIN
  IF position('''on''' IN def) = 0 THEN
    EXECUTE replace(def, '''active'', public.park_shown_now(active, show_from, show_until),',
                         '''active'', public.park_shown_now(active, show_from, show_until), ''on'', active,');
  END IF;
END $$;

-- ── 4. SALES RECORDS AND TRACING: which bundle ────────────────────────────
DO $$
DECLARE def TEXT;
BEGIN
  def := pg_get_functiondef('public.park_sales_list(date,date,text)'::regprocedure);
  IF position('bundle_name' IN def) = 0 THEN
    EXECUTE replace(def, '''printStatus'', t.print_status) ORDER BY t.seq)',
                         '''printStatus'', t.print_status, ''bundle'', t.bundle_name) ORDER BY t.seq)');
  END IF;
  def := pg_get_functiondef('public.park_ticket_lookup(text)'::regprocedure);
  IF position('bundle_name' IN def) = 0 THEN
    EXECUTE replace(replace(def,
      '''ticket'', jsonb_build_object(''ride'', t.ride_name,', '''ticket'', jsonb_build_object(''ride'', t.ride_name, ''bundle'', t.bundle_name,'),
      '''ride'', x.ride_name,', '''ride'', x.ride_name, ''bundle'', x.bundle_name,');
  END IF;
END $$;

SELECT 'Bundle and discounted sales installed ✓' AS status;
