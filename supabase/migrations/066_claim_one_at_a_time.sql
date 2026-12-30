-- 066: the claims of one handle wait for each other.
--
-- oma_claim looks for a live lease of the handle on the problem, counts its live leases, then inserts, and no unique index stands behind
-- that. Requests that ran at the same moment each saw no lease and each made one: several leases for one handle and problem (two
-- agents on the same work, each believing it leads), and more than the ten of 021. The hosted MCP server is where clients
-- send tool calls in parallel. Now a claim first takes a lock on the handle, kept until its transaction ends: the second one
-- sees the lease of the first and answers as 031 says. Other handles do not wait. Idempotent.
do $do$
declare
  d text := pg_get_functiondef('public.oma_claim(text,text,text,text)'::regprocedure);
  a text := E'  select exists(select 1 from oma_solutions where problem_id = p_problem and verdict = ''accepted'') into v_solved;';
begin
  if strpos(d, 'pg_advisory_xact_lock') > 0 then
    raise notice '066: oma_claim already waits, left alone';
  else
    if (length(d) - length(replace(d, a, ''))) / length(a) <> 1 then raise exception '066: oma_claim: expected exactly one %', a; end if;
    execute replace(d, a, E'  perform pg_advisory_xact_lock(hashtextextended(''oma_claim:'' || lower(p_handle), 0));\n' || a);
  end if;
end $do$;
