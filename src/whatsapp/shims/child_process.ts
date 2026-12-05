type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;

export function exec(...args: unknown[]): undefined {
  const callback = args.find((arg): arg is ExecCallback => typeof arg === "function");
  callback?.(new Error("child_process is not available on Cloudflare Workers"), "", "");
  return undefined;
}

export default { exec };
