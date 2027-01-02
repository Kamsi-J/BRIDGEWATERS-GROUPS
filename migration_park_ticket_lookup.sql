-- ════════════════════════════════════════════════════════════════════════════
-- Park ticket lookup, notes and queries
-- Run once in the Supabase SQL Editor, after migration_till_roles.sql. Safe to run again.
--
-- MD, Admin, Auditor and Accountant can:
--   • look up any ticket by its printed Ticket No: the ticket, its sale, who sold it,
--     and everything the till logged about it (reprints, not printed, uncertain);
--   • list the tickets that had issues in a period;
--   • write a note or raise a query on a ticket number, and mark a query resolved.
-- Notes and queries are never edited or deleted, so the record stays true.
-- Auditor and Accountant may also read the rides and prices (they cannot change them).
-- ════════════════════════════════════════════════════════════════════════════

-- ── 1. RIDES AND PRICES: readable by Auditor and Accountant ────────────────
DROP POLICY IF EXISTS "park_rides_read"  ON public.park_rides;
DROP POLICY IF EXISTS "park_prices_read" ON public.park_prices;
CREATE POLICY "park_rides_read"  ON public.park_rides  FOR SELECT TO authenticated
  USING (public.my_role() IN ('admin','md','auditor','accountant'));
CREATE POLICY "park_prices_read" ON public.park_prices FOR SELECT TO authenticated
  USING (public.my_role() IN ('admin','md','auditor','accountant'));

-- ── 2. NOTES AND QUERIES ──────────────────────────────────────────────────
-- Keyed by the printed ticket number, so a note can be written about a number
-- that was never sold (a fake ticket, say).
CREATE TABLE IF NOT EXISTS public.park_ticket_notes (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_no        TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('note','query')),
  body             TEXT NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 2000),
  created_by       UUID NOT NULL,
  created_by_name  TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_by      UUID,
  resolved_by_name TEXT,
  resolved_at      TIMESTAMPTZ,
  resolution       TEXT
);
CREATE INDEX IF NOT EXISTS park_ticket_notes_no_idx ON public.park_ticket_notes (ticket_no);
-- No policies: only the functions below read or write it.
ALTER TABLE public.park_ticket_notes ENABLE ROW LEVEL SECURITY;

-- ── 3. WHO MAY USE THIS ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.park_reader_ok()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT COALESCE(public.my_role() IN ('md','admin','auditor','accountant'), false) AND public.device_ok() $$;

CREATE OR REPLACE FUNCTION public.park_note_json(n public.park_ticket_notes)
RETURNS JSONB LANGUAGE sql IMMUTABLE
AS $$ SELECT jsonb_build_object('id', n.id, 'ticketNo', n.ticket_no, 'kind', n.kind, 'body', n.body,
  'by', n.created_by_name, 'at', n.created_at, 'resolvedBy', n.resolved_by_name, 'resolvedAt', n.resolved_at,
  'resolution', n.resolution) $$;

-- ── 4. ONE TICKET ─────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.park_ticket_lookup(p_ticket_no TEXT)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_no TEXT := btrim(COALESCE(p_ticket_no, ''));
  t  public.park_tickets;
  s  public.park_sales;
  notes JSONB;
BEGIN
  IF NOT public.park_reader_ok() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF v_no = '' THEN RAISE EXCEPTION 'Type a ticket number'; END IF;

  SELECT COALESCE(jsonb_agg(public.park_note_json(n) ORDER BY n.created_at), '[]'::jsonb) INTO notes
    FROM public.park_ticket_notes n WHERE n.ticket_no = v_no;

  SELECT * INTO t FROM public.park_tickets WHERE ticket_no = v_no;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false, 'ticketNo', v_no, 'notes', notes);
  END IF;
  SELECT * INTO s FROM public.park_sales WHERE id = t.sale_id;

  RETURN jsonb_build_object(
    'found', true,
    'ticketNo', v_no,
    'ticket', jsonb_build_object('ride', t.ride_name, 'price', t.price, 'seq', t.seq,
               'printStatus', t.print_status, 'attempts', t.attempts, 'lastError', t.last_error),
    'sale', jsonb_build_object('id', s.id, 'till', s.till_id, 'soldAt', s.created_at_device,
               'receivedAt', s.received_at, 'soldBy', COALESCE(s.sold_by_name, 'Unknown'),
               'tender', s.tender, 'total', s.total, 'cashTendered', s.cash_tendered, 'printStatus', s.print_status),
    'saleTickets', (SELECT COALESCE(jsonb_agg(jsonb_build_object('ticketNo', x.ticket_no, 'ride', x.ride_name,
                      'price', x.price, 'printStatus', x.print_status) ORDER BY x.seq), '[]'::jsonb)
                      FROM public.park_tickets x WHERE x.sale_id = t.sale_id),
    -- What the till logged about this ticket. "ticket_problem" is logged on the sale and
    -- lists the ticket numbers that did not come out; only count it if this one is listed.
    'events', (SELECT COALESCE(jsonb_agg(jsonb_build_object('action', a.action, 'at', a.created_at_device,
                 'till', a.till_id) ORDER BY a.created_at_device), '[]'::jsonb)
                 FROM public.park_audit a
                WHERE (a.entity = 'ticket' AND a.entity_id = t.id::text)
                   OR (a.entity = 'sale' AND a.entity_id = t.sale_id::text AND a.action = 'ticket_problem'
                       AND COALESCE(a.payload->'missing', '[]'::jsonb) ? v_no)),
    'notes', notes);
END;
$$;

