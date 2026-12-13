# Events

Planned home of event delivery between harness components.

## Responsibilities

- Publish and subscribe to domain and execution notifications.
- Correlate notifications with tasks, stages, attempts and sessions.
- Define delivery, ordering and subscriber-lifecycle behavior explicitly.
- Surface delivery failures so consumers can recover.
- Check [stream access](../docs/specs/api.json) during replay and live delivery.

## Collaboration

Event contracts belong to [core](../core/README.md).
[Runtime](../runtime/README.md) produces execution observations, and
[orchestration](../orchestration/README.md) consumes them to drive progress.
[State](../state/README.md) provides durable recovery records when live
notifications are missed; a live event stream alone is insufficient for recovery.
