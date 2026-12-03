import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  lazyTaskClassifier, localTaskClassifier, MAX_MODEL_BYTES, MODEL_FORMAT, predictTask, taskFeatures, validateTaskModel,
} from '../../src/hooks-core/learned-task-class.mjs';
import { resolveTaskPrompt } from '../../src/hooks-core/task-context.mjs';
import { probeTaskSettings } from '../../src/hooks-core/doctor.mjs';
import { createHash } from 'node:crypto';
import { prepareEvaluation, scoreEvaluation } from '../../src/scripts/task-classifier-eval.mjs';

const labels = ['build', 'explain', 'fix', 'locate', 'rewrite', 'survey', 'unknown'];
const model = (category = 'survey', strength = 12) => ({
  format: MODEL_FORMAT, labels: [...labels], terms: ['estimates'], idf: [1], bias: labels.map(() => 0),
  weights: labels.map((label) => [label === category ? strength : 0, 0]),
  contextWeight: .2, minimumScore: .4, switchThreshold: .85,
});
let dir;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'learned-task-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
const save = (value, name = Math.random().toString(36).slice(2)) => {
  const path = join(dir, `${name}.json`);
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
};

describe('local model inference', () => {
  test('word/bigram counts, sublinear TF and independent L2 normalization', () => {
    const m = { terms: ['hello', 'world', 'hello world'], idf: [1, 2, 3] };
    const values = new Map(taskFeatures('HELLO hello world', m));
    const raw = [1 + Math.log(2), 2, 3];
    const norm = Math.sqrt(raw.reduce((s, v) => s + v * v, 0));
    for (let i = 0; i < 3; i++) expect(values.get(i)).toBeCloseTo(raw[i] / norm, 12);
  });

  test('Unicode normalization and long tokens match the training contract', () => {
    expect(taskFeatures('cafe\u0301', { terms: ['café'], idf: [1] })).toEqual([[0, 1]]);
    expect(taskFeatures('a'.repeat(97), { terms: ['a'.repeat(96)], idf: [1] })).toEqual([]);
  });

  test('context occupies its own feature block and is weighted once', () => {
    const m = model('fix', 0);
    m.weights[2][1] = 10;
    const got = predictTask(m, '', 'estimates');
    expect(got.category).toBe('fix');
    expect(got.score).toBeCloseTo(Math.exp(2) / (Math.exp(2) + 6), 12);
  });

  test('unknown vocabulary cannot manufacture a prediction from the intercept', () => {
    const m = model(); m.bias[0] = 100;
    expect(predictTask(m, 'different vocabulary')).toBeNull();
  });

  test('a zero context weight makes context-only matches abstain, as with no context', () => {
    const m = model(); m.bias[0] = 100; m.contextWeight = 0;
    expect(predictTask(m, 'different vocabulary', 'estimates')).toBeNull();
    m.contextWeight = .2;
    expect(predictTask(m, 'different vocabulary', 'estimates')).not.toBeNull();
  });

  test('the model id fingerprints the file bytes, and the configured path is not trimmed', () => {
    const raw = JSON.stringify(model());
    const path = save(raw);
    const loaded = localTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: path });
    expect(loaded.id).toBe(createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('hex').slice(0, 12));
    // A trailing space is part of the path: no file by that name, so the rules stay in charge.
    expect(localTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: `${path} ` }).ok).toBe(false);
    expect(localTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: '   ' }).enabled).toBe(false);
  });

  test('weak setting-changing predictions fall back and strong ones carry only a model id', () => {
    const weak = localTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: save(model('survey', 1)) });
    expect(weak.classify('estimates')).toBeNull();
    const strong = localTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: save(model()) });
    expect(strong.classify('estimates')).toMatchObject({ category: 'survey', source: 'local-model' });
    expect(strong.classify('estimates').signals).toEqual([`local-model:${strong.id}`]);
  });

  test('a weak guess of any known category leaves UNKNOWN for the tool calls to settle', () => {
    // Above minimumScore, below switchThreshold: a stored "fix" or "explain"
    // could never be corrected to rewrite by the session's own tool calls.
    for (const category of ['fix', 'explain', 'survey']) {
      const partial = localTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: save(model(category, 2)) });
      expect(partial.classify('estimates')).toBeNull();
      expect(partial.classify('estimates', [], { category: 'rewrite' })).toBeNull();
    }
    const strong = localTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: save(model('fix')) });
    expect(strong.classify('estimates', [], { category: 'rewrite' })?.category).toBe('fix');
  });

  test('the prompt hook reads the model only when a prompt needs it', () => {
    expect(lazyTaskClassifier({})).toBeNull();
    const path = join(dir, `lazy-${Math.random().toString(36).slice(2)}.json`);
    const classify = lazyTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: path });
    // Nothing is read when the classifier is made: the file appears only now.
    writeFileSync(path, JSON.stringify(model()));
    expect(classify('estimates')).toMatchObject({ category: 'survey', source: 'local-model' });
  });

  test('absent, missing, malformed and oversized models retain the rule fallback', () => {
    expect(localTaskClassifier({})).toMatchObject({ enabled: false, ok: true, classify: null });
    for (const path of [join(dir, 'missing.json'), save('{broken'), dir, 'relative.json'])
      expect(localTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: path })).toMatchObject({ enabled: true, ok: false, classify: null });
    const path = save('{}'); truncateSync(path, MAX_MODEL_BYTES + 1);
    expect(localTaskClassifier({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: path }).ok).toBe(false);
  });

  test.each([
    (m) => { m.labels[0] = 'rewrite'; },
    (m) => { m.labels[0] = 'typo'; },
    (m) => { m.idf = []; },
    (m) => { m.weights[0] = [1]; },
    (m) => { m.weights[0][0] = 1e300; },
    (m) => { m.contextWeight = -1; },
    (m) => { m.minimumScore = 2; },
    (m) => { m.switchThreshold = .1; },
  ])('rejects invalid schemas and numerically unsafe coefficients', (mutate) => {
    const m = model(); mutate(m); expect(() => validateTaskModel(m)).toThrow();
  });

  test('the doctor warns when an opted-in model is unusable', () => {
    const result = probeTaskSettings({ TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: join(dir, 'missing.json') });
    expect(JSON.stringify(result)).toContain('unavailable; using rules');
    expect(JSON.stringify(result)).toContain('Train a valid local task model');
  });

  test('an unusable model does not hide switches the hooks ignore', () => {
    const result = JSON.stringify(probeTaskSettings({
      TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: join(dir, 'missing.json'), TOKEN_OPTIMIZER_OUTLINE: 'disabled',
    }));
    expect(result).toContain('Train a valid local task model');
    expect(result).toContain('TOKEN_OPTIMIZER_OUTLINE=disabled');
  });

  test('explicit approval and an active continuation resolve before a confident local model', () => {
    let calls = 0;
    const intentClassifier = () => { calls++; return { category: 'rewrite', source: 'local-model' }; };
    const messages = [{ role: 'assistant', text: 'I can explain how the cache works.' }];
    expect(resolveTaskPrompt('yes', { messages, intentClassifier })).toMatchObject({ category: 'explain', source: 'context' });
    const previous = { category: 'fix', gen: Date.now() };
    expect(resolveTaskPrompt('continue', { previous, intentClassifier })).toMatchObject({ category: 'fix', source: 'inherited' });
    expect(calls).toBe(0);
    expect(resolveTaskPrompt('estimates', { intentClassifier })).toMatchObject({ category: 'rewrite', source: 'local-model' });
    expect(calls).toBe(1);
  });

  test('model exceptions, cancellations and numbered choices retain deterministic behavior', () => {
    expect(resolveTaskPrompt('no, do not rewrite the file', { intentClassifier() { throw new Error('must not run'); } }).category).toBe('unknown');
    expect(resolveTaskPrompt('estimates', { intentClassifier() { throw new Error('broken'); } }).category).toBe('unknown');
    expect(resolveTaskPrompt('yes option 1', { messages: [{ role: 'assistant', text: '1. Rewrite the whole file.\n2. Fix the cache bug.' }],
      intentClassifier() { return { category: 'fix' }; },
    }).category).toBe('rewrite');
    // CHOICE parses "yeah option 1" though CHOICE_REPLY does not; the model must not read the unselected options.
    expect(resolveTaskPrompt('yeah option 3', { messages: [{ role: 'assistant', text: '1. Rewrite the whole file.\n2. Fix the cache bug.' }],
      intentClassifier() { return { category: 'fix', source: 'local-model' }; },
    }).category).toBe('unknown');
    expect(resolveTaskPrompt('Rewrite the whole file in TypeScript', {
      intentClassifier() { throw new Error('clear request must win'); },
    }).category).toBe('rewrite');
  });
});

