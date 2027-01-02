-- ════════════════════════════════════════════════════════════════════════════
-- OAKLAND PARK: the Park manager's web till
-- Run once in the Supabase SQL Editor, after migration_park_bundle_sales.sql.
-- Safe to run again. The desktop tills keep working as before.
--
--   1. The Park manager can sign in on the web till, get the catalog and upload sales, on a
--      computer Admin approved on the Approved phones page (it shows as "Oakland web till").
--   2. The web till is always till 9 (tickets from 900001). The Park manager's sales must come
--      from till 9, and sales people can't use till 9, so ticket numbers never clash.
-- ════════════════════════════════════════════════════════════════════════════

-- ── 1. WHO MAY USE A TILL ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.park_till_ok()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT public.my_role() IN ('sales_person', 'park_manager') AND EXISTS (
    SELECT 1 FROM public.devices d
     WHERE d.user_id = auth.uid() AND d.status = 'approved'
       AND d.token_hash = public.request_device_hash()
       AND length(public.request_device_token()) >= 32)
$$;

-- ── 2. TILL 9 BELONGS TO THE WEB TILL ───────────────────────────────────
CREATE OR REPLACE FUNCTION public.park_sales_till_check()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  r TEXT := public.my_role();
BEGIN
  IF r = 'park_manager' AND NEW.till_id <> 'T9' THEN
    RAISE EXCEPTION 'The Park manager sells on the web till (till 9) only';
  END IF;
  IF r = 'sales_person' AND NEW.till_id = 'T9' THEN
    RAISE EXCEPTION 'Till 9 is the web till. Give this till another number (1 to 8).';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS park_sales_till_check ON public.park_sales;
CREATE TRIGGER park_sales_till_check BEFORE INSERT ON public.park_sales
  FOR EACH ROW EXECUTE FUNCTION public.park_sales_till_check();
