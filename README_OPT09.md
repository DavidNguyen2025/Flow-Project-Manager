# Flow OPT09 — Safe Delta Journal

Built from OPT08 with a focus on correctness first, then hot-path performance.

## Main fixes

1. **Fix stale-cache race**
   - OPT08 warmed ScriptCache after releasing ScriptLock.
   - An older request could overwrite a newer cache entry.
   - OPT09 publishes the matching cache while still holding the write lock.

2. **Batch ScriptCache I/O**
   - Cache chunks are read with getAll().
   - Cache chunks are written with putAll().
   - META is still written last as the publication barrier.

3. **Faster DeltaLog replay**
   - getLastRow() is called once.
   - Tasks are merged with one Map.
   - history / notifications / versions are accumulated and appended once.

4. **Safer DeltaLog append**
   - DELTA_NEXT_ROW is reserved before the row write.
   - A failed write can leave a blank row, but cannot overwrite an earlier committed delta.

5. **Fix bounded history/version journaling**
   - OPT08 could lose the newest history/version delta after arrays reached their 200 / 2000 caps.
   - OPT09 returns and journals the newly-created history/version objects directly.

6. **Reduce O(all tasks) work**
   - Simple-patch versioning now uses each change's validated before/after objects.
   - Delta payload uses only the changed tasks.

7. **Static validation before lock**
   - Cheap type/range checks happen before the critical section.
   - State-dependent authorization/reference checks remain inside the lock.

## Preserved safety

- ScriptLock still serializes state-changing PATCHes.
- A/B snapshot remains the durable compacted base.
- DeltaLog remains durable between snapshot compactions.
- Revision conflict checking remains enabled.
- Permissions, validation, history, versions, notifications and SpreadsheetApp.flush remain.
- Complex/structural changes still use the original full commit path.
- No frontend changes.
- No load-test generator changes.

## Branch

`opt09-safe-delta`

## Recommended verification

### Performance
- Mode: auto
- Scenario: mixed
- Levels: 1,5,10,20,30,50
- Rounds: 10
- Write ratio: 30%
- P95 limit: 15000 ms
- Error limit: 1%
- Think time: 500 ms
- Timeout: 120 s

### Functional regression
- Edit task title/status/progress/priority
- Reassign owner and verify notification
- Reload after cache expiry
- Create/delete task and project
- Task history and restore
- Backup/restore
- Load-test setup/cleanup

Do not merge to main until both performance and functional regression tests pass.
