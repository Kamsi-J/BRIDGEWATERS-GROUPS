-- ============================================================
-- New requisition file: KITCHEN LOUNGE, for Oakland only
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
-- Needs migration_requisition_files.sql and migration_requisition_location.sql
-- to have been run first.
--
-- Rules after this runs:
--   * A file can now belong to one branch (requisition_files.branch).
--     Blank branch = the file is open to every location, as before.
--   * Kitchen Lounge belongs to the Oakland branch, which is Oakland Hotel
--     (oak_enugu) and Oakland Amusement Park (oak_park).
--   * The database refuses a Kitchen Lounge requisition for any other location,
--     whether it is raised new or edited later, so it can't be bypassed
--     from the browser.
-- ============================================================

-- 1. Files can be tied to a branch ('oakland', 'bw_hotel', 'bw_enugu', 'placia')
ALTER TABLE public.requisition_files ADD COLUMN IF NOT EXISTS branch TEXT;

-- 2. Add the file
INSERT INTO public.requisition_files (name, sort_order, active, branch) VALUES
  ('Kitchen Lounge', 23, true, 'oakland')
ON CONFLICT (name) DO UPDATE SET active = true, branch = 'oakland';

-- 3. Which branch a location belongs to (Oakland's two properties count as one)
CREATE OR REPLACE FUNCTION public.branch_of(p_property TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_property IN ('oak_enugu','oak_park') THEN 'oakland' ELSE p_property END
$$;

-- 4. Refuse a branch-only file for a location outside that branch.
--    The trigger name starts with "zz" so it runs after requisitions_set_location
--    (Postgres runs BEFORE triggers in name order), i.e. on the final location.
CREATE OR REPLACE FUNCTION public.check_req_file_branch()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE f_branch TEXT;
BEGIN
  IF NEW.file IS NULL THEN RETURN NEW; END IF;
  SELECT branch INTO f_branch FROM public.requisition_files WHERE name = NEW.file;
  IF f_branch IS NOT NULL AND public.branch_of(NEW.property_id) IS DISTINCT FROM f_branch THEN
    RAISE EXCEPTION 'The file "%" is only for the % branch', NEW.file, initcap(f_branch)
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS requisitions_zz_check_file_branch ON public.requisitions;
CREATE TRIGGER requisitions_zz_check_file_branch
  BEFORE INSERT OR UPDATE OF file, property_id ON public.requisitions
  FOR EACH ROW EXECUTE FUNCTION public.check_req_file_branch();

-- ── CHECK (read-only) ───────────────────────────────────────
-- Should list all 23 files; Kitchen Lounge shows branch = oakland
SELECT sort_order, name, active, coalesce(branch, '(all locations)') AS branch
  FROM public.requisition_files ORDER BY sort_order;
