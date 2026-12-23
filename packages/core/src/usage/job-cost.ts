import type { UsageLedger } from './usage-ledger.ts';

const round = (usd: number) => Number(usd.toFixed(6));

/**
 * The queue's links (`childrenOf`, in memory) and those the ledger's lines keep (`parentJobId`, durable): a clip resumed
 * after a restart, or one whose parent the queue forgot, still counts in its parent's cost.
 */
function withLedgerLinks(lines: ReadonlyArray<{ jobId: string; parentJobId?: string }>, childrenOf: (id: string) => string[]): (id: string) => string[] {
  const kept = new Map<string, Set<string>>();
  for (const r of lines) if (r.parentJobId !== undefined && r.parentJobId !== r.jobId) (kept.get(r.parentJobId) ?? kept.set(r.parentJobId, new Set()).get(r.parentJobId)!).add(r.jobId);
  return (id) => [...childrenOf(id), ...(kept.get(id) ?? [])];
}

/** The job and all its descendants. */
function treeOf(jobId: string, childrenOf: (id: string) => string[]): Set<string> {
  const tree = new Set<string>();
  const visit = (id: string) => {
    if (tree.has(id)) return;
    tree.add(id);
    for (const child of childrenOf(id)) visit(child);
  };
  visit(jobId);
  return tree;
}

/**
 * Service API (spec §6): what job `jobId` cost, in USD: its own ledger lines (the agent's Claude runs, an estimate as in the
 * app, and the paid services it called) plus those of its children, theirs included (`childrenOf`, e.g. the Higgsfield clips
 * its agent started). A line with no known cost counts 0.
 *
 * `final`: nothing more will be added: no job of the tree is still queued or running (`opts.active`, when the caller knows)
 * and every line has a known cost. Without `active`, only the second half is checked. `opts.paidOnly`: only the paid
 * services' lines (`paid`, `transcription`), not the agent's Claude runs (what a job's spending cap counts).
 */
export async function jobCostUsd(ledger: UsageLedger, projectDir: string, jobId: string, childrenOf: (id: string) => string[], opts: { active?: (id: string) => boolean; paidOnly?: boolean } = {}): Promise<{ costUsd: number; final: boolean }> {
  const { active } = opts;
  const lines = await ledger.read(projectDir);
  const tree = treeOf(jobId, withLedgerLinks(lines, childrenOf));
  let costUsd = 0;
  let final = active ? ![...tree].some((id) => active(id)) : true;
  for (const r of lines) {
    if (!tree.has(r.jobId)) continue;
    if (opts.paidOnly && r.kind !== 'paid' && r.kind !== 'transcription') continue;
    if (r.costUsd === null) final = false;
    else costUsd += r.costUsd;
  }
  return { costUsd: round(costUsd), final };
}

/** `jobCostUsd` of several jobs of one project, with one read of its ledger. */
export async function jobCostsUsd(ledger: UsageLedger, projectDir: string, jobIds: readonly string[], childrenOf: (id: string) => string[], opts: { active?: (id: string) => boolean } = {}): Promise<Map<string, { costUsd: number; final: boolean }>> {
  const lines = await ledger.read(projectDir);
  const links = withLedgerLinks(lines, childrenOf);
  const trees = new Map(jobIds.map((id) => [id, treeOf(id, links)] as const));
  const out = new Map<string, { costUsd: number; final: boolean }>();
  for (const [jobId, tree] of trees) {
    let costUsd = 0;
    let final = opts.active ? ![...tree].some((id) => opts.active!(id)) : true;
    for (const r of lines) {
      if (!tree.has(r.jobId)) continue;
      if (r.costUsd === null) final = false;
      else costUsd += r.costUsd;
    }
    out.set(jobId, { costUsd: round(costUsd), final });
  }
  return out;
}
