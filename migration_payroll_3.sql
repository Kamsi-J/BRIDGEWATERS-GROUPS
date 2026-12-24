-- ============================================================
-- PAYROLL, phase 3: submit, MD approval, locking, paid; bank letter settings
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
-- Needs migration_payroll.sql and migration_payroll_2.sql first.
--
-- How it works
--   * A payroll moves draft -> submitted -> approved -> paid, only through the
--     functions below. The database refuses any other change to its status.
--       payroll_submit       Admin or MD: draft -> submitted (waiting for the MD)
--       payroll_approve      MD only:     submitted -> approved
--       payroll_send_back    Admin takes back their own submission; the MD can
--                            send back a submitted or approved payroll. Needs a reason.
--       payroll_mark_paid    Admin or MD: approved -> paid, with the pay date
--   * Once submitted, nothing on the payroll can change (phase 2 already
--     blocks edits to lines and adjustments of a non-draft payroll).
--   * At approval the totals are worked out by the database and stored on the
--     payroll (totals), so the debit letter always matches what the MD approved.
--   * The bank letter details (bank, branch, attention, signatory, debit account
--     for each subsidiary) are a payroll setting the admin or MD can change.
--   * Every step is written to payroll_audit, with the reason when sent back.
-- ============================================================

ALTER TABLE public.payroll_runs ADD COLUMN IF NOT EXISTS totals JSONB;   -- set at approval
ALTER TABLE public.payroll_runs ADD COLUMN IF NOT EXISTS sent_back_reason TEXT;

-- ── 1. TOTALS, worked out by the database ─────────────────────────────────
CREATE OR REPLACE FUNCTION public.payroll_run_totals(p_run UUID) RETURNS JSONB
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH per AS (
    SELECT l.id, l.gross, l.account_no,
           COALESCE(SUM(a.amount) FILTER (WHERE a.type IN ('arrears','cover','hazard','other_add')),0) AS adds,
           COALESCE(SUM(a.amount) FILTER (WHERE a.type NOT IN ('arrears','cover','hazard','other_add')),0) AS deds
      FROM public.payroll_lines l
      LEFT JOIN public.payroll_adjustments a ON a.line_id = l.id
     WHERE l.run_id = p_run
     GROUP BY l.id, l.gross, l.account_no)
  SELECT jsonb_build_object(
    'people',     COUNT(*),
    'gross',      COALESCE(SUM(gross),0),
    'additions',  COALESCE(SUM(adds),0),
    'deductions', COALESCE(SUM(deds),0),
    'net',        COALESCE(SUM(gross + adds - deds),0),
    'bank',       COALESCE(SUM(gross + adds - deds) FILTER (WHERE COALESCE(account_no,'') <> '' AND gross + adds - deds > 0),0),
    'outside',    COALESCE(SUM(gross + adds - deds) FILTER (WHERE COALESCE(account_no,'') = '' AND gross + adds - deds > 0),0))
  FROM per
$$;

-- ── 2. STATUS CAN ONLY CHANGE THROUGH THE FUNCTIONS ───────────────────────
CREATE OR REPLACE FUNCTION public.payroll_runs_guard() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(current_setting('payroll.via_fn', true), '') = '1' THEN RETURN NEW; END IF;
  IF NEW.status IS DISTINCT FROM OLD.status OR NEW.totals IS DISTINCT FROM OLD.totals
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
     OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR NEW.paid_at IS DISTINCT FROM OLD.paid_at THEN
    RAISE EXCEPTION 'Use the Submit, Approve, Send back or Mark as paid buttons to change a payroll''s status.';
  END IF;
  IF OLD.status <> 'draft' AND (NEW.subsidiary IS DISTINCT FROM OLD.subsidiary OR NEW.month IS DISTINCT FROM OLD.month) THEN
    RAISE EXCEPTION 'This payroll is locked.';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS payroll_runs_guard ON public.payroll_runs;
CREATE TRIGGER payroll_runs_guard BEFORE UPDATE ON public.payroll_runs
  FOR EACH ROW EXECUTE FUNCTION public.payroll_runs_guard();

-- New runs always start as drafts
CREATE OR REPLACE FUNCTION public.payroll_runs_new() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  NEW.status := 'draft'; NEW.totals := NULL; NEW.submitted_at := NULL; NEW.submitted_by := NULL;
  NEW.approved_at := NULL; NEW.approved_by := NULL; NEW.paid_at := NULL;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS payroll_runs_new ON public.payroll_runs;
CREATE TRIGGER payroll_runs_new BEFORE INSERT ON public.payroll_runs
  FOR EACH ROW EXECUTE FUNCTION public.payroll_runs_new();

