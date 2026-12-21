# Post-upload MIME and size validation

After a client completes a presigned S3 upload, the API re-validates:

1. Declared `Content-Type` matches the allowlist for invoice attachments
2. Object size is within tenant limits (bytes, not just Content-Length at sign time)
3. Checksum metadata matches the uploaded object when provided

Failures mark the upload as `rejected` and do not attach the file to the
invoice record. See `tests/invoiceFile.upload.test.js` for regression coverage.

## Document read access

`GET /api/invoices/:id/document` and `GET /api/invoices/:id/document/meta` require
an authenticated API key with role `sme`, `investor`, or `admin`:

- **SME**: may read documents only for invoices they created (`403 NOT_INVOICE_OWNER` otherwise).
- **Investor**: may read documents for any `open` or `funded` invoice (`403 FORBIDDEN` otherwise).
- **Admin**: may read documents for any invoice.

Unauthenticated requests return `401 UNAUTHENTICATED` (`application/problem+json`).
Denied read attempts are recorded in the audit log. Conditional `If-None-Match`
(`304 Not Modified`) handling runs only after authentication and authorization succeed.
