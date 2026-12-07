import { describe, expect, test } from "bun:test";
import {
  buildLeadCards,
  firstEntryForSource,
  urlWithEntry,
  DOM_SINK_PATTERNS,
  DOM_SOURCE_PATTERNS,
  summarizeLeadCards,
  type DomAuditReport,
  type DomPattern,
} from "./domAudit.ts";

function countMatches(pattern: DomPattern, text: string): number {
  let n = 0;
  for (let m = pattern.re.exec(text); m !== null; m = pattern.re.exec(text)) {
    n++;
    if (pattern.re.lastIndex === m.index) pattern.re.lastIndex++;
  }
  return n;
}

function find(id: string, tag: "source" | "sink" | "css-injection") {
  const all = [...DOM_SOURCE_PATTERNS, ...DOM_SINK_PATTERNS];
  const hit = all.find((p) => p.id === id && p.tag === tag);
  if (!hit) throw new Error(`missing ${tag} ${id}`);
  return hit;
}

describe("DOM source patterns", () => {
  test("detect each URL entry point", () => {
    expect(countMatches(find("location-hash", "source"), "const h = location.hash.substring(1);")).toBe(1);
    expect(countMatches(find("location-search", "source"), "new URLSearchParams(location.search)")).toBe(1);
    expect(countMatches(find("location-pathname", "source"), "location.pathname.split('/')[2]")).toBe(1);
    expect(countMatches(find("document-referrer", "source"), "document.referrer")).toBe(1);
  });

  test("detect postMessage listeners without matching unrelated listeners", () => {
    expect(countMatches(find("postmessage", "source"), "window.addEventListener('message', onMsg)")).toBe(1);
    expect(countMatches(find("postmessage", "source"), 'window.addEventListener("message", onMsg)')).toBe(1);
    expect(countMatches(find("postmessage", "source"), "window.addEventListener('click', onMsg)")).toBe(0);
  });

  test("tolerate whitespace around the dot", () => {
    expect(countMatches(find("location-hash", "source"), "location . hash")).toBe(1);
  });
});

describe("DOM sink patterns", () => {
  test("match the executable sinks agents lose sightings of", () => {
    expect(countMatches(find("innerhtml", "sink"), 'el.innerHTML = x')).toBe(1);
    expect(countMatches(find("innerhtml", "sink"), 'el.innerHTML += x')).toBe(1);
    expect(countMatches(find("insert-adjacent", "sink"), "el.insertAdjacentHTML('beforeend', x)")).toBe(1);
    expect(countMatches(find("document-write", "sink"), "document.write(x)")).toBe(1);
    expect(countMatches(find("jquery-html", "sink"), "$('#out').html(x)")).toBe(1);
    expect(countMatches(find("set-timeout-string", "sink"), 'setTimeout("x()", 10)')).toBe(1);
  });

  test("ignore comparison operators, which are not assignments", () => {
    expect(countMatches(find("innerhtml", "sink"), "if (el.innerHTML === x) {}")).toBe(0);
    expect(countMatches(find("outerhtml", "sink"), "a.innerHTML == b.outerHTML")).toBe(0);
  });

  test("distinguish CSS sinks from script sinks", () => {
    expect(find("css-injection", "css-injection").id).toBe("css-injection");
    expect(DOM_SINK_PATTERNS.some((p) => p.id === "css-injection" && p.tag === "sink")).toBe(false);
  });
});

describe("lead cards", () => {
  test("pair every source with every sink, capped by the limit", () => {
    const sources = DOM_SOURCE_PATTERNS.slice(0, 3);
    const sinks = DOM_SINK_PATTERNS.slice(0, 2);
    expect(buildLeadCards(sources, sinks)).toHaveLength(6);
    expect(buildLeadCards(sources, sinks, 4)).toHaveLength(4);
    expect(buildLeadCards([], sinks)).toHaveLength(0);
  });

  test("summarize reports verdicts and executable sinks", () => {
    const report: DomAuditReport = {
      target: "https://example.test/",
      scripts: 1,
      pairs: 2,
      confirmed: 1,
      sources: [{ id: "location-hash", count: 1 }],
      sinks: [{ id: "innerhtml", count: 2 }],
      warnings: [],
      probes: [
        { index: 0, src: "location-hash", sink: "innerhtml", entrySource: "location-hash", payload: "x", executable: true, verdict: "confirmed" },
        { index: 1, src: "location-hash", sink: "css-injection", entrySource: "location-hash", payload: "x", executable: false, verdict: "unverified" },
      ],
    };
    const text = summarizeLeadCards(report);
    expect(text).toContain("#0 [CONFIRMED] location-hash -> innerhtml (executable sink)");
    expect(text).toContain("#1 [unverified] location-hash -> css-injection");
    expect(summarizeLeadCards({ ...report, probes: [] })).toBe("No source/sink pairs matched.");
  });
});

describe("payload placement", () => {
  test("map each source to the URL component it reads", () => {
    expect(firstEntryForSource("location-hash")).toBe("hash");
    expect(firstEntryForSource("hashchange")).toBe("hash");
    expect(firstEntryForSource("location-pathname")).toBe("path");
    expect(firstEntryForSource("search-params")).toBe("query");
    expect(firstEntryForSource("postmessage")).toBe("postmessage");
    expect(firstEntryForSource("document-cookie")).toBe("none");
  });

  test("inject into the requested component without touching others", () => {
    expect(urlWithEntry("https://t.test/page?a=1", "hash", "<img>")).toBe("https://t.test/page#<img>");
    expect(urlWithEntry("https://t.test/page?a=1", "query", "<img>")).toBe("https://t.test/page?q=<img>");
    expect(urlWithEntry("https://t.test/dir/", "path", "<img>")).toBe("https://t.test/dir/<img>");
    expect(urlWithEntry("https://t.test/page", "postmessage", "<img>")).toBe("https://t.test/page");
    expect(urlWithEntry("https://t.test/page", "none", "<img>")).toBe("https://t.test/page");
  });
});
