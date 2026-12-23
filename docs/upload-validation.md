# Post-upload MIME and size validation

> **Status: planned** — the endpoints, modules, or storage described on this page are not present in the current `src/` tree.

After a client completes a presigned S3 upload, the API re-validates:

1. Declared `Content-Type` matches the allowlist for invoice attachments
2. Object size is within tenant limits (bytes, not just Content-Length at sign time)
3. Checksum metadata matches the uploaded object when provided

Failures mark the upload as `rejected` and do not attach the file to the
invoice record. See `tests/invoiceFile.upload.test.js` for regression coverage.

## In-memory document store eviction

Uploaded PDFs are held in a bounded in-memory LRU store (default `maxDocs = 50`).
Filling the store to exactly `maxDocs` does not evict anything. Uploading one
more document evicts the least-recently-used invoice's entry and clears that
invoice's `document` metadata so it no longer advertises a file that is gone.

The uploader still receives `201` with the new document metadata. When an
eviction occurred, the response also includes `warning: "DOCUMENT_EVICTED"` and
`evictedInvoiceId` instead of failing with a `410 DOCUMENT_EVICTED` error.
