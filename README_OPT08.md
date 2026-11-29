# Flow OPT08 — Delta Journal (experimental performance branch)

Why
OPT04 is the best proven baseline, but its simple task edit still rewrites the entire
A/B state blob. OPT08 changes only the hot path for common task edits.

Architecture
- State_A / State_B remain the durable base snapshot.
- New DeltaLog sheet stores one compact row per simple task PATCH.
- readState_ = base snapshot + DeltaLog replay, then ScriptCache.
- Simple PATCH writes ONE delta row instead of rewriting the full snapshot.
- Any complex/full write uses writeState_(), which writes a consolidated A/B snapshot
  and clears DeltaLog.
- Cache is invalidated before releasing the write lock, so another request cannot read
  stale cached state.

Safety retained
- ScriptLock still serializes state-changing simple PATCHes.
- applyPatch still checks the `before` record and returns 409 on real record conflicts.
- revision/history/versions/notifications are journaled.
- A/B snapshot, permissions, validation and SpreadsheetApp.flush remain.
- No frontend changes.
- No Python load-test changes.
- No compact ACK.

Files
- Code.gs changed.
- Index.html and Flow_LoadTest_GUI_DEEP.py are byte-identical to OPT04.

Upgrade
- Replace Code.gs.
- Deploy a new Apps Script version.
- You do NOT need to run setupFlow again; DeltaLog is created lazily on first use.

Important
This is an experimental architectural optimization. Keep OPT04 deployment/version
available for rollback until load test + functional regression tests pass.

Recommended tests
A) Performance:
Mode=auto
Scenario=mixed
Levels=1,5,10,20,30,50
Rounds=10
Write ratio=30%
P95 limit=15000 ms
Error limit=1%
Think time=500 ms
Timeout=120 s

B) Functional regression:
- edit status/progress/title/priority
- assign owner and confirm notification
- reload browser after >5 minutes to force cache miss
- create/delete task/project (complex path)
- undo/redo
- task history
- backup/restore
- load-test setup/cleanup

Expected signal
- writeStateMs should fall sharply for simple PATCH.
- deltaWriteMs replaces most full-state write cost.
- lock wait should improve as each hot-path write becomes much shorter.