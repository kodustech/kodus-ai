#!/usr/bin/env bash
# Where did a Run stop? Reads only the Runtime database (and, with --logs, the runtime containers' error lines) on the
# dev stack VM and prints the Run step by step, ending with the first milestone it did not reach.
#
#   ssh <vm> 'bash -s' -- <run-id-or-prefix> [--logs] < scripts/runtime/run-trace.sh
#   ssh <vm> 'bash -s' -- <suite-id-or-prefix> --suite < scripts/runtime/run-trace.sh
#   ssh <vm> 'bash -s' -- latest < scripts/runtime/run-trace.sh
#
# Read-only. The steps it checks are the ones in docs/runtime/run-path.md; "A Run failed: where to look" there says
# what to do with what it prints.
set -euo pipefail

RUN="${1:-latest}"
LOGS="${2:-}"
[[ "$RUN" == latest || "$RUN" =~ ^[0-9a-f-]{4,36}$ ]] || { echo "run id: hex prefix (4+ chars) or 'latest'" >&2; exit 2; }

q() { docker exec -i db_postgres sh -c 'psql -U "$POSTGRES_USER" -d kodus_runtime -AtqF " | " -P null=-' ; }
section() { printf '\n== %s\n' "$1"; }

# A standalone CI suite need not have a Proof Run. Keep its id space separate, including for "latest".
if [[ "$LOGS" == --suite ]]; then
  if [[ "$RUN" == latest ]]; then
    SID=$(echo "select suite_run_id from runtime.runtime_suite_runs order by requested_at desc limit 1" | q)
  else
    SID=$(echo "select suite_run_id from runtime.runtime_suite_runs where suite_run_id like '${RUN}%' limit 2" | q)
  fi
  [[ -n "$SID" ]] || { echo "no suite matches '$RUN'" >&2; exit 1; }
  [[ "$SID" =~ ^[0-9a-f-]+$ ]] || { echo "ambiguous or invalid suite id for '$RUN'" >&2; exit 2; }
  section "Suite | mode | state | selection | selected / total | seconds elapsed | first pass machine ms | rerun machine ms"
  q <<SQL
\set ON_ERROR_STOP on
select left(suite_run_id,8), mode, state, coalesce(selection->>'by',selection->>'mode'),
       concat(coalesce(selection->>'selected',selection->>'total'), ' / ', selection->>'total'),
       round(extract(epoch from coalesce(finished_at, now()) - requested_at)), first_pass_ms, rerun_ms
from runtime.runtime_suite_runs where suite_run_id='$SID';
\echo Claims by side, state and reason | count | ready | longest admission to ready or release (s)
select side, state, reason, count(*), count(ready_at),
       round(max(extract(epoch from coalesce(ready_at,released_at,now())-admitted_at)))
from runtime.runtime_claims where run_id='$SID' group by side,state,reason order by 1,2,3;
\echo Shards | started | finished without starting | seconds to first start | seconds to last finish
select count(*), count(s.started_at), count(*) filter(where s.started_at is null and s.finished_at is not null),
       round(extract(epoch from min(s.started_at)-min(r.requested_at))),
       case when count(*)=count(s.finished_at) then round(extract(epoch from max(s.finished_at)-min(r.requested_at))) end
from runtime.runtime_suite_shards s join runtime.runtime_suite_runs r using(suite_run_id) where s.suite_run_id='$SID';
\echo Queue by state | specs | retried | first lease | last finish
select state,count(*),count(*) filter(where attempts>1),min(claimed_at),max(finished_at)
from runtime.runtime_suite_queue where suite_run_id='$SID' group by state order by 1;
\echo Results by phase and status | specs | test records | slowest spec (ms)
select phase,status,count(*),sum(jsonb_array_length(tests::jsonb)),max(duration_ms)
from runtime.runtime_suite_results where suite_run_id='$SID' group by phase,status order by 1,2;
\echo Hosts linked to claims | still allocated | lifetime minutes rounded per host | estimated lifetime USD at configured rates
with hosts as (
  select distinct h.host_id,h.terminated_at,h.usd_per_hour,
         ceil(extract(epoch from coalesce(h.terminated_at,now())-h.created_at)/60) as minutes
  from runtime.runtime_claims c join runtime.runtime_cells ce using(cell_id)
  join runtime.runtime_hosts h using(host_id) where c.run_id='$SID'
)
select count(*),count(*) filter(where terminated_at is null),sum(minutes),
       case when count(usd_per_hour)=count(*) then round(sum(minutes*usd_per_hour/60)::numeric,4) end from hosts;
