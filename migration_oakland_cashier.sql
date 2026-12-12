-- ============================================================
-- Oakland counts as one place for cashiers
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
-- Needs migration_cashier_locations.sql to have been run first.
--
-- Rule after this runs:
--   * A cashier who covers Oakland Hotel (oak_enugu) OR Oakland Amusement Park
--     (oak_park) sees, and can pay, requisitions from BOTH.
--   * Every other location works as before (a cashier sees only the ones ticked).
--   * Nothing in cashier_locations changes; the admin's ticks stay as they are.
-- ============================================================

-- Which branch a location belongs to (also created by migration_kitchen_lounge.sql)
CREATE OR REPLACE FUNCTION public.branch_of(p_property TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_property IN ('oak_enugu','oak_park') THEN 'oakland' ELSE p_property END
$$;

-- Does the caller cover this location? Now compares by branch, so either Oakland
-- location covers both. The requisition read/pay rules already call this function,
-- so they pick up the change without being recreated.
CREATE OR REPLACE FUNCTION public.cashier_has_location(p_property TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p_property IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.cashier_locations cl
     WHERE cl.user_id = auth.uid()
       AND public.branch_of(cl.property_id) = public.branch_of(p_property))
$$;

-- ── CHECK (read-only) ───────────────────────────────────────
-- Each cashier, what the admin ticked, and what she can now see
SELECT p.full_name,
       string_agg(DISTINCT cl.property_id, ', ') AS ticked,
       (SELECT string_agg(x, ', ' ORDER BY x) FROM unnest(ARRAY['bw_hotel','bw_enugu','oak_enugu','oak_park','placia']) x
         WHERE EXISTS (SELECT 1 FROM public.cashier_locations c2
                        WHERE c2.user_id = p.id AND public.branch_of(c2.property_id) = public.branch_of(x))) AS now_sees
  FROM public.profiles p
  LEFT JOIN public.cashier_locations cl ON cl.user_id = p.id
 WHERE p.role = 'cashier'
 GROUP BY p.id, p.full_name;
