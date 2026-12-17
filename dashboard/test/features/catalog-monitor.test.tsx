import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { assertModels } from "../../src/data/assert";
import { CatalogMonitor } from "../../src/features/provider-detail/sections/CatalogMonitor";

const row = {
  modelId: "vendor/example", route: "/alpha/generate", provider: "commandcode",
  discovery: {
    checkedAt: "2026-12-01T10:00:00Z", active: 1, missing: 0, suspended: 1, retired: 0,
    firstSeenRecently: false, metadataChanged: true, affectedCombos: ["chat"],
  },
};

test("catalog monitor deduplicates routes, exposes partial losses and affected combos", () => {
  const models = assertModels([row, { ...row, route: "/other" }]);
  const html = renderToStaticMarkup(<CatalogMonitor models={models} />);
  expect(html).toContain("View changes (1)");
  expect(html).toContain("Listed on 1");
  expect(html).toContain("Suspended on 1");
  expect(html).toContain("Metadata updated");
  expect(html).toContain("Combos · chat");
});

test("no observations render no monitor, malformed summaries fail validation", () => {
  expect(renderToStaticMarkup(<CatalogMonitor models={[{ modelId: "example" }]} />)).toBe("");
  expect(() => assertModels([{ ...row, discovery: { ...row.discovery, affectedCombos: [4] } }])).toThrow();
});
