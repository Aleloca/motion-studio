import { describe, expect, it } from 'vitest';
import { fromSrt, fromVtt, transcriptSrt, transcriptTxt, transcriptVtt } from '../src/index.ts';

// Video analysis through the remote MCP: the transcript's lines (seconds) as the files a person downloads.
const LINES = [{ from: 0, to: 2.5, text: 'Ciao' }, { from: 3661.2, to: 3663, text: 'a --> b' }];

describe('transcript files', () => {
  it('SRT: numbered cues, comma milliseconds, hours', () => {
    expect(transcriptSrt(LINES)).toBe('1\n00:00:00,000 --> 00:00:02,500\nCiao\n\n2\n01:01:01,200 --> 01:01:03,000\na → b\n\n');
  });

  it('VTT: the header, dots, `&` and `<` escaped', () => {
    expect(transcriptVtt(LINES)).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nCiao\n\n01:01:01.200 --> 01:01:03.000\na → b\n\n');
    expect(transcriptVtt([{ from: 0, to: 1, text: 'R&D <b>' }])).toContain('\nR&amp;D &lt;b&gt;\n');
  });

  it('TXT: the words alone, one line each', () => {
    expect(transcriptTxt([...LINES, { from: 5, to: 6, text: 'due\n\nrighe' }])).toBe('Ciao\na --> b\ndue righe\n');
  });

  it('text cannot break a cue: blank lines, CR, other line separators and a timing line inside it', () => {
    const hostile = [{ from: 0, to: 1, text: 'one\r\n\r\n2\r00:00:05,000 ---> 00:00:06,000\u2028\u2028\n \nfake' }, { from: 1, to: 2, text: 'two' }];
    for (const cues of [fromSrt(transcriptSrt(hostile)), fromVtt(transcriptVtt(hostile))]) {
      expect(cues).toEqual([
        { start: 0, end: 1000, text: 'one\n2\n00:00:05,000 → 00:00:06,000\nfake' },
        { start: 1000, end: 2000, text: 'two' },
      ]);
    }
  });

  it('a line that does not end after it starts lasts half a second; an empty one is left out', () => {
    expect(fromSrt(transcriptSrt([{ from: 4, to: 4, text: 'x' }, { from: 6, to: 5, text: 'y' }, { from: 7, to: 8, text: ' \n ' }]))).toEqual([
      { start: 4000, end: 4500, text: 'x' }, { start: 6000, end: 6500, text: 'y' },
    ]);
    expect(transcriptSrt([])).toBe('');
    expect(transcriptVtt([])).toBe('WEBVTT\n\n');
    expect(transcriptTxt([])).toBe('');
  });
});
