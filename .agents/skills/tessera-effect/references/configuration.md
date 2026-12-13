# Configuration and secrets

Read configuration at the application edge. Decode once per intended snapshot. Pass typed settings to services. Keep secret references in durable records and resolve actual values only at authorized boundaries.

**Avoid:** Reading process.env throughout domain code makes replay depend on mutable host state.

```text
const password = process.env.POSTGRES_PASSWORD!;
```

**Prefer:**

```ts
import { Config, ConfigProvider } from "effect";

/** Validates connection inputs without opening a connection. */
export function readConnection(env: Record<string, string | undefined>) {
  return Config.all({
    port: Config.Port("POSTGRES_PORT"),
    password: Config.Redacted("POSTGRES_PASSWORD"),
  }).parse(ConfigProvider.fromEnvRecord(env));
}
```

**Check:** Check absent, malformed and empty values. Keep secrets out of assertion messages, snapshots and spans.
