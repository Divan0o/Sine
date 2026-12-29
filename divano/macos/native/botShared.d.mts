export function need(condition: unknown, reason?: string): asserts condition;
export function localError(reason: string): Error;
export function safeIssue(error: unknown): string;
export function assertSafeStoreFile(
  filePath: string,
  reason?: string,
): { uid: number; mode: number; size: number } | null;
export function validateLabelText(text: string, options: { max: number; name: string }): string;
export function sensitive(text: string): boolean;
export function connectionStamp(home: string, provider: unknown): string;
export function accountStamp(provider: unknown): string;
export const botIssues: readonly [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
export function botText(value: unknown, max?: number, multiline?: boolean): string;
export function harnessText(value: unknown, max?: number): string;
export function mentionsProtected(value: string, extra: readonly string[]): boolean;
export function botIssueCode(issue: unknown): string;
export const botRpcAccess: Readonly<Record<string, "read" | "desktop">>;
export function hasBotRpcAccess(
  method: string,
  session: unknown,
  localTransport?: boolean,
): boolean;