SQL
  exit 0
fi

if [[ "$RUN" == latest ]]; then
  RID=$(echo "select run_id from runtime.runtime_runs order by requested_at desc limit 1;" | q)
else
  RID=$(echo "select run_id from runtime.runtime_runs where run_id like '${RUN}%' order by requested_at desc limit 2;" | q)
  [[ $(wc -l <<<"$RID") -le 1 ]] || { echo "prefix '$RUN' matches more than one Run; give more characters" >&2; exit 2; }
fi
[[ -n "$RID" ]] || { echo "no Run matches '$RUN'" >&2; exit 1; }
ORG=$(echo "select organization_id from runtime.runtime_runs where run_id='$RID';" | q)
HEAD=$(echo "select head_sha from runtime.runtime_runs where run_id='$RID';" | q)
ENV=$(echo "select environment_id from runtime.runtime_runs where run_id='$RID';" | q)

section "Run"
q <<SQL
select 'run '||run_id, 'pr #'||pr_number, 'state='||state, 'verdict='||coalesce(verdict_state,'-'), 'phase='||coalesce(phase,'-'),
       'requested '||to_char(requested_at,'MM-DD HH24:MI:SS'), 'took '||coalesce(to_char(finished_at-requested_at,'HH24:MI:SS'),'(running)'),
       'head '||left(head_sha,8), 'base '||left(base_sha,8), 'trigger='||coalesce(trigger,'-')
from runtime.runtime_runs where run_id='$RID';
SQL

section "Phases (run events)"
q <<SQL
select to_char((event->>'at')::timestamptz,'HH24:MI:SS'), event->>'type', coalesce(event->'data'->>'phase', event->'data'->>'state', event->'data'->>'verdict', left((event->'data')::text,120))
from runtime.runtime_run_events where run_id='$RID' and event->>'type' not in ('step.started','step.finished') order by seq;
SQL

section "Template the Run booted from (environment's latest rows)"
q <<SQL
select state, left(coalesce(main_sha,'-'),8), cell_base, to_char(created_at,'MM-DD HH24:MI'), coalesce(to_char(ready_at,'MM-DD HH24:MI'),'-'), coalesce(left(failure,80),'')
from runtime.runtime_env_templates where org_id='$ORG' and environment_id='$ENV' order by created_at desc limit 3;
SQL

section "Capacity: demand and hosts bound to this Run"
q <<SQL
select 'demand', bound_key, size_mb||'MB', to_char(since,'HH24:MI:SS'), coalesce(host_id,'-'), coalesce(to_char(failed_at,'HH24:MI:SS')||' '||failure,'')
from runtime.runtime_pool_demand where run_id='$RID' or bound_key like 'run:$ORG/$RID%';
select 'host', host_id, state, bound_key, to_char(created_at,'HH24:MI:SS'), coalesce(to_char(ready_at,'HH24:MI:SS'),'-'), coalesce(to_char(terminated_at,'HH24:MI:SS'),'-'), coalesce(left(last_error,80),'')
from runtime.runtime_hosts where bound_key like 'run:$ORG/$RID%';
select '  ', to_char(e.at,'HH24:MI:SS'), e.host_id, coalesce(e.from_state,'-')||' -> '||e.to_state, coalesce(e.reason,''), coalesce(left(e.detail,80),'')
from runtime.runtime_host_events e join runtime.runtime_hosts h using (host_id) where h.bound_key like 'run:$ORG/$RID%' order by e.at;
SQL

section "Claims (one per side; reason says why it ended)"
q <<SQL
select side, state, coalesce(reason,'-'), coalesce(left(reason_detail,60),''), 'cell '||coalesce(left(cell_id,24),'-'),
       'start='||coalesce(start_source,'-'), 'mem '||coalesce(memory_mb_ready,memory_mb_boot,0)||'MB',
       -- What the claim really used (claim.memory, migration 77), read through to_jsonb so an older schema still works.
       'used peak '||coalesce(to_jsonb(c)->>'memory_peak_mb','-')||'MB ready '||coalesce(to_jsonb(c)->>'memory_ready_peak_mb','-')||'MB oom '||coalesce(to_jsonb(c)->>'memory_oom_kills','-'),
       to_char(created_at,'HH24:MI:SS'), 'admitted '||coalesce(to_char(admitted_at,'HH24:MI:SS'),'-'),
       'ready '||coalesce(to_char(ready_at,'HH24:MI:SS'),'-'), 'released '||coalesce(to_char(released_at,'HH24:MI:SS'),'-')