-- ── 5. TICKETS WITH ISSUES IN A PERIOD, AND ALL OPEN QUERIES ──────────────
CREATE OR REPLACE FUNCTION public.park_ticket_issues(p_from DATE, p_to DATE)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE r JSONB;
BEGIN
  IF NOT public.park_reader_ok() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  WITH t AS (
    SELECT t.*, s.till_id, s.created_at_device AS sold_at, COALESCE(s.sold_by_name, 'Unknown') AS sold_by
      FROM public.park_tickets t JOIN public.park_sales s ON s.id = t.sale_id
     WHERE (s.created_at_device AT TIME ZONE 'Africa/Lagos')::date BETWEEN p_from AND p_to),
  i AS (
    SELECT t.ticket_no, t.ride_name, t.sold_at, t.till_id, t.sold_by,
      array_remove(ARRAY[
        CASE WHEN t.print_status = 'failed' THEN 'not_printed' END,
        CASE WHEN t.print_status = 'uncertain' THEN 'uncertain' END,
        CASE WHEN EXISTS (SELECT 1 FROM public.park_audit a WHERE a.entity = 'ticket' AND a.entity_id = t.id::text
                           AND a.action IN ('reprint','uncertain_reprint')) THEN 'reprinted' END,
        CASE WHEN EXISTS (SELECT 1 FROM public.park_audit a WHERE a.entity = 'ticket' AND a.entity_id = t.id::text
                           AND a.action = 'ticket_uncertain') AND t.print_status <> 'uncertain' THEN 'was_uncertain' END,
        CASE WHEN EXISTS (SELECT 1 FROM public.park_audit a WHERE a.entity = 'sale' AND a.entity_id = t.sale_id::text
                           AND a.action = 'ticket_problem' AND COALESCE(a.payload->'missing', '[]'::jsonb) ? t.ticket_no)
             THEN 'reported_missing' END,
        CASE WHEN EXISTS (SELECT 1 FROM public.park_ticket_notes n WHERE n.ticket_no = t.ticket_no
                           AND n.kind = 'query' AND n.resolved_at IS NULL) THEN 'open_query' END,
        CASE WHEN EXISTS (SELECT 1 FROM public.park_ticket_notes n WHERE n.ticket_no = t.ticket_no) THEN 'has_notes' END
      ], NULL) AS issues
      FROM t)
  SELECT jsonb_build_object(
    'tickets', COALESCE((SELECT jsonb_agg(jsonb_build_object('ticketNo', ticket_no, 'ride', ride_name, 'soldAt', sold_at,
                 'till', till_id, 'soldBy', sold_by, 'issues', to_jsonb(issues)) ORDER BY sold_at DESC)
                 FROM (SELECT * FROM i WHERE cardinality(issues) > 0 ORDER BY sold_at DESC LIMIT 300) x), '[]'::jsonb),
    'openQueries', COALESCE((SELECT jsonb_agg(public.park_note_json(n) ORDER BY n.created_at)
                 FROM public.park_ticket_notes n WHERE n.kind = 'query' AND n.resolved_at IS NULL), '[]'::jsonb)
  ) INTO r;
  RETURN r;
END;
$$;

-- ── 6. WRITE A NOTE OR QUERY; RESOLVE A QUERY ─────────────────────────────
CREATE OR REPLACE FUNCTION public.park_ticket_add_note(p_ticket_no TEXT, p_kind TEXT, p_body TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE n public.park_ticket_notes;
BEGIN
  IF NOT public.park_reader_ok() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF btrim(COALESCE(p_ticket_no, '')) = '' THEN RAISE EXCEPTION 'Type a ticket number'; END IF;
  IF p_kind NOT IN ('note','query') THEN RAISE EXCEPTION 'Choose note or query'; END IF;
  IF length(btrim(COALESCE(p_body, ''))) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'Write the note (up to 2000 characters)';
  END IF;
  INSERT INTO public.park_ticket_notes (ticket_no, kind, body, created_by, created_by_name)
  VALUES (btrim(p_ticket_no), p_kind, btrim(p_body), auth.uid(),
          COALESCE(NULLIF((SELECT full_name FROM public.profiles WHERE id = auth.uid()), ''), 'Unknown'))
  RETURNING * INTO n;
  RETURN public.park_note_json(n);
END;
$$;

CREATE OR REPLACE FUNCTION public.park_ticket_resolve(p_note UUID, p_resolution TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE n public.park_ticket_notes;
BEGIN
  IF NOT public.park_reader_ok() THEN RAISE EXCEPTION 'Not allowed'; END IF;
  IF length(btrim(COALESCE(p_resolution, ''))) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'Say how the query was resolved';
  END IF;
  UPDATE public.park_ticket_notes
     SET resolved_by = auth.uid(), resolved_at = NOW(), resolution = btrim(p_resolution),
         resolved_by_name = COALESCE(NULLIF((SELECT full_name FROM public.profiles WHERE id = auth.uid()), ''), 'Unknown')
   WHERE id = p_note AND kind = 'query' AND resolved_at IS NULL
  RETURNING * INTO n;
  IF NOT FOUND THEN RAISE EXCEPTION 'That query is already resolved or does not exist'; END IF;
  RETURN public.park_note_json(n);
END;
$$;

REVOKE ALL ON FUNCTION public.park_reader_ok(), public.park_note_json(public.park_ticket_notes),
  public.park_ticket_lookup(TEXT), public.park_ticket_issues(DATE,DATE),
  public.park_ticket_add_note(TEXT,TEXT,TEXT), public.park_ticket_resolve(UUID,TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.park_ticket_lookup(TEXT), public.park_ticket_issues(DATE,DATE),
  public.park_ticket_add_note(TEXT,TEXT,TEXT), public.park_ticket_resolve(UUID,TEXT) TO authenticated;

SELECT 'Park ticket lookup, notes and queries installed ✓' AS status;
