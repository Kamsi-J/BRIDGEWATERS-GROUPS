-- Read-only check: why can't the Oakland cashier see the Amusement Park storekeeper's requisition?
-- Paste into Supabase > SQL Editor > Run. Changes nothing.

-- 1. Oakland storekeepers and cashiers, with the location(s) each one has
SELECT p.full_name, p.role,
       coalesce(p.property_id, '(none)') AS profile_location,
       coalesce(string_agg(cl.property_id, ', ' ORDER BY cl.property_id), '(none)') AS cashier_covers
  FROM public.profiles p
  LEFT JOIN public.cashier_locations cl ON cl.user_id = p.id
 WHERE p.role IN ('storekeeper','cashier')
   AND (p.property_id IN ('oak_enugu','oak_park') OR cl.property_id IN ('oak_enugu','oak_park') OR p.property_id IS NULL)
 GROUP BY p.full_name, p.role, p.property_id
 ORDER BY p.role, p.full_name;

-- 2. Latest requisitions raised by storekeepers at Oakland (or with no location),
--    with their location and status. The cashier only sees status = approved / paid.
SELECT r.created_at::date AS raised_on, r.raised_by_name, r.file, r.total_amount,
       coalesce(r.property_id, '(none)') AS location, r.status
  FROM public.requisitions r
  LEFT JOIN public.profiles p ON p.id = r.raised_by
 WHERE r.raised_by_role = 'storekeeper'
   AND (r.property_id IN ('oak_enugu','oak_park') OR r.property_id IS NULL OR p.property_id IN ('oak_enugu','oak_park'))
 ORDER BY r.created_at DESC
 LIMIT 20;
