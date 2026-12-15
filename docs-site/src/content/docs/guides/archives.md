---
title: Archives
description: Export an engagement to a portable JSON archive and import it elsewhere.
---

An archive is a single JSON file that holds a whole engagement. Use it to back up an engagement, hand it to a colleague, or move it between control planes.

Treat the archive as sensitive. It includes evidence and transcripts, and the
redaction settings for report exports do not apply. If a recipient needs only a
summary, review a [redacted report](/guides/reports/#redaction) before sharing it.

## Export

```sh
riftor engagements export <engagementId> [--out <file.json>]
```

Without `--out`, the file is named `<engagement-slug>-archive.json` in the current directory. The command prints the evidence count and whether the chain verified.

The archive (format `riftor.engagement.archive`, version `1`) contains the engagement and its scope, assets, exploration graph, findings, evidence, methodology, notes, sessions and session messages, orchestration events and activity events. It also records `chainValid` for the evidence chain at export time.

Archives hold real engagement data, including raw requests and responses, and are not redacted. Store and share them like the engagement itself.

## Import

```sh
riftor engagements import <file.json>
```

Before writing anything, Riftor recomputes the archive's [evidence chain](/concepts/evidence-chain/). If any link fails, the import is rejected and nothing is written. The import runs in a single transaction.

If an engagement with the same id already exists on the target, Riftor imports the archive as a new engagement and gives the engagement and its records new ids (`remapped=true`). The command prints the new engagement id, the remap flag, the chain result and the imported finding and evidence counts.

Archives are treated as untrusted input on import: ids that are not safe path segments also force a remap, and archived `workdir`/`sessionDir` paths are discarded and recomputed under the target's data directory. Exports are read in a single transaction, so an archive is always a consistent snapshot of one engagement.

Records can refer to others that aren't in the archive, for example a finding to the session that created it, if that session was deleted later. Riftor keeps such a reference unless something on the target already has that id. Then the reference is dropped, so an archive can never point into another engagement.

Both commands act on the control plane at `--url` (or `--host` and `--port`) with your token. See the [CLI reference](/reference/cli/#connection-flags).

## Related

To give someone a sample to explore without real data, use `riftor engagements seed-sample`.
