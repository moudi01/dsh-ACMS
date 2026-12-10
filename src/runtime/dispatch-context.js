import { digest } from '../core/util.js';

function indexMaterials(prefix, contract, keepRecent) {
  const sections = {}, omitted = {}, limited = { ...contract };
  const retain = (group, rows, kept, write) => {
    if (!rows?.length) return;
    if (!keepRecent) kept = [];
    if (rows.length === kept.length) return;
    sections[group] = rows;
    omitted[group] = rows.length - kept.length;
    write(kept);
  };
  retain('plans', contract.plans, contract.plans?.slice(-1), rows => { limited.plans = rows; });
  retain('decisionLog', contract.decisionLog, contract.decisionLog?.slice(-2), rows => { limited.decisionLog = rows; });
  retain('inputArtifacts', contract.inputArtifacts, contract.inputArtifacts?.slice(0, 2), rows => { limited.inputArtifacts = rows; });
  const candidates = contract.modelContext?.candidates;
  retain('modelCandidates', candidates, candidates?.slice(0, 3), rows => { limited.modelContext = { ...contract.modelContext, candidates: rows }; });
  if (!Object.keys(sections).length) return null;
  const contents = JSON.stringify({ schema: 'acms-dispatch-materials/1', goalId: contract.goal.id,
    goalContractVersion: contract.goal.contractVersion, taskId: contract.task.id, sections });
  const sha256 = digest(contents);
  const reference = { path: '.acms/task-prompt-' + sha256 + '.json', sha256, bytes: Buffer.byteLength(contents), sections: Object.keys(sections) };
  limited.additionalMaterials = { ...reference, instructions: 'Read the relevant complete sections from this workspace file on demand. Verify the file SHA-256.' };
  return { text: prefix + JSON.stringify(limited), reference, omitted, contents };
}

// Only historical or independently addressable material is eligible. Current
// contracts, review criteria, grants, owner communications and open problems stay inline.
export function renderDispatchContext(prefix, contract, budget) {
  const pretty = prefix + JSON.stringify(contract, null, 2);
  const originalBytes = Buffer.byteLength(pretty);
  const receipt = { schema: 'acms-dispatch-context/1', ...budget, originalBytes, preparedBytes: originalBytes, omitted: {} };
  const preferReferences = budget?.retention === 'references';
  if (!preferReferences && (!budget?.limitBytes || originalBytes <= budget.limitBytes)) return { text: pretty, receipt };
  let text = prefix + JSON.stringify(contract);
  const fits = () => !budget?.limitBytes || Buffer.byteLength(text) <= budget.limitBytes;
  let selected, reviewEvidence;
  if ((preferReferences || !fits()) && contract.review?.sourceEvidence?.some(entry => Object.hasOwn(entry, 'content'))) {
    reviewEvidence = contract.review.sourceEvidence.map(entry => {
      const { content, ...rest } = entry;
      return content === undefined ? rest : { ...rest, omitted: 'context-budget' };
    });
    receipt.omitted.reviewBodies = contract.review.sourceEvidence.filter(entry => Object.hasOwn(entry, 'content')).length;
    contract = { ...contract, review: { ...contract.review, sourceEvidence: reviewEvidence } };
    text = prefix + JSON.stringify(contract);
  }
  if (preferReferences || !fits()) {
    for (const keepRecent of [true, false]) {
      const candidate = indexMaterials(prefix, contract, keepRecent);
      if (!candidate) continue;
      const size = Buffer.byteLength(candidate.text);
      if (!budget.limitBytes || size <= budget.limitBytes || size < Buffer.byteLength(text)) {
        selected = candidate;
        text = candidate.text;
      }
      if (fits()) break;
    }
  }
  receipt.preparedBytes = Buffer.byteLength(text);
  if (selected) {
    receipt.materials = selected.reference;
    Object.assign(receipt.omitted, selected.omitted);
  }
  return { text, receipt, contents: selected?.contents, reviewEvidence };
}
