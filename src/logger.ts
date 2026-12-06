export function log(
  level: "info" | "warn" | "error",
  event: string,
  meta: Record<string, unknown> = {}
): void {
  process.stderr.write(
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      event,
      ...meta,
    }) + "\n"
  );
}