test('the distributed training corpus contains only the public development examples', () => {
  const corpus = readFileSync(new URL('../../src/scripts/task-classifier-examples.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
  const publicExamples = JSON.parse(readFileSync(new URL('../fixtures/task-class-dev.json', import.meta.url), 'utf8')).prompts;
  expect(corpus.map(({ prompt, label }) => ({ prompt, label }))).toEqual(publicExamples.map(({ prompt, label }) => ({ prompt, label })));
  expect(corpus.every((r) => r.before === '')).toBe(true);
});

test('a private blind packet excludes contaminated sessions and commits both arms before labels', () => {
  const classifier = save(model('fix', 30));
  const hash = value => createHash('sha256').update(value).digest('hex');
  const entries = Array.from({ length: 36 }, (_, i) => ({
    id: `case-${i}`, session: `session-${i % 20}`, before: '', prompt: `estimates for sample ${i}`,
  }));
  entries.push({ id: 'copy', session: 'different', before: '', prompt: entries[0].prompt });
  const input = save(entries.map(row => JSON.stringify(row)).join('\n'));
  const manifest = save({ source: 'synthetic@1', exclusionBasis: 'development session 0', excludedSessions: ['session-0'],
    modelSha256: hash(readFileSync(classifier)) });
  const output = join(dir, 'private-evaluation');
  const config = { input, manifest, model: classifier, output };
  const mismatchedCases = save({ ...JSON.parse(readFileSync(manifest)), caseFileSha256: '0'.repeat(64) });
  expect(() => prepareEvaluation({ ...config, manifest: mismatchedCases })).toThrow(/Input cases differ/);
  // Twenty-nine fresh cases cannot form a blind cohort by borrowing any generated training prompt.
  const fresh = entries.filter(entry => entry.session !== 'session-0').slice(0, 29);
  // A case/punctuation variant is the same input to the model, so it is excluded too.
  // Text past the resolver's 4,000-unit limit never reaches the model either.
  const truncated = `that is the right workspace${' '.repeat(4000)}novel suffix`;
  for (const trained of ['yes,   do that', 'that is the right workspace', 'THAT is the right workspace!!', truncated]) {
    const contaminated = [...fresh, { id: 'augmented', session: 'new-session', before: '', prompt: trained }];
    expect(() => prepareEvaluation({ ...config, input: save(contaminated.map(row => JSON.stringify(row)).join('\n')) }))
      .toThrow(/30 unique eligible cases/);
  }
  const result = prepareEvaluation(config);
  expect(result.cases).toBe(30);
  expect(result.sessions).toBeGreaterThanOrEqual(17);
  expect(() => prepareEvaluation(config)).toThrow();
  const packetFile = join(output, 'blind.jsonl');
  const packet = readFileSync(packetFile, 'utf8');
  const rows = packet.trim().split('\n').map(JSON.parse);
  expect(rows.every(row => Object.keys(row).sort().join() === 'before,id,prompt')).toBe(true);
  expect(rows.some(row => [entries[0].prompt, entries[20].prompt].includes(row.prompt))).toBe(false);
  const labels = save(rows.map(row => JSON.stringify({ id: row.id, label: 'fix' })).join('\n'));
  const score = { directory: output, seal: result.seal, labels };
  expect(scoreEvaluation(score)).toMatchObject({ cases: 30, learned: { categoryCorrect: 30 } });
  // A copied seal may be uppercased or padded; it is still the same commitment.
  expect(scoreEvaluation({ ...score, seal: ` ${score.seal.toUpperCase()} ` })).toMatchObject({ cases: 30 });
  expect(() => scoreEvaluation({ ...score, seal: 'wrong' })).toThrow(/seal/);
  expect(() => scoreEvaluation({ ...score, labels: save('{"id":"01","label":"fix"}') })).toThrow(/every frozen case/);
  writeFileSync(packetFile, packet + '\n');
  expect(() => scoreEvaluation(score)).toThrow(/packet changed/);
  expect(() => prepareEvaluation({ ...config, input: save(JSON.stringify({ ...entries[0], label: 'fix' })) })).toThrow(/label-free/);
  expect(() => prepareEvaluation({ ...config, model: save(model('rewrite', 30)) })).toThrow(/differs/);
});

test('the CLI rejects misspelled options and reports an unusable model', () => {
  const script = fileURLToPath(new URL('../../src/scripts/task-classifier.mjs', import.meta.url));
  const typo = spawnSync(process.execPath, [script, 'inspect', '--modle', 'missing.json'], { encoding: 'utf8' });
  expect(typo.status).toBe(1);
  expect(typo.stderr).toContain('Unknown or duplicate option');
  const invalid = spawnSync(process.execPath, [script, 'inspect', '--model', save('PRIVATEWORD BROKEN')], { encoding: 'utf8' });
  expect(invalid.status).toBe(1);
  expect(JSON.parse(invalid.stdout)).toMatchObject({ enabled: true, ok: false });
  expect(invalid.stdout + invalid.stderr).not.toContain('PRIVATEWORD');
  const relative = basename(save(model()));
  const options = { cwd: dir, env: { ...process.env, TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: relative }, encoding: 'utf8' };
  const envInspect = spawnSync(process.execPath, [script, 'inspect'], options);
  expect(envInspect.status).toBe(1);
  expect(JSON.parse(envInspect.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/absolute/) });
  expect(spawnSync(process.execPath, [script, 'inspect', '--model', relative], options).status).toBe(0);
});

test('shipped hook applies the opted-in model, respects overrides, and stores no input text', () => {
  const path = save(model());
  const script = fileURLToPath(new URL('../../src/plugin/hooks/user-prompt-submit.mjs', import.meta.url));
  const run = (session, extra = {}) => spawnSync(process.execPath, [script], {
    input: JSON.stringify({ session_id: session, cwd: dir, prompt: 'estimates PRIVATE-CONTENT' }),
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, TOKEN_OPTIMIZER_STATE_DIR: join(dir, 'states'), TOKEN_OPTIMIZER_HOME: join(dir, 'home'),
      TOKEN_OPTIMIZER_MODE: 'assist', TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: path,
      TOKEN_OPTIMIZER_OUTPUT_DISCIPLINE: '', TOKEN_OPTIMIZER_INJECTION_HOLDOUT: 'off', ...extra },
  });
  const selected = run('learned-selected');
  expect(selected.status).toBe(0);
  expect(selected.stdout).toContain('Keep output lean');
  const control = run('learned-control', { TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL: '' });
  expect(control.status).toBe(0);
  expect(control.stdout).toContain('Keep output lean');
  const forced = run('learned-forced', { TOKEN_OPTIMIZER_OUTPUT_DISCIPLINE: 'off' });
  expect(forced.status).toBe(0);
  expect(forced.stdout).not.toContain('Keep output lean');
  const states = readdirSync(join(dir, 'states')).filter((n) => n.endsWith('.json')).map((n) => readFileSync(join(dir, 'states', n), 'utf8'));
  expect(states.some(s => {
    const task = JSON.parse(s).taskClass;
    return task?.source === 'local-model' && task.category === 'survey';
  })).toBe(true);
  expect(states.join('')).not.toContain('PRIVATE-CONTENT');
  expect(readFileSync(join(dir, 'home', 'task-classes.jsonl'), 'utf8')).not.toContain('PRIVATE-CONTENT');
});
