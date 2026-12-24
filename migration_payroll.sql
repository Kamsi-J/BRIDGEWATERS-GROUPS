-- ============================================================
-- PAYROLL, phase 1: staff list, salary rates, each person's pay
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
-- Needs migration_md_workflow.sql and migration_device_binding.sql first.
--
-- How it works
--   * payroll_staff is the list of current staff. HR owns it: today the admin
--     uploads HR's list on the Payroll page; later the HR platform writes it
--     directly. Payroll only reads it (plus the admin can correct it by hand
--     until the HR platform exists).
--   * pay_rates is the salary for each job title, either for one subsidiary or
--     for all of them. A change is a NEW row with the month it starts, so an
--     old month can always be worked out at the rates it was paid at.
--   * staff_pay_lines is for people who are NOT paid the plain rate for their
--     job: group staff paid from several subsidiaries, one-off amounts, etc.
--     If a person has pay lines for a month, those lines ARE their pay that
--     month; otherwise they get the rate for their job in their subsidiary.
--   * Pay figures and pay settings: Admin and MD only. A future 'hr' role can
--     read and write payroll_staff but never pay_rates or staff_pay_lines.
--   * Every change to these tables is written to payroll_audit.
--   * Bridge Waters Abuja is not on this payroll. Subsidiaries are
--     bridgewaters (Enugu), oaklands (hotel, park, Arena) and placia.
-- ============================================================

-- ── 1. STAFF (HR's list) ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.payroll_staff (
  id            UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  staff_no      TEXT UNIQUE,                       -- HR's own number, if any
  full_name     TEXT NOT NULL,
  subsidiary    TEXT NOT NULL CHECK (subsidiary IN ('bridgewaters','oaklands','placia')),
  unit          TEXT,                              -- e.g. Hotel, Park, Arena (Arena gets its own bank schedule)
  job_title     TEXT,                              -- matched against pay_rates.job_title
  start_date    DATE,
  exit_date     DATE,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','left')),
  bank_name     TEXT DEFAULT 'Union Bank',
  account_no    TEXT,
  account_name  TEXT,
  notes         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by    UUID REFERENCES auth.users(id) DEFAULT auth.uid()
);
CREATE INDEX IF NOT EXISTS payroll_staff_sub_idx ON public.payroll_staff (subsidiary, status);

