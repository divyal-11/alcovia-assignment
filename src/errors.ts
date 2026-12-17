import type { ErrorCode } from "./types.js";

/**
 * Domain error carrying one of the four protocol ErrorCodes.
 * Caught centrally by the tool dispatcher to produce { ok: false, error: { code, message } }.
 */
export class ToolError extends Error {
  public readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

export function forbidden(message: string): ToolError {
  return new ToolError("forbidden", message);
}

export function notFound(message: string): ToolError {
  return new ToolError("not_found", message);
}

export function invalidRequest(message: string): ToolError {
  return new ToolError("invalid_request", message);
}

export function needsClarification(message: string): ToolError {
  return new ToolError("needs_clarification", message);
}