from runtime.runtime_claims c where run_id='$RID' and org_id='$ORG' order by created_at;
SQL

section "Blockers the cell reported (a boot timeout is not one: the hub makes it, see bootFailure in Report)"
q <<SQL
select side, kind, left(coalesce(signature,''),90), left(coalesce(message,''),140), to_char(at,'HH24:MI:SS')
from runtime.runtime_claim_blockers where run_id='$RID' and org_id='$ORG' order by at;
SQL

section "Cell logs of this Run's hosts that had trouble (fleet stdout, last 48 h; first and last lines per host)"
for h in $(q <<SQL
select host_id from runtime.runtime_hosts where bound_key like 'run:$ORG/$RID%' order by created_at;
SQL
); do
  lines=$(docker logs --since 48h kodus_runtime_fleet 2>&1 | grep -F "\"hostId\":\"$h\"" | grep -F 'fleet.host_log' || true)
  [ -n "$lines" ] || continue
  echo "  $h: $(printf '%s\n' "$lines" | grep -c '"msg":"fleet.host_log"') lines"
  printf '%s\n' "$lines" | grep -F '"msg":"fleet.host_logs.begin"' | cut -c1-400 | sed 's/^/    /'
  printf '%s\n' "$lines" | grep -F '"msg":"fleet.host_log"' | sed -n '1p;$p' | cut -c1-300 | sed 's/^/    /'
done
echo "  read in full: docker logs kodus_runtime_fleet 2>&1 | grep -F '\"hostId\":\"<host>\"' | grep -F fleet.host_log"

section "Steps (by side and kind; failed ones listed. Base probe steps while the PR still boots are early base rounds, run-path section 5)"
q <<SQL
with s as (select event->'data'->>'stepId' id, event->'data'->>'side' side, event->'data'->>'kind' kind from runtime.runtime_run_events where run_id='$RID' and event->>'type'='step.started'),
     f as (select event->'data'->>'stepId' id, event->'data'->>'outcome' outcome, event->'data'->>'exitCode' code, (event->'data'->>'durationMs')::bigint ms from runtime.runtime_run_events where run_id='$RID' and event->>'type'='step.finished')
select coalesce(s.side,'-'), coalesce(s.kind,'-'), count(*)||' steps', sum(case when f.outcome='ok' then 1 else 0 end)||' ok', sum(case when f.id is null then 1 else 0 end)||' unfinished', round(sum(coalesce(f.ms,0))/1000.0)||'s'
from s left join f using (id) group by 1,2 order by 1,2;
with s as (select event->'data'->>'stepId' id, event->'data'->>'side' side, event->'data'->>'kind' kind from runtime.runtime_run_events where run_id='$RID' and event->>'type'='step.started'),
     f as (select event->'data'->>'stepId' id, event->'data'->>'outcome' outcome, event->'data'->>'exitCode' code, (event->'data'->>'durationMs')::bigint ms from runtime.runtime_run_events where run_id='$RID' and event->>'type'='step.finished')
select '  failed', coalesce(s.side,'-'), coalesce(s.kind,'-'), f.outcome, 'exit '||coalesce(f.code,'-'), f.ms||'ms'
from s join f using (id) where f.outcome <> 'ok' limit 10;
SQL

