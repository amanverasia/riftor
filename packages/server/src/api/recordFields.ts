import { ASSET_KINDS, FINDING_CONFIDENCES, FINDING_SEVERITIES, FINDING_STATUSES } from "@riftor/contracts";
import { fields, list, object, oneOf, required, text, textOrNumber } from "./requestBody.ts";

// What the REST API and the MCP server both accept.

export const FINDING_FIELDS = {
  title: text,
  severity: oneOf(FINDING_SEVERITIES),
  confidence: oneOf(FINDING_CONFIDENCES),
  status: oneOf(FINDING_STATUSES),
  description: text,
  endpoint: text,
  steps: list(text),
  impact: text,
  remediation: text,
  cvss: textOrNumber,
  cwe: textOrNumber,
  references: list(text),
  tags: list(text),
  assetIds: list(text),
  evidenceIds: list(text),
};

export const assetItems = list(fields({
  kind: required(oneOf(ASSET_KINDS)),
  // May be blank: those are skipped, so a list made from a file needn't be cleaned up first.
  value: required(text),
  parentValue: text,
  tags: list(text),
  metadata: object,
}));
