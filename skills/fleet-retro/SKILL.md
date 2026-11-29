---
name: fleet-retro
description: Use after a W2M fleet task, joint round, PlanA/PlanB run, or Teams V2 operation when the user asks for a retrospective, closeout, or "what actually happened" summary. Reconstructs the timeline from task, lease, round, report and audit records, separates verified facts from missing evidence, and produces a short action list. Read-only: never invents a result and never closes a round by itself.
---

# Fleet retro

A retro is an evidence exercise, not a victory lap. The fleet produces envelopes, leases, reports,
rounds and audit rows; this skill turns them into a timeline a human can audit, then states what is
still unknown. It is read-only. Closing a round, reassigning a step, or publishing a release remains a
separate authorized action.

## Reconstruct before you judge

1. Fix the scope: one `task_id`, one `round_id`, or one explicit time window. A retro that mixes a
   task with its retry is not a retro; it is a blur.
2. Pull the primary records in this order:
   - `w2m_status` / `w2m_devices` for the fleet snapshot;
   - task record and leases for dispatch, refusal and expiry;
   - `w2m_wait` verdict for per-machine exit codes and transport;
   - `w2m_joint_status` / round file for plan, approval, dispatch and closeout;
   - `w2m_team_status` / Teams events for room and data-plane activity.
3. Put every event on one timeline with `at`, `actor`, `action`, `evidence`. Use UTC ISO timestamps
   from the record; do not rewrite them into local time.
4. Mark each claim as **verified** (backed by a record), **inferred** (follows from two records but is
   not stated), or **missing** (the record is absent). A missing record is a finding, not a reason to
   guess.

## What a useful retro contains

- One-line verdict: what completed, what did not, and the single most important boundary.
- A timeline table, usually 5–12 rows. Collapse repeated heartbeats; keep state transitions.
- A per-machine table for any distributed step: machine, status, exit code, transport, refusal or
  expiry. Never average away a refusal.
- A "what looked green but was not proven" section. Examples: `ready:true` without a DataChannel
  frame; a roster snapshot without a room message; a signed approval without a human challenge.
- A short action list: owner, action, and the record that would prove it next time.

## Boundaries

- Do not claim a remote step ran because a plan says it should. A plan is intent; a lease and result
  are execution.
- Do not call a relay-only task a P2P success. Read `transport` on the result, not the pool object.
- Do not call a round closed because the status is `verifying`. Closeout needs its own record.
- If the user asks for a retro during an active round, say the round is still open and produce a
  progress snapshot instead of a final verdict.
