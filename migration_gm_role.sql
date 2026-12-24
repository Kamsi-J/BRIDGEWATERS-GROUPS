-- ============================================================
-- GENERAL MANAGER role ("gm")
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
-- Needs migration_event_branches.sql, migration_requisition_files.sql,
-- migration_cashier_locations.sql and migration_requisition_location.sql first.
--
-- What a General Manager can do:
--   * See and book events for their whole branch. Oakland Hotel and Oakland
--     Amusement Park count as ONE branch, so an Oakland GM books halls in both.
--   * Raise requisitions for any location in their branch (for Oakland: the
--     hotel or the park; they pick one in the form). These go to Admin for
--     review, the same as a banqueting manager's.
--   * See their own requisitions only. No revenue, no staff page, no approvals.
--
-- Set the GM's profile location to one of the branch's locations
-- (e.g. Oakland Hotel, Enugu). The phone-approval lock applies to them as usual.
-- ============================================================

-- ── 1. ROLE ──────────────────────────────────────────────────
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check
  CHECK (role IN ('banqueting_manager','bdm','admin','md','storekeeper','cashier','park_till','gm'));

-- ── 2. EVENTS: GM sees and books their branch ─────────────────
CREATE OR REPLACE FUNCTION public.can_see_event(p_property TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles pr
     WHERE pr.id = auth.uid()
       AND ( pr.role IN ('admin','md')
          OR ( pr.role IN ('banqueting_manager','bdm','gm')
               AND pr.property_id IS NOT NULL
               AND public.branch_group(pr.property_id) = public.branch_group(p_property) ) )
  )
$$;

CREATE OR REPLACE FUNCTION public.can_book_event(p_property TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles pr
     WHERE pr.id = auth.uid()
       AND pr.role IN ('banqueting_manager','bdm','gm')
       AND pr.property_id IS NOT NULL
       AND public.branch_group(pr.property_id) = public.branch_group(p_property)
  )
$$;

-- ── 3. REQUISITIONS: GM may raise them ────────────────────────
DROP POLICY IF EXISTS "req_insert" ON public.requisitions;
CREATE POLICY "req_insert" ON public.requisitions FOR INSERT TO authenticated
  WITH CHECK (public.my_role() IN ('banqueting_manager','storekeeper','admin','gm') AND raised_by = auth.uid());
-- (req_select already lets everyone read what they raised themselves)

-- ── 4. REQUISITION LOCATION ───────────────────────────────────
-- Admin: keeps the location picked in the form (else her profile location).
-- GM: keeps the picked location only if it is in their own branch; anything
--     else falls back to their profile location.
-- Everyone else: always their profile location.
CREATE OR REPLACE FUNCTION public.set_req_location()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE prof_prop TEXT; prof_role TEXT;
BEGIN
  SELECT property_id, role INTO prof_prop, prof_role FROM public.profiles WHERE id = NEW.raised_by;
  IF prof_role = 'admin' THEN
    IF NEW.property_id IS NULL THEN NEW.property_id := prof_prop; END IF;
  ELSIF prof_role = 'gm' THEN
    IF NEW.property_id IS NULL OR prof_prop IS NULL
       OR public.branch_group(NEW.property_id) IS DISTINCT FROM public.branch_group(prof_prop) THEN
      NEW.property_id := prof_prop;
    END IF;
  ELSIF prof_prop IS NOT NULL THEN
    NEW.property_id := prof_prop;
  ELSIF NEW.property_id IS NULL THEN
    NEW.property_id := prof_prop;
  END IF;
  RETURN NEW;
END $$;

-- ── CHECK (read-only) ───────────────────────────────────────
SELECT full_name, email, role, property_id FROM public.profiles WHERE role = 'gm';
