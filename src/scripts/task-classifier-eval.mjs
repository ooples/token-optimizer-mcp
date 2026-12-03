/** Prepare and score a private, blind comparison of the shipped task resolvers. */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localTaskClassifier, TASK_CLASSIFIER_ENV } from '../hooks-core/learned-task-class.mjs';
import { isTaskCategory, TaskCategory } from '../hooks-core/task-class.mjs';
import { MAX_TEXT, resolveTaskPrompt } from '../hooks-core/task-context.mjs';
import { tableRow } from '../hooks-core/task-settings.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const encode = value => JSON.stringify(value, null, 2) + '\n';
const jsonl = text => text.split(/\r?\n/).filter(line => line.trim()).map((line, i) => {
  try { return JSON.parse(line); } catch { throw new Error(`Invalid JSON at line ${i + 1}`); }
});
const nonempty = x => typeof x === 'string' && x.trim().length > 0;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
// The documented excludedPromptHashes form: NFC, trimmed, whitespace collapsed.
// Also the duplicate check, so distinct prompts are never merged.
const promptHash = prompt => digest(prompt.normalize('NFC').trim().replace(/\s+/g, ' '));
// What the model sees (taskFeatures: NFC, lower case, word tokens of 2-96
// characters), so a case or punctuation variant of a training prompt ("Great,
// thanks!" vs "GREAT thanks") is excluded too rather than counted as unseen.
// resolveTaskPrompt reads only the first MAX_TEXT units, so text past them
// cannot make a training prompt unseen either.
const featureHash = prompt => {
  const tokens = (prompt.slice(0, MAX_TEXT).normalize('NFC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [])
    .filter(word => { const length = [...word].length; return length >= 2 && length <= 96; });
  return digest(`features\0${tokens.join(' ')}`);
};
const excludeKeys = prompt => [promptHash(prompt), featureHash(prompt)];

function implementationHash() {
  const root = fileURLToPath(new URL('../hooks-core/', import.meta.url));
  const files = readdirSync(root).filter(name => name.endsWith('.mjs')).sort();
  const hashes = files.map(name => [name, digest(readFileSync(join(root, name)))]);
  hashes.push(['task-classifier-eval.mjs', digest(readFileSync(fileURLToPath(import.meta.url)))]);
  return digest(JSON.stringify(hashes));
}

function selectCases(rows, excluded, excludedPrompts) {
  const groups = new Map(), ids = new Set(), texts = new Set();
  for (const entry of rows) {
    if (!entry || Object.keys(entry).some(key => !['id', 'session', 'prompt', 'before'].includes(key)) ||
        ![entry.id, entry.session, entry.prompt].every(nonempty) || typeof entry.before !== 'string')
      throw new Error('Input requires label-free id, session, prompt and before fields.');
    if (ids.has(entry.id)) throw new Error('Duplicate input id.');
    ids.add(entry.id);
    // Repeated text from an excluded session is excluded as documented (exact, normalized text).
    if (excluded.has(entry.session)) excludedPrompts.add(promptHash(entry.prompt));
  }
  for (const entry of rows) {
    const key = promptHash(entry.prompt);
    if (excluded.has(entry.session) || excludedPrompts.has(key) || excludedPrompts.has(featureHash(entry.prompt))) continue;
    if (texts.has(key)) throw new Error('Duplicate evaluation text. Deduplicate the redacted source before freezing.');
    texts.add(key);
    if (!groups.has(entry.session)) groups.set(entry.session, []);
    groups.get(entry.session).push(entry);
  }
  if (groups.size < 17 || texts.size < 30) throw new Error('Need 30 unique eligible cases across at least 17 eligible sessions.');
  // Fixed order and one item per session per round keep the sampling independent of input ordering and predictions.
  const rank = id => digest(`task-classifier-blind-v1\0${id}`);
  const ordered = [...groups].sort(([a], [b]) => compare(rank(a), rank(b))).map(([, items]) =>
    items.sort((a, b) => compare(rank(a.id), rank(b.id))));
  const selected = [];
  for (let round = 0; selected.length < 30; round++) {
    for (const entries of ordered) {
      if (entries[round]) selected.push(entries[round]);
      if (selected.length === 30) break;
    }
  }
  return selected;
}

export function prepareEvaluation({ input, manifest, model, output }) {
  const source = readFileSync(input);
  const provenanceBytes = readFileSync(manifest);
  const provenance = JSON.parse(provenanceBytes);
  const sourceHash = digest(source);
  if (provenance.caseFileSha256 !== undefined && provenance.caseFileSha256 !== sourceHash)
    throw new Error('Input cases differ from the provenance manifest.');
  if (!nonempty(provenance.source) || !nonempty(provenance.exclusionBasis) ||
      !Array.isArray(provenance.excludedSessions) || !provenance.excludedSessions.every(nonempty))
    throw new Error('Specify the immutable source, exclusionBasis and excludedSessions in the provenance manifest.');
  const modelHash = digest(readFileSync(model));
  if (modelHash !== provenance.modelSha256) throw new Error('Model differs from the provenance manifest.');
  const local = localTaskClassifier({ [TASK_CLASSIFIER_ENV]: resolve(model) });
  if (!local.ok || !local.classify || local.id !== modelHash.slice(0, 12)) throw new Error('The frozen local model could not be loaded.');
  const publicTraining = jsonl(readFileSync(new URL('./task-classifier-examples.jsonl', import.meta.url), 'utf8'));
  const excludedPrompts = new Set(publicTraining.flatMap(row => excludeKeys(row.prompt)));
  const augmentation = JSON.parse(readFileSync(new URL('./task-classifier-augmentation.json', import.meta.url), 'utf8'));
  for (const prompt of [augmentation.approval, ...augmentation.acknowledgments]) for (const key of excludeKeys(prompt)) excludedPrompts.add(key);
  const knownHashes = provenance.excludedPromptHashes ?? [];
  if (!Array.isArray(knownHashes) || !knownHashes.every(x => /^[a-f0-9]{64}$/.test(x)))
    throw new Error('Invalid excludedPromptHashes.');
  for (const hash of knownHashes) excludedPrompts.add(hash);
  const selected = selectCases(jsonl(source.toString('utf8')), new Set(provenance.excludedSessions), excludedPrompts);
  const blind = [], predictions = [];
  for (const [i, entry] of selected.entries()) {
    const id = String(i + 1).padStart(2, '0');
    const messages = entry.before ? [{ role: 'assistant', text: entry.before }] : [];
    const rules = resolveTaskPrompt(entry.prompt, { messages, statPaths: false }).category;
    const learned = resolveTaskPrompt(entry.prompt, { messages, statPaths: false, intentClassifier: local.classify }).category;
    blind.push({ id, before: entry.before, prompt: entry.prompt });
    predictions.push({ id, sourceId: entry.id, session: entry.session, rules, learned });
  }
  const packet = blind.map(x => JSON.stringify(x)).join('\n') + '\n';
  const settings = Object.fromEntries(Object.values(TaskCategory).map(category => [category, tableRow(category)]));
  const sealed = encode({ version: 1, source: provenance.source, sourceSha256: sourceHash,
    provenanceSha256: digest(provenanceBytes), modelSha256: modelHash, implementationSha256: implementationHash(),
    packetSha256: digest(packet), settings, predictions });
  // Opening a new directory exclusively prevents re-freezing over a comparison that already has human labels.
  mkdirSync(output, { mode: 0o700 });
  writeFileSync(join(output, 'blind.jsonl'), packet, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(output, 'sealed.json'), sealed, { flag: 'wx', mode: 0o600 });
  return { cases: blind.length, sessions: new Set(selected.map(x => x.session)).size, seal: digest(sealed) };
}

export function scoreEvaluation({ directory, labels, seal }) {
  // The printed seal is lowercase hex; a copy may be uppercased or padded.
  const expected = String(seal ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('The seal must be the 64-character hex digest printed by prepare.');
  const bytes = readFileSync(join(directory, 'sealed.json'));
  if (digest(bytes) !== expected) throw new Error('The seal does not match the pre-labelling commitment.');
  const frozen = JSON.parse(bytes);
  if (digest(readFileSync(join(directory, 'blind.jsonl'))) !== frozen.packetSha256) throw new Error('The blind packet changed.');
  const human = new Map();
  for (const row of jsonl(readFileSync(labels, 'utf8'))) {
    if (!row || Object.keys(row).some(key => !['id', 'label'].includes(key)) || !nonempty(row.id) ||
        human.has(row.id) || !isTaskCategory(row.label)) throw new Error('Invalid or duplicate independent label.');
    human.set(row.id, row.label);
  }
  if (human.size !== frozen.predictions.length || frozen.predictions.some(row => !human.has(row.id)))
    throw new Error('Provide exactly one independent label for every frozen case.');
  const result = { cases: human.size, rules: { categoryCorrect: 0, settingsCorrect: 0 }, learned: { categoryCorrect: 0, settingsCorrect: 0 } };
  for (const row of frozen.predictions) {
    const truth = human.get(row.id);
    for (const arm of ['rules', 'learned']) {
      if (row[arm] === truth) result[arm].categoryCorrect++;
      if (JSON.stringify(frozen.settings[row[arm]]) === JSON.stringify(frozen.settings[truth])) result[arm].settingsCorrect++;
    }
  }
  return result;
}
