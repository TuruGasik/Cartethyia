import type { ModelCatalogEntry } from "../../../data/contracts";

type Observation = Pick<ModelCatalogEntry, "modelId" | "discovery">;

/** Count by model ID, keeping partial account losses visible even when
 * another account still lists the model. */
export function CatalogMonitor({ models }: { readonly models: readonly Observation[] }) {
  const rows = new Map(models.flatMap(row => row.discovery ? [[row.modelId, row.discovery] as const] : []));
  if (!rows.size) return null;
  const entries = [...rows.values()];
  const combos = new Set(entries.flatMap(row => row.affectedCombos));
  const checkedAt = entries.reduce((time, row) => time > row.checkedAt ? time : row.checkedAt, "");
  const changes = [...rows].filter(([, row]) => row.missing || row.suspended || row.retired ||
    row.metadataChanged || row.firstSeenRecently);
  const metrics = [
    ["Listed", entries.filter(row => row.active).length],
    ["Missing", entries.filter(row => row.missing).length],
    ["Suspended", entries.filter(row => row.suspended).length],
    ["Retired", entries.filter(row => row.retired).length],
    ["First seen · 24h", entries.filter(row => row.firstSeenRecently).length],
    ["Metadata · 24h", entries.filter(row => row.metadataChanged).length],
    ["Affected combos", combos.size],
  ] as const;
  return (
    <section aria-label="Catalog monitor" className="min-w-0 rounded-control border border-inner-border bg-surface-2 p-6 text-caption">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <strong className="text-text-primary">Catalog monitor</strong>
        <span className="text-text-tertiary">Last successful check · <time dateTime={checkedAt}>{new Date(checkedAt).toLocaleString()}</time></span>
      </div>
      <dl className="mt-4 flex flex-wrap gap-x-8 gap-y-3">
        {metrics.map(([label, count]) => (
          <div key={label}>
            <dt className="text-badge text-text-tertiary">{label}</dt>
            <dd className="font-semibold tabular-nums text-text-primary">{count}</dd>
          </div>
        ))}
      </dl>
      {changes.length > 0 && (
        <details className="mt-4 text-text-secondary">
          <summary className="cursor-pointer text-accent">View changes ({changes.length})</summary>
          <p className="my-3 text-badge text-text-tertiary">A model can have different states across accounts. Listings do not guarantee plan access.</p>
          <ul className="max-h-320 overflow-y-auto">
            {changes.map(([id, row]) => (
              <li key={id} className="flex flex-wrap justify-between gap-2 border-t border-inner-border py-3">
                <span className="break-all font-mono">{id}</span>
                <span className="break-all text-badge">
                  {[
                    row.active && `Listed on ${row.active}`,
                    row.missing && `Missing on ${row.missing}`,
                    row.suspended && `Suspended on ${row.suspended}`,
                    row.retired && `Retired on ${row.retired}`,
                    row.firstSeenRecently && "First seen",
                    row.metadataChanged && "Metadata updated",
                    row.affectedCombos.length && `Combos · ${row.affectedCombos.join(", ")}`,
                  ].filter(Boolean).join(" · ")}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