section "Report (what the gate and the comment saw)"
q <<SQL
select 'bootFailure', coalesce(report->>'bootFailure', report->>'reason', '-') from runtime.runtime_runs where run_id='$RID'
union all select 'bootMs', coalesce(report->>'bootMs','-') from runtime.runtime_runs where run_id='$RID'
union all select 'capacityWaitMs', coalesce(report->>'capacityWaitMs','-') from runtime.runtime_runs where run_id='$RID'
union all select 'buildSteps', coalesce(left((report->'buildSteps')::text,300),'-') from runtime.runtime_runs where run_id='$RID'
union all select 'bootTiming', coalesce(left((report->'bootTiming')::text,300),'-') from runtime.runtime_runs where run_id='$RID'
union all select 'probes', coalesce(jsonb_array_length(case jsonb_typeof(report->'probes') when 'array' then report->'probes' else '[]'::jsonb end)::text,'-') from runtime.runtime_runs where run_id='$RID'
union all select 'findings', coalesce(jsonb_array_length(case jsonb_typeof(report->'findings') when 'array' then report->'findings' else '[]'::jsonb end)::text,'-') from runtime.runtime_runs where run_id='$RID'
union all select 'uncovered', coalesce(left((report->'uncovered')::text,200),'-') from runtime.runtime_runs where run_id='$RID'
union all select 'check', coalesce(left((report->'check')::text,200),'-') from runtime.runtime_runs where run_id='$RID'
union all select 'published', coalesce(left((report->'published')::text,160),'-') from runtime.runtime_runs where run_id='$RID'
union all select 'coldStart', coalesce(left((report->'coldStart')::text,160),'-') from runtime.runtime_runs where run_id='$RID'
union all select 'report keys', (select string_agg(k, ',' order by k) from jsonb_object_keys(coalesce(report,'{}'::jsonb)) k) from runtime.runtime_runs where run_id='$RID';
SQL

section "PR image and suite for the head"
q <<SQL
select 'pr image', state, coalesce(reason,''), to_char(created_at,'HH24:MI:SS'), coalesce(to_char(ready_at,'HH24:MI:SS'),'-')
from runtime.runtime_pr_images where org_id='$ORG' and pr_sha='$HEAD';
select 'suite '||left(suite_run_id,8), mode, state, to_char(requested_at,'HH24:MI:SS'), coalesce(to_char(finished_at,'HH24:MI:SS'),'-'), coalesce(left(classification::text,160),'')
from runtime.runtime_suite_runs where organization_id='$ORG' and pr_sha='$HEAD' order by requested_at;
select '  shard '||s.shard||' of '||left(s.suite_run_id,8), s.state, coalesce(s.host_id,'-'), coalesce(to_char(s.started_at,'HH24:MI:SS'),'-'), coalesce(to_char(s.finished_at,'HH24:MI:SS'),'-')
from runtime.runtime_suite_shards s join runtime.runtime_suite_runs r using (suite_run_id) where r.organization_id='$ORG' and r.pr_sha='$HEAD' order by s.suite_run_id, shard;
SQL

section "Stopped at"
q <<SQL
with r as (select * from runtime.runtime_runs where run_id='$RID'),
     c as (select count(*) n, count(ready_at) ready, count(admitted_at) admitted from runtime.runtime_claims where run_id='$RID' and org_id='$ORG' and side in ('base','pr')),
     d as (select count(*) n from runtime.runtime_pool_demand where run_id='$RID' or bound_key like 'run:$ORG/$RID%'),
     p as (select count(*) n from runtime.runtime_run_events where run_id='$RID' and event->>'type'='step.started' and event->'data'->>'kind' = 'probe')
select case
  when (select n from c)=0 and (select n from d)=0 then 'run-path steps 1-8 (trigger, admission, cell choice): no claim and no host demand'
  when (select n from c)=0 then 'run-path step 9 (fleet host): demand recorded, no claim yet'
  when (select admitted from c)<2 then 'run-path step 10 (hub admission): a side was never admitted (memory, cell reservation)'
  when (select ready from c)<2 then 'run-path steps 11-12 (cell boot, settleBoot): a side never became ready - see Claims and bootFailure. A PR boot timeout can still be published as a regression: check bootFailure.cause (pr_build_cold_timeout = not attributed to the PR) and coldStart'
  when (select report->'probes' from r) is null and (select n from p)=0 then 'run-path steps 13-14 (planner, replay): both sides ready, no probe ran'
  when (select verdict_state from r) is null then 'run-path steps 15-18 (gate, verdict): probes ran, no verdict'
  when (select report->'published' from r) is null then 'run-path steps 20-22 (publish): verdict without a published comment'
  else 'reached publish: verdict '||(select coalesce(verdict_state,'-') from r)
end;
SQL

if [[ "$LOGS" == --logs ]]; then
  section "Error lines naming this Run (msg only, last 15)"
  for c in kodus_runtime_worker kodus_runtime_hub kodus_runtime_fleet; do
    docker logs --since 48h "$c" 2>&1 | grep -F "$RID" | grep -E '"level":(50|60|"error"|"fatal")' \
      | sed -E 's/.*"msg":"([^"]{0,200}).*/'"$c"': \1/' | tail -5 || true
  done
fi
