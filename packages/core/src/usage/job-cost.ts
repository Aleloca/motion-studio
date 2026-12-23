import type { UsageLedger } from './usage-ledger.ts';

const round = (usd: number) => Number(usd.toFixed(6));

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
  const tree = new Set<string>();
  const visit = (id: string) => {
    if (tree.has(id)) return;
    tree.add(id);
    for (const child of childrenOf(id)) visit(child);
  };
  visit(jobId);
  let costUsd = 0;
  let final = active ? ![...tree].some((id) => active(id)) : true;
  for (const r of await ledger.read(projectDir)) {
    if (!tree.has(r.jobId)) continue;
    if (opts.paidOnly && r.kind !== 'paid' && r.kind !== 'transcription') continue;
    if (r.costUsd === null) final = false;
    else costUsd += r.costUsd;
  }
  return { costUsd: round(costUsd), final };
}
