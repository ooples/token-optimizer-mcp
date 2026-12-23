import { describe, it, expect } from '@jest/globals';
import { compactGeminiClocks } from '../../../src/proxy/gemini-clocks.js';
import { resolveProxyTuning } from '../../../packages/core/src/compress/options.js';
import { expandLog } from '../../../packages/core/src/compress/expand-log.js';

const log = Array.from(
  { length: 140 },
  (_, i) =>
    new Date(Date.UTC(2026, 8, 21, 10, 0, i))
      .toISOString()
      .replace('.000Z', 'Z') + ' INFO scheduler heartbeat acknowledged by peer'
).join('\n');
const tuning = resolveProxyTuning({ compactLogTimestamps: true });
const shell = {
  functionResponse: {
    name: 'run_shell_command',
    id: 'one',
    response: { output: log, exitCode: 0 },
  },
};
const signed = { ...shell, thoughtSignature: 'opaque' };
const other = {
  functionResponse: { ...shell.functionResponse, name: 'read_file' },
};
const encode = (input: unknown) => Buffer.from(JSON.stringify(input));
describe('Gemini clock compression', () => {
  it('only touches shell output and restores it from the request', () => {
    const request = {
      contents: [
        { role: 'user', parts: [shell, signed, other, { text: log }] },
      ],
    };
    const result = compactGeminiClocks(encode(request), request, tuning)!;
    expect(result.stamps).toHaveLength(1);
    const obj = JSON.parse(result.body.toString());
    const output = obj.contents[0].parts[0].functionResponse.response;
    output.output = expandLog(output.output, result.stamps[0]);
    expect(obj).toEqual(request);
    expect(result.body.length).toBeLessThan(encode(request).length);
  });
  it('passes through disabled, signed, malformed and unrelated responses', () => {
    const request = { contents: [{ role: 'user', parts: [shell] }] };
    expect(
      compactGeminiClocks(encode(request), request, resolveProxyTuning())
    ).toBeNull();
    expect(
      compactGeminiClocks(
        Buffer.from(JSON.stringify(request, null, 2)),
        request,
        tuning
      )
    ).toBeNull();
    const ignored = {
      contents: [
        null,
        { role: 'model', parts: [shell] },
        { role: 'user', parts: [signed, other, null, { text: log }] },
      ],
    };
    expect(compactGeminiClocks(encode(ignored), ignored, tuning)).toBeNull();
  });
});
