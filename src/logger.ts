export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export type LogSink = (line: string) => void;

/**
 * Small dependency-free structured logger.
 *
 * Callers are responsible for never putting message contents or full phone
 * numbers into `fields`. The `critical` method exists so that error 131031 is
 * impossible to miss in a noisy log stream.
 */
export class Logger {
  private readonly threshold: number;
  private readonly sink: LogSink;

  constructor(level: LogLevel = 'info', sink: LogSink = (line) => console.log(line)) {
    this.threshold = LEVEL_WEIGHT[level];
    this.sink = sink;
  }

  debug(event: string, fields?: LogFields): void {
    this.write('debug', event, fields);
  }

  info(event: string, fields?: LogFields): void {
    this.write('info', event, fields);
  }

  warn(event: string, fields?: LogFields): void {
    this.write('warn', event, fields);
  }

  error(event: string, fields?: LogFields): void {
    this.write('error', event, fields);
  }

  /** Always emitted unless the logger is silent. Prefixes [CRITICAL]. */
  critical(event: string, fields?: LogFields): void {
    if (this.threshold >= LEVEL_WEIGHT.silent) return;
    this.emit('error', `*** CRITICAL *** ${event}`, fields);
  }

  private write(level: Exclude<LogLevel, 'silent'>, event: string, fields?: LogFields): void {
    if (LEVEL_WEIGHT[level] < this.threshold) return;
    this.emit(level, event, fields);
  }

  private emit(level: Exclude<LogLevel, 'silent'>, event: string, fields?: LogFields): void {
    const timestamp = new Date().toISOString();
    const parts = fields
      ? Object.entries(fields).filter(([, value]) => value !== undefined)
      : [];
    const suffix = parts.length > 0 ? ` ${JSON.stringify(Object.fromEntries(parts))}` : '';
    this.sink(`${timestamp} ${level.toUpperCase().padEnd(5)} ${event}${suffix}`);
  }
}

export function isLogLevel(value: string | undefined): value is LogLevel {
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error' || value === 'silent';
}