-- ── 2. SALARY RATES (the admin's adjustable setting) ──────────────────────
CREATE TABLE IF NOT EXISTS public.pay_rates (
  id             UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  job_title      TEXT NOT NULL,
  subsidiary     TEXT CHECK (subsidiary IN ('bridgewaters','oaklands','placia')),  -- NULL = all subsidiaries
  amount         NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  effective_from DATE NOT NULL,                    -- first day of the month it applies from
  note           TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     UUID REFERENCES auth.users(id) DEFAULT auth.uid()
);
-- One rate per title + subsidiary + start month (COALESCE so "all" counts as a value)
CREATE UNIQUE INDEX IF NOT EXISTS pay_rates_one_idx
  ON public.pay_rates (lower(job_title), COALESCE(subsidiary,'*'), effective_from);

-- ── 3. EACH PERSON'S OWN PAY (only where it differs from the rate) ────────
CREATE TABLE IF NOT EXISTS public.staff_pay_lines (
  id             UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  staff_id       UUID NOT NULL REFERENCES public.payroll_staff(id) ON DELETE CASCADE,
  subsidiary     TEXT NOT NULL CHECK (subsidiary IN ('bridgewaters','oaklands','placia')),  -- who pays this line
  kind           TEXT NOT NULL DEFAULT 'salary' CHECK (kind IN ('salary','allowance')),
  amount         NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  effective_from DATE NOT NULL,
  effective_to   DATE,                             -- last month it applies to; NULL = until changed
  note           TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     UUID REFERENCES auth.users(id) DEFAULT auth.uid()
);
CREATE INDEX IF NOT EXISTS staff_pay_lines_staff_idx ON public.staff_pay_lines (staff_id);

-- ── 4. AUDIT ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.payroll_audit (
  id         BIGSERIAL PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id    UUID DEFAULT auth.uid(),
  tbl        TEXT NOT NULL,
  row_id     TEXT,
  action     TEXT NOT NULL,
  old_row    JSONB,
  new_row    JSONB
);

CREATE OR REPLACE FUNCTION public.payroll_audit_trg() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.payroll_audit (tbl, row_id, action, old_row, new_row)
  VALUES (TG_TABLE_NAME,
          COALESCE((CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END)->>'id', ''),
          TG_OP,
          CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public.payroll_touch() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); NEW.updated_by := auth.uid(); RETURN NEW; END $$;

DROP TRIGGER IF EXISTS payroll_staff_touch ON public.payroll_staff;
CREATE TRIGGER payroll_staff_touch BEFORE UPDATE ON public.payroll_staff
  FOR EACH ROW EXECUTE FUNCTION public.payroll_touch();

DROP TRIGGER IF EXISTS payroll_staff_audit ON public.payroll_staff;
DROP TRIGGER IF EXISTS pay_rates_audit     ON public.pay_rates;
DROP TRIGGER IF EXISTS staff_pay_lines_audit ON public.staff_pay_lines;
CREATE TRIGGER payroll_staff_audit   AFTER INSERT OR UPDATE OR DELETE ON public.payroll_staff   FOR EACH ROW EXECUTE FUNCTION public.payroll_audit_trg();
CREATE TRIGGER pay_rates_audit       AFTER INSERT OR UPDATE OR DELETE ON public.pay_rates       FOR EACH ROW EXECUTE FUNCTION public.payroll_audit_trg();
CREATE TRIGGER staff_pay_lines_audit AFTER INSERT OR UPDATE OR DELETE ON public.staff_pay_lines FOR EACH ROW EXECUTE FUNCTION public.payroll_audit_trg();

-- ── 5. WHO CAN SEE WHAT ───────────────────────────────────────────────────
ALTER TABLE public.payroll_staff   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pay_rates       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_pay_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_audit   ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "payroll_staff_rw"   ON public.payroll_staff;
DROP POLICY IF EXISTS "pay_rates_rw"       ON public.pay_rates;
DROP POLICY IF EXISTS "staff_pay_lines_rw" ON public.staff_pay_lines;
DROP POLICY IF EXISTS "payroll_audit_read" ON public.payroll_audit;
-- HR's list: Admin, MD, and the future HR role
CREATE POLICY "payroll_staff_rw" ON public.payroll_staff FOR ALL TO authenticated
  USING (public.my_role() IN ('admin','md','hr')) WITH CHECK (public.my_role() IN ('admin','md','hr'));
-- Pay: Admin and MD only
CREATE POLICY "pay_rates_rw" ON public.pay_rates FOR ALL TO authenticated
  USING (public.my_role() IN ('admin','md')) WITH CHECK (public.my_role() IN ('admin','md'));
CREATE POLICY "staff_pay_lines_rw" ON public.staff_pay_lines FOR ALL TO authenticated
  USING (public.my_role() IN ('admin','md')) WITH CHECK (public.my_role() IN ('admin','md'));
CREATE POLICY "payroll_audit_read" ON public.payroll_audit FOR SELECT TO authenticated
  USING (public.my_role() IN ('admin','md'));

-- Approved-phone lock applies here as everywhere else (Admin and MD are exempt in device_ok())
DROP POLICY IF EXISTS "device_gate" ON public.payroll_staff;
DROP POLICY IF EXISTS "device_gate" ON public.pay_rates;
DROP POLICY IF EXISTS "device_gate" ON public.staff_pay_lines;
CREATE POLICY "device_gate" ON public.payroll_staff   AS RESTRICTIVE FOR ALL TO authenticated USING (public.device_ok()) WITH CHECK (public.device_ok());
CREATE POLICY "device_gate" ON public.pay_rates       AS RESTRICTIVE FOR ALL TO authenticated USING (public.device_ok()) WITH CHECK (public.device_ok());
CREATE POLICY "device_gate" ON public.staff_pay_lines AS RESTRICTIVE FOR ALL TO authenticated USING (public.device_ok()) WITH CHECK (public.device_ok());

-- ── 6. STARTING RATES (from the admin meeting, 24 Dec 2026) ───────────────
-- They apply from the December 2026 payroll. The admin can change any of them
-- on the Payroll page. Notes mark rates that were carried over from November
-- because the meeting list did not give one: confirm them with the admin.
-- Group accountant, group HR and admin have no rate: they are set per person.
INSERT INTO public.pay_rates (job_title, subsidiary, amount, effective_from, note) VALUES
  -- Kitchen
  ('Cook',                 'bridgewaters', 65000,  '2026-12-01', NULL),
  ('Cook',                 'oaklands',     70000,  '2026-12-01', 'Carried over from November; not in the meeting list'),
  ('Kitchen supervisor',   'bridgewaters', 80000,  '2026-12-01', NULL),
  ('Chef',                 'bridgewaters', 90000,  '2026-12-01', NULL),
  ('Chef',                 'oaklands',     200000, '2026-12-01', NULL),
  ('Assistant cook',       NULL,           60000,  '2026-12-01', 'Carried over from November; not in the meeting list'),
  ('Kitchen assistant',    NULL,           55000,  '2026-12-01', NULL),
  ('Kitchen assistant / waitress', NULL,   55000,  '2026-12-01', 'Carried over from November; not in the meeting list'),
  ('Baker',                NULL,           60000,  '2026-12-01', NULL),
  -- Cleaning and laundry
  ('Hall cleaner',         'bridgewaters', 60000,  '2026-12-01', NULL),
  ('Cleaner',              NULL,           65000,  '2026-12-01', 'All cleaners other than the Bridge Waters hall cleaner and park cleaners'),
  ('Park cleaner',         NULL,           55000,  '2026-12-01', NULL),
  ('Laundry',              NULL,           60000,  '2026-12-01', NULL),
  ('Housekeeper',          NULL,           60000,  '2026-12-01', NULL),
  ('Housekeeping manager', NULL,           130000, '2026-12-01', NULL),
  -- Front of house
  ('Steward',              NULL,           65000,  '2026-12-01', NULL),
  ('Waitress',             NULL,           60000,  '2026-12-01', NULL),
  ('Porter',               NULL,           65000,  '2026-12-01', NULL),
  ('Order taker',          NULL,           60000,  '2026-12-01', NULL),
  ('F&B',                  NULL,           65000,  '2026-12-01', 'F&B boys (bar and drinks)'),
  ('Lobby boy',            NULL,           60000,  '2026-12-01', NULL),
  ('Receptionist',         'bridgewaters', 70000,  '2026-12-01', NULL),
  ('Receptionist',         'oaklands',     70000,  '2026-12-01', NULL),
  ('Receptionist',         'placia',       65000,  '2026-12-01', NULL),
  ('Cashier',              'bridgewaters', 75000,  '2026-12-01', NULL),
  ('Cashier',              'oaklands',     75000,  '2026-12-01', NULL),
  ('Ticketing cashier',    NULL,           60000,  '2026-12-01', 'Park ticket sales'),
  -- Stores, purchasing and audit
  ('Purchaser',            'bridgewaters', 60000,  '2026-12-01', NULL),
  ('Purchaser',            'oaklands',     60000,  '2026-12-01', NULL),
  ('Purchaser',            'placia',       65000,  '2026-12-01', NULL),
  ('Store keeper',         NULL,           65000,  '2026-12-01', NULL),
  ('Audit clerk',          NULL,           70000,  '2026-12-01', NULL),
  -- Maintenance, security and transport
  ('Maintenance',          NULL,           130000, '2026-12-01', NULL),
  ('Security',             NULL,           60000,  '2026-12-01', NULL),
  ('Driver',               'oaklands',     50000,  '2026-12-01', NULL),
  ('Driver',               'bridgewaters', 35000,  '2026-12-01', NULL),
  ('Pool attendant',       'oaklands',     60000,  '2026-12-01', NULL),
  ('Pool maintenance',     'oaklands',     40000,  '2026-12-01', 'One person paid 40k by Oaklands and 20k by Bridge Waters'),
  ('Pool maintenance',     'bridgewaters', 20000,  '2026-12-01', 'One person paid 40k by Oaklands and 20k by Bridge Waters'),
  -- Park
  ('Park supervisor',      NULL,           80000,  '2026-12-01', 'Plus cover allowance: salary / days in month x days covered'),
  ('Ride maintenance',     NULL,           100000, '2026-12-01', NULL),
  ('Ride operator',        NULL,           60000,  '2026-12-01', NULL),
  -- Managers
  ('Auditor',              'bridgewaters', 130000, '2026-12-01', NULL),
  ('Auditor',              'oaklands',     160000, '2026-12-01', NULL),
  ('BDM',                  'bridgewaters', 130000, '2026-12-01', NULL),
  ('BDM',                  'oaklands',     150000, '2026-12-01', NULL),
  ('F&B manager',          NULL,           130000, '2026-12-01', NULL),
  ('Accountant',           'bridgewaters', 150000, '2026-12-01', NULL),
  ('Accountant',           'oaklands',     149678, '2026-12-01', NULL),
  ('General manager',      'bridgewaters', 150000, '2026-12-01', NULL),
  ('General manager',      'oaklands',     215048, '2026-12-01', NULL),
  ('Night duty manager',   NULL,           130000, '2026-12-01', NULL),
  ('Social media',         NULL,           130000, '2026-12-01', NULL)
ON CONFLICT DO NOTHING;

-- Check: should list the rates
SELECT job_title, COALESCE(subsidiary,'all') AS subsidiary, amount, effective_from
  FROM public.pay_rates ORDER BY job_title, subsidiary;
