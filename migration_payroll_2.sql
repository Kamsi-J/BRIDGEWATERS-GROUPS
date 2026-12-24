-- ============================================================
-- PAYROLL, phase 2: the monthly run, adjustments, loans
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
-- Needs migration_payroll.sql first.
--
-- How it works
--   * payroll_runs: one per subsidiary per month. Starts as a draft; the admin
--     fills it in. (Submitting, MD approval and locking come in phase 3; the
--     status column is already here.)
--   * payroll_lines: one per person on that run, with a COPY of their name,
--     job, unit and bank details as they were when the run was made, so later
--     changes to HR's list never change a payroll that has been paid.
--     gross = what this subsidiary pays them that month (salary + allowance).
--   * payroll_adjustments: every addition and deduction, itemised, with a
--     reason. The payroll sheet's columns are totals of these.
--   * staff_loans: loans and salary advances. Each run takes the next
--     instalment automatically until the loan is paid off.
--   * Once a run is no longer a draft, its lines and adjustments can't be
--     changed (enforced by the database).
--   * Admin and MD only. Every change is written to payroll_audit.
-- ============================================================

-- ── 1. RUNS ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.payroll_runs (
  id           UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  subsidiary   TEXT NOT NULL CHECK (subsidiary IN ('bridgewaters','oaklands','placia')),
  month        DATE NOT NULL,                       -- first day of the month being paid
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','paid')),
  pay_date     DATE,
  notes        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by   UUID REFERENCES auth.users(id) DEFAULT auth.uid(),
  submitted_at TIMESTAMPTZ, submitted_by UUID REFERENCES auth.users(id),
  approved_at  TIMESTAMPTZ, approved_by  UUID REFERENCES auth.users(id),
  paid_at      TIMESTAMPTZ,
  UNIQUE (subsidiary, month)
);

-- ── 2. LINES (one per person per run) ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.payroll_lines (
  id            UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  run_id        UUID NOT NULL REFERENCES public.payroll_runs(id) ON DELETE CASCADE,
  staff_id      UUID NOT NULL REFERENCES public.payroll_staff(id),
  full_name     TEXT NOT NULL,
  job_title     TEXT,
  unit          TEXT,
  bank_name     TEXT,
  account_no    TEXT,
  account_name  TEXT,
  gross         NUMERIC(12,2) NOT NULL DEFAULT 0,
  pay_note      TEXT,                               -- e.g. "Rate: Cook" or "Own amount"
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, staff_id)
);
CREATE INDEX IF NOT EXISTS payroll_lines_run_idx ON public.payroll_lines (run_id);

-- ── 3. LOANS AND SALARY ADVANCES ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.staff_loans (
  id           UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  staff_id     UUID NOT NULL REFERENCES public.payroll_staff(id) ON DELETE CASCADE,
  subsidiary   TEXT NOT NULL CHECK (subsidiary IN ('bridgewaters','oaklands','placia')),  -- whose payroll it comes off
  kind         TEXT NOT NULL DEFAULT 'loan' CHECK (kind IN ('loan','advance')),
  principal    NUMERIC(12,2) NOT NULL CHECK (principal > 0),
  instalment   NUMERIC(12,2) NOT NULL CHECK (instalment > 0),
  start_month  DATE NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by   UUID REFERENCES auth.users(id) DEFAULT auth.uid()
);
CREATE INDEX IF NOT EXISTS staff_loans_staff_idx ON public.staff_loans (staff_id);

-- ── 4. ADJUSTMENTS ────────────────────────────────────────────────────────
-- Additions: arrears, cover (cover allowance), hazard, other_add
-- Deductions: shortage (sales shortage), surcharge (late & surcharges), loan,
--             unworked (unworked days), wedding, other_ded
CREATE TABLE IF NOT EXISTS public.payroll_adjustments (
  id          UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  run_id      UUID NOT NULL REFERENCES public.payroll_runs(id) ON DELETE CASCADE,
  line_id     UUID NOT NULL REFERENCES public.payroll_lines(id) ON DELETE CASCADE,
  type        TEXT NOT NULL CHECK (type IN ('arrears','cover','hazard','other_add','shortage','surcharge','loan','unworked','wedding','other_ded')),
  amount      NUMERIC(12,2) NOT NULL CHECK (amount >= 0),   -- always positive; the type says add or deduct
  days        NUMERIC(5,1),                                  -- for day-based types
  loan_id     UUID REFERENCES public.staff_loans(id) ON DELETE SET NULL,
  reference   TEXT,                                          -- e.g. surcharge approval number
  note        TEXT,
  auto        BOOLEAN NOT NULL DEFAULT FALSE,                -- suggested by the app (arrears, unworked days, loan)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  UUID REFERENCES auth.users(id) DEFAULT auth.uid()
);
CREATE INDEX IF NOT EXISTS payroll_adj_run_idx ON public.payroll_adjustments (run_id);

-- Wedding contribution per staff member (was 200, 400, 500; now 1,000)
INSERT INTO public.app_settings (key, value) VALUES ('payroll_wedding_amount', '1000'::jsonb)
  ON CONFLICT (key) DO NOTHING;

