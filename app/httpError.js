// What an error means to a client, decided in one place for pages, the REST
// API, and MCP tools.

const DEFAULT_CODES = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "request_too_large",
  429: "rate_limited",
  503: "unavailable",
};

export class HttpError extends Error {
  constructor(statusCode, message, { code, cause, expose } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.status = statusCode;
    this.code =
      code ??
      DEFAULT_CODES[statusCode] ??
      (statusCode < 500 ? "request_failed" : "internal_error");
    this.expose = expose ?? statusCode < 500;
  }
}

// Invalid input stays a TypeError so existing `instanceof TypeError` checks
// keep working, and also carries the 400 every caller should see.
export class InvalidRequestError extends TypeError {
  constructor(message, { code = "invalid_request", cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "InvalidRequestError";
    this.statusCode = 400;
    this.status = 400;
    this.code = code;
    this.expose = true;
  }
}

export const badRequest = (message, options) =>
  new InvalidRequestError(message, options);
export const forbidden = (message, options) =>
  new HttpError(403, message, options);
export const notFound = (message, options) =>
  new HttpError(404, message, options);
export const conflict = (message, options) =>
  new HttpError(409, message, options);

// PostgreSQL rejects some requests because of what the caller sent, not
// because anything is broken. Their raw messages name tables and columns, so
// clients get a generic sentence instead.
const POSTGRES_STATUS = {
  "22001": 400, // value too long
  "22003": 400, // numeric out of range
  "22007": 400, // invalid datetime format
  "22008": 400, // datetime out of range
  "22P02": 400, // invalid text representation
  "23502": 400, // not null violation
  "23503": 400, // foreign key violation
  "23514": 400, // check violation
  "23505": 409, // unique violation
  "40001": 409, // serialization failure
  "40P01": 409, // deadlock detected
  "55P03": 409, // lock not available
  "57014": 503, // statement timeout or cancel
};

const POSTGRES_MESSAGES = {
  400: "The request contains a value that is not allowed.",
  409: "That change conflicts with the current data. Try again.",
  503: "The request took too long to finish. Try again.",
};

function isPostgresError(error) {
  return (
    typeof error?.code === "string" &&
    Object.hasOwn(POSTGRES_STATUS, error.code) &&
    typeof error?.severity === "string"
  );
}

export function errorStatus(error) {
  const candidate = error?.statusCode ?? error?.status;
  if (Number.isInteger(candidate) && candidate >= 400 && candidate < 600) {
    return candidate;
  }
  if (error?.name === "ZodError") return 400;
  if (isPostgresError(error)) return POSTGRES_STATUS[error.code];
  return 500;
}

export function publicErrorMessage(error, status = errorStatus(error)) {
  if (error?.expose === true && error.message) return error.message;
  if (error?.name === "ZodError") {
    const issue = error.issues?.[0];
    const field = issue?.path?.join(".");
    return issue?.message
      ? `${field ? `${field}: ` : ""}${issue.message}`
      : "The request is invalid.";
  }
  if (isPostgresError(error)) return POSTGRES_MESSAGES[status];
  return "The request could not be completed.";
}
