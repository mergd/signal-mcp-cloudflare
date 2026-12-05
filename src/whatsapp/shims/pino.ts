interface SilentLogger {
  level: string;
  fatal(...args: unknown[]): void;
  error(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  trace(...args: unknown[]): void;
  silent(...args: unknown[]): void;
  child(...args: unknown[]): SilentLogger;
}

function logger(): SilentLogger {
  const sink: SilentLogger = {
    level: "silent",
    fatal() {},
    error() {},
    warn() {},
    info() {},
    debug() {},
    trace() {},
    silent() {},
    child() {
      return sink;
    },
  };
  return sink;
}

export default function pino(): SilentLogger {
  return logger();
}
