# QA: rate-limited password reset

AC1: A password reset request is rejected with HTTP 429 once the same email
has made 5 requests in the last hour.
AC2: Every rejected request is written to the audit log with the email and the
client IP.
