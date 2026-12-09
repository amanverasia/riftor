---
title: Reports and redaction
description: Export reports in six formats, with secrets redacted by default.
---

Riftor builds reports from the engagement's findings, evidence, assets and methodology. Reports are generated on demand and never change the stored data.

## Formats

| Format | `format` value | Notes |
| --- | --- | --- |
| Markdown | `markdown` | The default. |
| HackerOne | `hackerone` | Excludes rejected findings always. |
| JSON | `json` | Structured export. |
| SARIF | `sarif` | SARIF 2.1.0. Excludes rejected findings always. |
| HTML | `html` | Self-contained page. |
| PDF | `pdf` | Zero-dependency PDF 1.4. |

Markdown and HackerOne exports display finding text, evidence titles, and references as literal text. Evidence excerpts appear in fenced code blocks.

Preview and download from the **Findings** view, or call the API:

```text
GET /api/engagements/<id>/report?format=markdown&reviewFilter=non_rejected&redacted=true
```

| Parameter | Values | Default |
| --- | --- | --- |
| `format` | `markdown`, `hackerone`, `json`, `sarif`, `html`, `pdf` | `markdown` |
| `reviewFilter` | `non_rejected`, `approved`, `all` | `non_rejected` |
| `redacted` | `true`, `false` | `true` |

The response is JSON with `format`, `content`, `redacted` and a `redactionSummary` (a total and counts by category). PDF content is base64-encoded. Add `raw=1` to a PDF request to download the file itself.

## Which findings are included

By default a report includes every finding except `rejected`, each with a review-state badge. The **Approved only** toggle in the UI sets `reviewFilter=approved`. See [Findings review](/guides/findings-review/).

## Redaction

Redaction is on by default for every format. A deterministic, per-report redactor replaces sensitive values with numbered placeholders such as `[REDACTED_JWT_1]`. The same value gets the same placeholder throughout one report, so the report still reads coherently.

It scrubs:

- `Authorization` headers (Bearer, Basic and other schemes)
- cookies and `Set-Cookie` values
- JWTs
- API keys and cloud keys
- PEM private keys
- passwords in common key and value shapes
- local operator filesystem paths, such as `/Users/...`, `/home/...` and `C:\Users\...`

Redaction happens on a copy at export time. Stored evidence and findings are never modified.

### Unredacted export

Pass `redacted=false` to get the raw report. This is limited to `admin` and `operator` tokens, and returns `403` for `viewer`. The UI asks you to confirm first. Unredacted reports can hold live credentials from your testing, so handle them accordingly.

The MCP tool `riftor_report_export` always returns a redacted report.

## Integrity line

The Markdown and JSON reports include whether the engagement's evidence chain verified when the report was generated. See [Evidence chain](/concepts/evidence-chain/).
