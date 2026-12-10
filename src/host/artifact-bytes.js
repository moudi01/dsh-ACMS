import { promises as fs } from 'node:fs';
import { assert, digest } from '../core/util.js';

export async function readArtifactBytes(company, artifact) {
  const limit = company.policy().maxArtifactBytes;
  assert(Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0, 'ARTIFACT_CORRUPT', 'Artifact record has an invalid byte count');
  assert(artifact.bytes <= limit, 'ARTIFACT_TOO_LARGE', 'Artifact exceeds the company size limit');
  let stat;
  try { stat = await fs.stat(artifact.blob); }
  catch { assert(false, 'ARTIFACT_MISSING', 'Artifact blob is missing'); }
  assert(stat.isFile() && stat.size === artifact.bytes, 'ARTIFACT_CORRUPT', 'Artifact byte count does not match its record');
  let bytes;
  try { bytes = await fs.readFile(artifact.blob); }
  catch { assert(false, 'ARTIFACT_MISSING', 'Artifact blob is missing'); }
  assert(bytes.length === artifact.bytes, 'ARTIFACT_CORRUPT', `Artifact byte count mismatch: expected ${artifact.bytes}, found ${bytes.length}`);
  assert(bytes.length <= limit, 'ARTIFACT_TOO_LARGE', 'Artifact exceeds the company size limit');
  if (artifact.hash) assert(digest(bytes.toString('base64')) === artifact.hash, 'ARTIFACT_CORRUPT', 'Artifact content does not match its recorded digest');
  return bytes;
}
