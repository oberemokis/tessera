# Events

[Run progress](progress.ts) exposes committed journal positions to
[local HTTP clients](../api/README.md#run-progress). A position identifies
one project, run and sequence across all executions. It is independent of
the guided ticket cursor. A pause or resume without a journal fact does
not move it.

## Replay and live delivery

[Subscriptions](subscription.ts) use the same [PostgreSQL reader](../state/postgres-progress.ts)
for replay and live updates. The initial snapshot reads the run version
and execution statuses in one statement. The reader resumes strictly after
the last position, including commits made before the stream attached.
At the head it checks for a new version every 250 ms.

Each subscriber pulls at most eight journal entries at a time and releases
one frame per pull. A slow writer delays the next pull. A cursor more than
32 events behind the head at attachment, or a gap in a page, triggers a
fresh snapshot. An attached reader drains larger bursts in order across
multiple pages. The replay window does not delete journal history.
Closing the stream stops its reader without cancelling any execution.

## Access

[Session grants](../local-api.ts) cover the run and every execution in
the view. A partial view would reveal hidden activity through sequence
numbers. The [access check](../local-progress.ts) runs before lookup, on
idle polls and before releasing each frame, including queued replay.
A grant must still hold after its audit write. Loss of access or failed
verification ends delivery and drops pending frames. Reconnecting requires
a new authorized read.

See the [stream requirements](../docs/specs/api.json) and
[live database and HTTP scenarios](../local-progress.test.ts).
