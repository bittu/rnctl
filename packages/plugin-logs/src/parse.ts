import type { LogLevel } from '@rnctl/sdk';

const LOGCAT: Record<string, LogLevel> = { V: 'debug', D: 'debug', I: 'info', W: 'warn', E: 'error', F: 'error' };
const UNIFIED: Record<string, LogLevel> = { Db: 'debug', I: 'info', Df: 'info', E: 'error', F: 'error' };

/** Severity from `adb logcat -v threadtime`: `12-30 10:00:00.000  PID  TID L TAG: message`. */
export function logcatLevel(line: string): LogLevel | undefined {
  const match = /^\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+([VDIWEF])\s/.exec(line);
  return match ? LOGCAT[match[1]!] : undefined;
}

/** Severity from `log stream --style compact`: `2026-12-30 10:00:00.000 Df Process[pid:tid] message`. */
export function unifiedLevel(line: string): LogLevel | undefined {
  const match = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+(Db|Df|I|E|F)\s/.exec(line);
  return match ? UNIFIED[match[1]!] : undefined;
}

/** Severity from Metro, Expo and build tool output. */
export function toolLevel(line: string): LogLevel | undefined {
  const plain = line.replace(/\u001b\[[0-9;]*m/g, '').trimStart();
  if (/^(error\b|ERROR\b|FAILURE:|BUILD FAILED|✖|❌)/.test(plain) || /^[^:]+:\d+:\d+: (fatal )?error:/.test(plain)) return 'error';
  if (/^(warn\b|warning\b|WARN\b|⚠)/.test(plain)) return 'warn';
  return undefined;
}
