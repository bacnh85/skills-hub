export function normalizeTimeZone(tz: string, opts?: { allowPosixColon?: boolean }): string | null;
export function isValidTimeZone(tz: string): boolean;
export function browserTimeZone(): string;
export function resolveTimeZone(configuredTz?: string | null): string;
export function parseUtcTimestamp(value: string | number | Date | null | undefined): Date | null;
export function formatTzOffset(configuredTz?: string | null, date?: string | number | Date): string;
export function formatTzLabel(configuredTz?: string | null, date?: string | number | Date): string;
export function formatTime(
  value: string | number | Date | null | undefined,
  configuredTz?: string | null,
  style?: "full" | "minute" | "short" | "date",
): string;
export function formatTimeTooltip(
  value: string | number | Date | null | undefined,
  configuredTz?: string | null,
): string;
export function listTimeZones(configuredTz?: string | null): string[];
