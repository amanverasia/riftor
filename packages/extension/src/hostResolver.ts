import { lookup } from "node:dns/promises";
import type { HostAddressResolver } from "@riftor/contracts";

/**
 * Default extension DNS resolver: every A/AAAA record for a hostname via
 * `node:dns` (system resolver, includes `/etc/hosts`), empty on failure.
 * Timeout bounding lives in contracts' `assessPrivateHost`; tests inject a
 * fake resolver through the extension/browser-tool deps instead.
 */
export const lookupAllHostAddresses: HostAddressResolver = async (hostname) => {
  try {
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.map((record) => record.address);
  } catch {
    return [];
  }
};