-- ── 5. A RUN THAT ISN'T A DRAFT CAN'T BE CHANGED ──────────────────────────
CREATE OR REPLACE FUNCTION public.payroll_run_is_draft(p_run UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.payroll_runs WHERE id = p_run AND status = 'draft')
$$;

CREATE OR REPLACE FUNCTION public.payroll_draft_only() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE r UUID;
BEGIN
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD.run_id ELSE NEW.run_id END;
  -- Deleting a whole run cascades; allow that (the run row itself is checked below)
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.payroll_runs WHERE id = r) THEN RETURN OLD; END IF;
  IF NOT public.payroll_run_is_draft(r) THEN
    RAISE EXCEPTION 'This payroll is no longer a draft, so it can''t be changed. Reopen it first.';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

DROP TRIGGER IF EXISTS payroll_lines_draft ON public.payroll_lines;
DROP TRIGGER IF EXISTS payroll_adj_draft   ON public.payroll_adjustments;
CREATE TRIGGER payroll_lines_draft BEFORE INSERT OR UPDATE OR DELETE ON public.payroll_lines
  FOR EACH ROW EXECUTE FUNCTION public.payroll_draft_only();
CREATE TRIGGER payroll_adj_draft BEFORE INSERT OR UPDATE OR DELETE ON public.payroll_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.payroll_draft_only();

-- Only a draft run can be deleted
CREATE OR REPLACE FUNCTION public.payroll_run_delete_guard() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'Only a draft payroll can be deleted.'; END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS payroll_runs_delete_guard ON public.payroll_runs;
CREATE TRIGGER payroll_runs_delete_guard BEFORE DELETE ON public.payroll_runs
  FOR EACH ROW EXECUTE FUNCTION public.payroll_run_delete_guard();

-- ── 6. AUDIT ──────────────────────────────────────────────────────────────
DROP TRIGGER IF EXISTS payroll_runs_audit ON public.payroll_runs;
DROP TRIGGER IF EXISTS payroll_lines_audit ON public.payroll_lines;
DROP TRIGGER IF EXISTS payroll_adj_audit ON public.payroll_adjustments;
DROP TRIGGER IF EXISTS staff_loans_audit ON public.staff_loans;
CREATE TRIGGER payroll_runs_audit  AFTER INSERT OR UPDATE OR DELETE ON public.payroll_runs        FOR EACH ROW EXECUTE FUNCTION public.payroll_audit_trg();
CREATE TRIGGER payroll_lines_audit AFTER INSERT OR UPDATE OR DELETE ON public.payroll_lines       FOR EACH ROW EXECUTE FUNCTION public.payroll_audit_trg();
CREATE TRIGGER payroll_adj_audit   AFTER INSERT OR UPDATE OR DELETE ON public.payroll_adjustments FOR EACH ROW EXECUTE FUNCTION public.payroll_audit_trg();
CREATE TRIGGER staff_loans_audit   AFTER INSERT OR UPDATE OR DELETE ON public.staff_loans         FOR EACH ROW EXECUTE FUNCTION public.payroll_audit_trg();

-- ── 7. WHO CAN SEE WHAT: Admin and MD only ────────────────────────────────
ALTER TABLE public.payroll_runs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_lines       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_loans         ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['payroll_runs','payroll_lines','payroll_adjustments','staff_loans'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS "payroll_rw" ON public.%I', t);
    EXECUTE format('CREATE POLICY "payroll_rw" ON public.%I FOR ALL TO authenticated USING (public.my_role() IN (''admin'',''md'')) WITH CHECK (public.my_role() IN (''admin'',''md''))', t);
    EXECUTE format('DROP POLICY IF EXISTS "device_gate" ON public.%I', t);
    EXECUTE format('CREATE POLICY "device_gate" ON public.%I AS RESTRICTIVE FOR ALL TO authenticated USING (public.device_ok()) WITH CHECK (public.device_ok())', t);
  END LOOP;
END $$;

-- The wedding amount is a payroll setting: Admin and MD may change it.
-- (app_settings already has its own policies from migration_device_binding.sql;
--  the page changes it through this function so those don't need widening.)
CREATE OR REPLACE FUNCTION public.payroll_set_wedding_amount(p_amount NUMERIC) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF public.my_role() NOT IN ('admin','md') THEN RAISE EXCEPTION 'Only the admin or MD can change this.'; END IF;
  IF p_amount IS NULL OR p_amount < 0 THEN RAISE EXCEPTION 'Give an amount of zero or more.'; END IF;
  INSERT INTO public.app_settings (key, value) VALUES ('payroll_wedding_amount', to_jsonb(p_amount))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
END $$;
GRANT EXECUTE ON FUNCTION public.payroll_set_wedding_amount(NUMERIC) TO authenticated;

-- Check: should list the four new tables
SELECT table_name FROM information_schema.tables
 WHERE table_schema = 'public' AND table_name IN ('payroll_runs','payroll_lines','payroll_adjustments','staff_loans');
