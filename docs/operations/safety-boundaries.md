# Station Fighters Safety Boundaries

## 1. Purpose

This document defines what is enforced by physical safety mechanisms versus software control.
The goal is to keep browser, Firebase, and WSL2 outages from becoming unsafe control paths.

## 2. Physical interlock boundary

These must not depend on browser state, Firebase state, or WSL2 services:
- emergency stop
- ride motion power cutoff
- high-current actuator cutoff
- any hardware lock that prevents unsafe motion or unsafe energizing

If an interlock must open, it opens by hardware path first.
Software may observe and log that state, but software does not replace the interlock.

## 3. Software permit boundary

Control Core software may decide:
- play creation / prepare / start / end / reset
- target enable / disable
- public score publication
- show cue dispatch for low-risk synchronized effects

Control Core software must not be the sole protection layer for:
- motion emergency stop
- hard power isolation
- physical human-safety interlocks

## 4. E-stop behavior

When E-stop is activated:
- physical motion/actuation outputs are cut by hardware path
- Control Core stops accepting new play-start commands
- current play is faulted or aborted according to ride rules
- score remains whatever was already journaled; no new score is accepted
- UI may display faulted state, but UI is not part of the stop chain

## 5. Degraded-mode rules

Browser or ops UI unavailable:
- no remote operator commands
- Control Core remains authoritative
- current play behavior follows Control Core and physical safety rules

Firebase unavailable:
- gameplay and official scoring continue
- public mirror becomes stale
- mirror exporter retries from local authoritative state

WSL2 unavailable:
- JetStream/PostgreSQL/OTel replication pauses
- gameplay and official scoring continue
- backlog flushes when services return

Field node stale or faulty:
- affected target/node enters `stale`, `degraded`, or `disabled`
- no score is accepted from disabled targets
- fault is visible to ops/maintenance

Local journal unavailable:
- Control Core rejects new authoritative transitions
- new play start is blocked
- fault is raised immediately

## 6. Non-authoritative systems

These systems must never become authority:
- browser UIs
- Firebase Realtime Database
- Firebase Hosting
- WSL2 services
- HIL simulator / fault injection

They may mirror, request, display, replay, or test.
They do not decide official score or official play state.
