# Post-upload MIME and size validation

> **Status: planned** — the endpoints, modules, or storage described on this page are not present in the current `src/` tree.

After a client completes a presigned S3 upload, the API re-validates:

1. Declared `Content-Type` matches the allowlist for invoice attachments
2. Object size is within tenant limits (bytes, not just Content-Length at sign time)
3. Checksum metadata matches the uploaded object when provided

Failures mark the upload as `rejected` and do not attach the file to the
invoice record. See `tests/invoiceFile.upload.test.js` for regression coverage.
<<<<<<<<<<<<<<<<< ours
<<<<<<<<<<<<<<<<< ours

## In-memory document store eviction

Uploaded PDFs are held in a bounded in-memory LRU store (default `maxDocs = 50`).
Filling the store to exactly `maxDocs` does not evict anything. Uploading one
more document evicts the least-recently-used invoice's entry and clears that
invoice's `document` metadata so it no longer advertises a file that is gone.

The uploader still receives `201` with the new document metadata. When an
eviction occurred, the response also includes `warning: "DOCUMENT_EVICTED"` and
`evictedInvoiceId` instead of failing with a `410 DOCUMENT_EVICTED` error.
||||||||||||||||| base
=================

## Invoice PDF active-content scan

Direct PDF uploads (`POST /api/invoices/:id/document`) are validated in
`src/routes/invoiceDocument.js` (`validatePdf`) before storage:

1. **Header & trailer check** — the file must begin with `%PDF-` magic bytes and
   contain a `%%EOF` trailer within the last 1 KiB. Failures return `415 UNSUPPORTED_MEDIA_TYPE`.
2. **PDF name tokenisation & `#xx` decoding** — PDF name objects (ISO 32000-1 §7.3.5,
   starting with `/` and terminated by PDF whitespace or delimiter characters) are
   tokenised and any `#xx` hexadecimal escapes are decoded (for example,
   `/J#61vaScript` decodes to `JavaScript`).
3. **Whole-name active-content blocklist** — each decoded name is matched as a whole
   token against the blocklist:
   - `JavaScript`
   - `JS`
   - `Launch`
   - `OpenAction`
   - `AA`
   - `EmbeddedFile`
   - `RichMedia`
   - `SubmitForm`
   - `ImportData`

Whole-name matching avoids false positives on benign names that share a prefix
(such as `/JSFont`). When a blocklisted name is detected, the upload is rejected
with `422 UNSAFE_PDF` (`application/problem+json`) and the matched decoded name
is included in the `detail` field.
>>>>>>>>>>>>>>>>> theirs
||||||||||||||||| base
=================

## Document read access

`GET /api/invoices/:id/document` and `GET /api/invoices/:id/document/meta` require
an authenticated API key with role `sme`, `investor`, or `admin`:

- **SME**: may read documents only for invoices they created (`403 NOT_INVOICE_OWNER` otherwise).
- **Investor**: may read documents for any `open` or `funded` invoice (`403 FORBIDDEN` otherwise).
- **Admin**: may read documents for any invoice.

Unauthenticated requests return `401 UNAUTHENTICATED` (`application/problem+json`).
Denied read attempts are recorded in the audit log. Conditional `If-None-Match`
(`304 Not Modified`) handling runs only after authentication and authorization succeed.
>>>>>>>>>>>>>>>>> theirs