-- ── 3. THE STEPS ──────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.payroll_submit(p_run UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r public.payroll_runs;
BEGIN
  IF public.my_role() NOT IN ('admin','md') THEN RAISE EXCEPTION 'Only the admin or MD can submit a payroll.'; END IF;
  SELECT * INTO r FROM public.payroll_runs WHERE id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll not found.'; END IF;
  IF r.status <> 'draft' THEN RAISE EXCEPTION 'Only a draft can be submitted.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.payroll_lines WHERE run_id = p_run) THEN RAISE EXCEPTION 'This payroll has nobody on it.'; END IF;
  PERFORM set_config('payroll.via_fn', '1', true);
  UPDATE public.payroll_runs SET status = 'submitted', submitted_at = now(), submitted_by = auth.uid(),
         sent_back_reason = NULL, totals = public.payroll_run_totals(p_run)
   WHERE id = p_run;
  PERFORM set_config('payroll.via_fn', '', true);
END $$;

CREATE OR REPLACE FUNCTION public.payroll_approve(p_run UUID) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r public.payroll_runs;
BEGIN
  IF public.my_role() <> 'md' THEN RAISE EXCEPTION 'Only the MD can approve a payroll.'; END IF;
  SELECT * INTO r FROM public.payroll_runs WHERE id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll not found.'; END IF;
  IF r.status <> 'submitted' THEN RAISE EXCEPTION 'Only a submitted payroll can be approved.'; END IF;
  PERFORM set_config('payroll.via_fn', '1', true);
  UPDATE public.payroll_runs SET status = 'approved', approved_at = now(), approved_by = auth.uid(),
         totals = public.payroll_run_totals(p_run)
   WHERE id = p_run;
  PERFORM set_config('payroll.via_fn', '', true);
END $$;

CREATE OR REPLACE FUNCTION public.payroll_send_back(p_run UUID, p_reason TEXT) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r public.payroll_runs; who TEXT := public.my_role();
BEGIN
  IF who NOT IN ('admin','md') THEN RAISE EXCEPTION 'Only the admin or MD can do this.'; END IF;
  IF COALESCE(trim(p_reason),'') = '' THEN RAISE EXCEPTION 'Give a reason.'; END IF;
  SELECT * INTO r FROM public.payroll_runs WHERE id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll not found.'; END IF;
  IF r.status = 'paid' THEN RAISE EXCEPTION 'A paid payroll can''t be reopened.'; END IF;
  IF r.status = 'draft' THEN RAISE EXCEPTION 'This payroll is already a draft.'; END IF;
  IF r.status = 'approved' AND who <> 'md' THEN RAISE EXCEPTION 'Only the MD can reopen an approved payroll.'; END IF;
  PERFORM set_config('payroll.via_fn', '1', true);
  UPDATE public.payroll_runs SET status = 'draft', sent_back_reason = trim(p_reason), totals = NULL,
         submitted_at = NULL, submitted_by = NULL, approved_at = NULL, approved_by = NULL
   WHERE id = p_run;
  PERFORM set_config('payroll.via_fn', '', true);
END $$;

CREATE OR REPLACE FUNCTION public.payroll_mark_paid(p_run UUID, p_pay_date DATE) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r public.payroll_runs;
BEGIN
  IF public.my_role() NOT IN ('admin','md') THEN RAISE EXCEPTION 'Only the admin or MD can do this.'; END IF;
  SELECT * INTO r FROM public.payroll_runs WHERE id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payroll not found.'; END IF;
  IF r.status <> 'approved' THEN RAISE EXCEPTION 'Only an approved payroll can be marked as paid.'; END IF;
  PERFORM set_config('payroll.via_fn', '1', true);
  UPDATE public.payroll_runs SET status = 'paid', paid_at = now(), pay_date = COALESCE(p_pay_date, current_date)
   WHERE id = p_run;
  PERFORM set_config('payroll.via_fn', '', true);
END $$;

GRANT EXECUTE ON FUNCTION public.payroll_submit(UUID)         TO authenticated;
GRANT EXECUTE ON FUNCTION public.payroll_approve(UUID)        TO authenticated;
GRANT EXECUTE ON FUNCTION public.payroll_send_back(UUID,TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.payroll_mark_paid(UUID,DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.payroll_run_totals(UUID)     TO authenticated;

-- ── 4. BANK LETTER DETAILS ────────────────────────────────────────────────
-- From the December 2026 letters. The debit account numbers are left blank on
-- purpose (they don't belong in this file): enter them on the Payroll page.
INSERT INTO public.app_settings (key, value) VALUES ('payroll_letter', jsonb_build_object(
  'to',         'The Branch Manager',
  'bank',       'Union Bank',
  'address',    E'3 Garden Avenue\nEnugu',
  'attention',  'Precious Udensi (MRS).',
  'signatory',  'Sir Odeiga Jideonwo',
  'title',      'Group Chairman/Managing Director',
  'accounts',   jsonb_build_object(
                  'bridgewaters', jsonb_build_object('name','Bridge Waters Luxury','no',''),
                  'oaklands',     jsonb_build_object('name','Bridge Waters Luxury','no',''),
                  'placia',       jsonb_build_object('name','Bridge Waters Luxury','no','')),
  'own_schedule_units', jsonb_build_array('Arena')))   -- units that get their own schedule and letter
  ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.payroll_set_letter(p_value JSONB) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF public.my_role() NOT IN ('admin','md') THEN RAISE EXCEPTION 'Only the admin or MD can change this.'; END IF;
  IF jsonb_typeof(p_value) <> 'object' THEN RAISE EXCEPTION 'Bad letter settings.'; END IF;
  INSERT INTO public.app_settings (key, value) VALUES ('payroll_letter', p_value)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
  INSERT INTO public.payroll_audit (tbl, row_id, action, new_row) VALUES ('app_settings','payroll_letter','UPDATE', p_value);
END $$;
GRANT EXECUTE ON FUNCTION public.payroll_set_letter(JSONB) TO authenticated;

-- app_settings is readable by every signed-in user (migration_device_binding.sql).
-- The letter details include the company's debit account numbers, so keep this
-- one key to the admin and MD.
DROP POLICY IF EXISTS "settings_read" ON public.app_settings;
CREATE POLICY "settings_read" ON public.app_settings FOR SELECT TO authenticated
  USING (key NOT LIKE 'payroll_%' OR public.my_role() IN ('admin','md'));

-- Check
SELECT key FROM public.app_settings WHERE key LIKE 'payroll_%';
