/**
 * Zendesk extension-typed-binding error codes.
 *
 * Per error-code namespace boundary Rule 2: extension-emitted errors use
 * `ZENDESK_*` prefix; gateway-substrate errors use `K9O_*`.
 *
 */

export const ZENDESK_ERROR_CODES = {
  API_RATE_LIMITED: "ZENDESK_API_RATE_LIMITED",
  TOKEN_REFRESH_FAILED: "ZENDESK_TOKEN_REFRESH_FAILED",
  TICKET_NOT_FOUND: "ZENDESK_TICKET_NOT_FOUND",
  MACRO_NOT_FOUND: "ZENDESK_MACRO_NOT_FOUND",
  REPLAY_WINDOW_EXCEEDED: "ZENDESK_REPLAY_WINDOW_EXCEEDED",
  SUBDOMAIN_SUSPENDED: "ZENDESK_SUBDOMAIN_SUSPENDED",
} as const;

export type ZendeskErrorCode =
  (typeof ZENDESK_ERROR_CODES)[keyof typeof ZENDESK_ERROR_CODES];

type ZendeskErrorMeta = {
  readonly code: ZendeskErrorCode;
  readonly httpStatus: number;
  readonly trigger: string;
};

export const ZENDESK_ERROR_META: Record<ZendeskErrorCode, ZendeskErrorMeta> = {
  ZENDESK_API_RATE_LIMITED: {
    code: "ZENDESK_API_RATE_LIMITED",
    httpStatus: 503,
    trigger:
      "Zendesk API rate-limit reached (700/min per agent-token tier); Retry-After applies",
  },
  ZENDESK_TOKEN_REFRESH_FAILED: {
    code: "ZENDESK_TOKEN_REFRESH_FAILED",
    httpStatus: 503,
    trigger: "OAuth refresh failed; REACTIVE-DETECTION",
  },
  ZENDESK_TICKET_NOT_FOUND: {
    code: "ZENDESK_TICKET_NOT_FOUND",
    httpStatus: 404,
    trigger: "Outbound call to ticket that doesn't exist OR was deleted",
  },
  ZENDESK_MACRO_NOT_FOUND: {
    code: "ZENDESK_MACRO_NOT_FOUND",
    httpStatus: 404,
    trigger: "Macro-execution call to macro that doesn't exist OR not owned by subdomain",
  },
  ZENDESK_REPLAY_WINDOW_EXCEEDED: {
    code: "ZENDESK_REPLAY_WINDOW_EXCEEDED",
    httpStatus: 401,
    trigger: "Webhook timestamp outside 5-minute replay window",
  },
  ZENDESK_SUBDOMAIN_SUSPENDED: {
    code: "ZENDESK_SUBDOMAIN_SUSPENDED",
    httpStatus: 403,
    trigger:
      "Subdomain billing-suspended or trial-expired at Zendesk; REACTIVE-DETECTION on outbound probe",
  },
};

export class ZendeskError extends Error {
  readonly code: ZendeskErrorCode;
  readonly httpStatus: number;

  constructor(code: ZendeskErrorCode, message?: string) {
    const meta = ZENDESK_ERROR_META[code];
    super(message ?? meta.trigger);
    this.name = "ZendeskError";
    this.code = code;
    this.httpStatus = meta.httpStatus;
  }
}
