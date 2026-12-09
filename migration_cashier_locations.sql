-- ============================================================
-- Cashiers can work at more than one location, and only see those
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
--
-- Rules after this runs:
--   * A cashier is assigned to one or more locations (table cashier_locations).
--   * A cashier only sees, and can only pay, requisitions for those locations.
--     A cashier with no location sees nothing until the admin assigns one.
--   * Admin manages the assignments (Staff page > Locations).
--   * Admin and MD still see every location.
-- ============================================================

-- 1. Which locations each cashier covers
CREATE TABLE IF NOT EXISTS public.cashier_locations (
  user_id     UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  property_id TEXT NOT NULL CHECK (property_id IN ('bw_hotel','bw_enugu','oak_enugu','oak_park','placia')),
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (user_id, property_id)
);

ALTER TABLE public.cashier_locations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "cashier_loc_read"  ON public.cashier_locations;
DROP POLICY IF EXISTS "cashier_loc_admin" ON public.cashier_locations;
-- A cashier reads her own rows; admin and MD read all
CREATE POLICY "cashier_loc_read" ON public.cashier_locations FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.my_role() IN ('admin','md'));
-- Only the admin assigns locations
CREATE POLICY "cashier_loc_admin" ON public.cashier_locations FOR ALL TO authenticated
  USING (public.my_role() = 'admin') WITH CHECK (public.my_role() = 'admin');

-- 2. Back-fill: every existing cashier keeps the single location on her profile
INSERT INTO public.cashier_locations (user_id, property_id)
SELECT id, property_id FROM public.profiles
 WHERE role = 'cashier' AND property_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- 3. Does the caller cover this location?
CREATE OR REPLACE FUNCTION public.cashier_has_location(p_property TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p_property IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.cashier_locations cl
     WHERE cl.user_id = auth.uid() AND cl.property_id = p_property)
$$;

-- 4. Requisition rules: cashier limited to her locations
DROP POLICY IF EXISTS "req_select" ON public.requisitions;
CREATE POLICY "req_select" ON public.requisitions FOR SELECT TO authenticated
  USING ( public.my_role() IN ('admin','md')
       OR raised_by = auth.uid()
       OR (public.my_role() = 'cashier' AND public.cashier_has_location(property_id)) );

DROP POLICY IF EXISTS "req_update_cashier" ON public.requisitions;
CREATE POLICY "req_update_cashier" ON public.requisitions FOR UPDATE TO authenticated
  USING (public.my_role() = 'cashier' AND status = 'approved' AND public.cashier_has_location(property_id))
  WITH CHECK (public.my_role() = 'cashier' AND status = 'paid' AND public.cashier_has_location(property_id));

-- ── CHECKS (read-only) ───────────────────────────────────────
-- Each cashier and her locations. Anyone with an empty list sees nothing.
SELECT p.full_name, p.email, coalesce(string_agg(cl.property_id, ', ' ORDER BY cl.property_id), '(none)') AS locations
  FROM public.profiles p
  LEFT JOIN public.cashier_locations cl ON cl.user_id = p.id
 WHERE p.role = 'cashier'
 GROUP BY p.full_name, p.email;

-- To give the Bridge Waters cashier Placia as well, either use Staff > Locations in
-- the app, or run (replace the email):
--   INSERT INTO public.cashier_locations (user_id, property_id)
--   SELECT id, 'placia' FROM public.profiles WHERE email = 'cashier@example.com'
--   ON CONFLICT DO NOTHING;
