import { safeError } from "./errors";
import { isRecord } from "./records";

export function readProps(ctx: ExecutionContext): Record<string, unknown> {
  const candidate = ctx as ExecutionContext & { props?: unknown };
  if (!isRecord(candidate.props)) return {};
  return { ...candidate.props };
}

export function requireScope(props: Record<string, unknown>, scope: string, failure: new (message: string) => Error): void {
  if (!hasScope(props, scope)) throw new failure(`This token does not include the ${scope} scope.`);
}

export function hasScope(props: Record<string, unknown>, scope: string): boolean {
  const raw = props.scope;
  const scopes = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === "string")
    : typeof raw === "string"
      ? raw.split(" ")
      : [];
  return scopes.includes(scope);
}

export async function run(fn: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 2) }] };
  } catch (error) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ error: safeError(error) }, null, 2) }],
      isError: true,
    };
  }
}
