-- New requisition file: FUNCTION, open to every location.
-- Lets the Banqueting (F&B) Manager raise requisitions for function/event items
-- as the need comes up, the same way storekeepers raise theirs.
-- Paste into Supabase > SQL Editor > Run. Safe to run more than once.
-- Needs migration_requisition_files.sql to have been run first.

INSERT INTO public.requisition_files (name, sort_order, active) VALUES
  ('Function', 24, true)
ON CONFLICT (name) DO UPDATE SET active = true;

-- ── CHECK (read-only) ───────────────────────────────────────
-- Should list all 24 files; Function shows up with no branch restriction
SELECT sort_order, name, active, branch FROM public.requisition_files ORDER BY sort_order;
